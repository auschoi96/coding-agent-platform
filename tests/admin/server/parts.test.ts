import fs from 'node:fs';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import { DraftConfirmStore } from '@app/server/assistant/draft-confirm';
import { createAssistantTools, type ProposeDraftInput } from '@app/server/assistant/tools';
import {
  prepareAddModelServiceDraft,
  prepareRollbackPartDraft,
  registerDraftRoutes,
  validateAdoptInput,
  validateRollbackAgentList,
} from '@app/server/draft';
import type { ApiCall, SqlRunner } from '@app/server/install-record';
import {
  APPLIED_SKILLS_GLOB_SUFFIX,
  BASE_REPO_MODEL_SERVICES,
  extractYamlServiceRouting,
  parseAppliedSkillPath,
  parseTaskTomlCoversMetadata,
  registerPartsRoutes,
} from '@app/server/parts';
import {
  DIRECT_SYSTEM_AI_MODEL_RE,
  applyDraftSkillVersionAndDiff,
  parsePlainKitYaml,
  sha256Hex,
} from '@app/server/input-edits';
import { isEvalLaunchAllowed } from '@app/server/kit';
import {
  CONFIG_ACCESS_SOURCE_LABEL,
  MODEL_SERVICE_ROLLBACK_ROUTING_NOTE,
  RULE_204_FALLBACK_WARNING,
  SYSTEM_AI_MODEL_FQN_RE,
  UPGRADE_NOT_FINISHED_NOTE,
  buildAddModelServiceOperations,
  escapeVisibleUnicode,
  formatFallbackCompatibilityAckLabel,
  validateNewModelServiceInput,
  type PartsCoverageResponse,
  type PartsHistoryResponse,
  type PartsOverviewResponse,
} from '@app/shared/parts-types';
import { buildAddModelServiceQuickPreviewPayload } from '@/lib/quick-edit-payloads';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');

const ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: 'probe-app-1',
  workspaceUrl: 'https://workspace.example.invalid',
  warehouse: 'wh-1',
};

const RELEASE_SHA = 'a'.repeat(64);
const CURRENT_DIGEST = 'b'.repeat(64);
const EARLIER_DIGEST = 'c'.repeat(64);
const UNAPPROVED_DIGEST = 'd'.repeat(64);

type RouteHandler = (req: Request, res: Response) => unknown;

function makeTestRouter(opts: {
  env?: typeof ENV;
  apiCall: ApiCall;
  spApiCall: ApiCall;
  runSql: SqlRunner;
  asUser?: <T>(req: Request, fn: () => Promise<T>) => Promise<T>;
}) {
  const routes = new Map<string, RouteHandler>();
  const appStub: Partial<Application> = {
    get: ((routePath: string, handler: RouteHandler) => {
      routes.set(`GET ${routePath}`, handler);
    }) as Application['get'],
    post: ((routePath: string, handler: RouteHandler) => {
      routes.set(`POST ${routePath}`, handler);
    }) as Application['post'],
  };
  const draftConfirmStore = new DraftConfirmStore();
  const activeEnv = opts.env ?? ENV;
  const asUserImpl = opts.asUser ?? (async <T>(_req: Request, fn: () => Promise<T>) => fn());

  registerPartsRoutes(appStub as Application, asUserImpl, activeEnv, {
    apiCall: opts.apiCall,
    spApiCall: opts.spApiCall,
    runSql: opts.runSql,
  });
  registerDraftRoutes(appStub as Application, asUserImpl, activeEnv, {
    draftConfirmStore,
    apiCall: opts.apiCall,
    spApiCall: opts.spApiCall,
    runSql: opts.runSql,
  });

  async function invoke<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    routePath: string,
    reqOpts: {
      query?: Record<string, string>;
      params?: Record<string, string>;
      body?: unknown;
      headers?: Record<string, string>;
    } = {}
  ): Promise<{ status: number; body: T }> {
    const handler = routes.get(`${method} ${routePath}`);
    if (!handler) throw new Error(`Route not registered: ${method} ${routePath}`);
    const headers = Object.fromEntries(Object.entries(reqOpts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const contentType = headers['content-type'];
    const reqStub: Partial<Request> = {
      query: reqOpts.query ?? {},
      params: reqOpts.params ?? {},
      body: reqOpts.body,
      header: ((name: string) => headers[name.toLowerCase()]) as Request['header'],
      is: ((type: string) =>
        contentType ? contentType.toLowerCase().includes(type.toLowerCase()) : null) as Request['is'],
    };
    let statusCode = 200;
    let jsonBody: unknown = {};
    const resStub: Partial<Response> = {
      status(code: number) {
        statusCode = code;
        return this as Response;
      },
      json(payload: unknown) {
        jsonBody = payload;
        return this as Response;
      },
    };
    await handler(reqStub as Request, resStub as Response);
    return { status: statusCode, body: jsonBody as T };
  }

  return { invoke, draftConfirmStore };
}

function b64Json(obj: unknown): { content: string } {
  return { content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') };
}

function makeSampleKitYaml(extraServices: string[] = [], allowEvalLaunch = 'false'): string {
  const extraLine =
    extraServices.length > 0 ? `  extra_model_services: [${extraServices.map((s) => `"${s}"`).join(', ')}]` : null;
  return [
    'catalog: "cap_cat"',
    'workspace_host: "https://workspace.example.invalid"',
    'workspace_id: "7474655965767547"',
    'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
    'warehouse_id: "wh-1"',
    'kit_folder: "/Workspace/kit"',
    'ci_client_id: "ci-1"',
    'probe_client_id: "probe-1"',
    'eval_client_id: "eval-1"',
    'trial_client_id: "trial-1"',
    'bundles:',
    '  admin:',
    `    allow_eval_launch: "${allowEvalLaunch}"`,
    '  evals:',
    '    eval_suite: "envs/prod/suites/own-work.yaml"',
    'terraform:',
    '  eval_job_deployers: ["users/alice@example.com"]',
    '  obs_readers: ["alice@example.com"]',
    '  eval_readers: ["alice@example.com"]',
    '  model_service_users: ["devs-group"]',
    ...(extraLine ? [extraLine] : []),
    '  trace_table: "cap_cat.default.otel_spans"',
    '  trace_view_days: 30',
    '',
  ].join('\n');
}

function makeLiveUcModelService(fqn: string, primary: string, fallback?: string) {
  return {
    name: fqn,
    effective_owner: 'cap-owners',
    supported_api_types: fqn.endsWith('coding_codex') ? ['codex/v1/responses'] : ['anthropic/v1/messages'],
    config: {
      routing: {
        destinations: [
          {
            name: primary.split('.').pop(),
            pay_per_token_config: { model: `models/${primary}` },
          },
        ],
        ...(fallback
          ? {
              fallback: {
                destinations: [
                  {
                    name: fallback.split('.').pop(),
                    pay_per_token_config: { model: `models/${fallback}` },
                  },
                ],
              },
            }
          : {}),
      },
      rate_limits: [
        {
          key: 'RATE_LIMIT_KEY_USER_DEFAULT',
          renewal_period: 'RATE_LIMIT_RENEWAL_PERIOD_MINUTE',
          requests: '60',
        },
      ],
    },
  };
}

describe('Item (9) server/parts.ts — Repo contract, LIVE-vs-repo drift, parity, rollback_part, M17 fail-closed, and fresh install', () => {
  it('pins BASE_REPO_MODEL_SERVICES against bundles/core/resources/model_services.yml on disk', () => {
    const raw = fs.readFileSync(path.join(REPO_ROOT, 'bundles/core/resources/model_services.yml'), 'utf8');
    const parsed = parsePlainKitYaml(raw);
    const resources = parsed.resources as Record<string, unknown>;
    const services = resources.model_services as Record<string, unknown>;
    expect(Object.keys(services).sort()).toEqual(Object.keys(BASE_REPO_MODEL_SERVICES).sort());

    for (const [svcName, spec] of Object.entries(services)) {
      const extracted = extractYamlServiceRouting(spec);
      expect(extracted, `mismatch on ${svcName}`).toEqual(BASE_REPO_MODEL_SERVICES[svcName]);
    }
  });

  it('detects real coding_default Opus-vs-Sonnet LIVE-vs-repo drift and sets pricingDestinationModel strictly from LIVE UC destination', async () => {
    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.0/workspace/export') {
        return Promise.resolve(
          b64Json({
            environment: 'prod',
            release: RELEASE_SHA,
            status: 'finished',
            inputs_digest: CURRENT_DIGEST,
          })
        );
      }
      if (reqPath === '/api/ai-gateway/v2/coding-agent-configs') {
        return Promise.resolve({
          coding_agent_configs: [
            {
              default_agent: 'CODING_AGENT_CLAUDE_CODE',
              enabled_agents: [
                {
                  agent: 'CODING_AGENT_CLAUDE_CODE',
                  config: {
                    models: { model_services: ['cap_cat.cap_gateway.coding_default'] },
                    default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
                  },
                },
              ],
            },
          ],
        });
      }
      return Promise.resolve({});
    });

    const spApiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.1/unity-catalog/model-services') {
        return Promise.resolve({
          model_services: [
            { name: 'cap_cat.cap_gateway.coding_default' },
            { name: 'cap_cat.cap_gateway.coding_fast' },
            { name: 'cap_cat.cap_gateway.coding_codex' },
            { name: 'cap_cat.cap_gateway.cap_assistant' },
          ],
        });
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_default') {
        // LIVE routes coding_default to Opus 4.6 while repo model_services.yml routes to Sonnet 5.5!
        return Promise.resolve(
          makeLiveUcModelService(
            'cap_cat.cap_gateway.coding_default',
            'system.ai.databricks-claude-opus-4-6',
            'system.ai.databricks-claude-sonnet-5'
          )
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_fast') {
        return Promise.resolve(
          makeLiveUcModelService(
            'cap_cat.cap_gateway.coding_fast',
            'system.ai.databricks-claude-haiku-5-5',
            'system.ai.databricks-claude-sonnet-5'
          )
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_codex') {
        return Promise.resolve(
          makeLiveUcModelService(
            'cap_cat.cap_gateway.coding_codex',
            'system.ai.databricks-gpt-6-2-sol',
            'system.ai.databricks-gpt-6-1-sol'
          )
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.cap_assistant') {
        return Promise.resolve(
          makeLiveUcModelService(
            'cap_cat.cap_gateway.cap_assistant',
            'system.ai.databricks-claude-sonnet-5-5',
            'system.ai.databricks-claude-sonnet-5'
          )
        );
      }
      if (reqPath.startsWith('/api/2.1/unity-catalog/effective-permissions/model_service/')) {
        return Promise.resolve({ privilege_assignments: [] });
      }
      if (reqPath === '/api/2.1/unity-catalog/models') {
        return Promise.resolve({
          registered_models: [
            { full_name: 'system.ai.databricks-claude-opus-4-6' },
            { full_name: 'system.ai.databricks-claude-sonnet-5-5' },
          ],
        });
      }
      return Promise.resolve({});
    });

    const runSql: SqlRunner = vi.fn((stmt: string) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
      if (stmt.includes('/kill-switch.json')) return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
      throw new Error('PATH_NOT_FOUND');
    });

    const { invoke } = makeTestRouter({ apiCall, spApiCall, runSql });
    const res = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
    expect(res.status).toBe(200);

    const codingDefault = res.body.models.rows.find((r) => r.shortName === 'coding_default');
    expect(codingDefault).toBeDefined();
    expect(codingDefault!.hasDrift).toBe(true);
    expect(codingDefault!.driftSummary).toContain('system.ai.databricks-claude-opus-4-6');
    expect(codingDefault!.driftSummary).toContain('system.ai.databricks-claude-sonnet-5-5');
    // Pricing destination MUST read LIVE destination, NOT repo!
    expect(codingDefault!.pricingDestinationModel).toBe('system.ai.databricks-claude-opus-4-6');

    const codingFast = res.body.models.rows.find((r) => r.shortName === 'coding_fast');
    expect(codingFast?.hasDrift).toBe(false);
    expect(codingFast?.pricingDestinationModel).toBe('system.ai.databricks-claude-haiku-5-5');

    const codingCodex = res.body.models.rows.find((r) => r.shortName === 'coding_codex');
    expect(codingCodex).toMatchObject({
      hasDrift: false,
      pricingDestinationModel: 'system.ai.databricks-gpt-6-2-sol',
      repo: {
        destinations: ['system.ai.databricks-gpt-6-2-sol'],
        fallbacks: ['system.ai.databricks-gpt-6-1-sol'],
      },
    });

    // Until the upgrade lands, price the installed assistant using its live Sonnet destination.
    const assistant = res.body.models.rows.find((r) => r.shortName === 'cap_assistant');
    expect(assistant).toMatchObject({
      isAdminOnly: true,
      hasDrift: true,
      pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
      repo: {
        destinations: ['system.ai.databricks-gpt-6-3-astra'],
        fallbacks: ['system.ai.databricks-claude-sonnet-5-5', 'system.ai.databricks-claude-sonnet-5'],
      },
    });
  });

  it('proves Zero-Token Add model service form operations equal Assistant tool propose_draft_add_model_service byte-for-byte', async () => {
    const kitYamlText = makeSampleKitYaml(['coding_existing']);
    const cfgJsonText = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: { model_services: ['cap_cat.cap_gateway.coding_default'] },
            default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
          },
        },
        {
          agent: 'CODING_AGENT_CODEX',
          config: {
            models: { model_services: ['cap_cat.cap_gateway.coding_codex'] },
            default_models: { model: 'cap_cat.cap_gateway.coding_codex' },
          },
        },
      ],
    });

    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.0/workspace/export') {
        return Promise.resolve(
          b64Json({
            environment: 'prod',
            release: RELEASE_SHA,
            status: 'finished',
            inputs_digest: CURRENT_DIGEST,
          })
        );
      }
      return Promise.resolve({});
    });
    const runSql: SqlRunner = vi.fn((stmt: string) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[kitYamlText]]);
      if (stmt.includes('/coding-agent-config.json')) return Promise.resolve([[cfgJsonText]]);
      return Promise.resolve([]);
    });

    const formInput = {
      serviceName: 'coding_sonnet_next',
      primaryModel: 'system.ai.databricks-claude-sonnet-5-5',
      fallbackModel: 'system.ai.databricks-claude-sonnet-5',
      acknowledgedFallbackCompatibility: true,
      comment: 'Candidate Sonnet service',
      modelLabel: 'Claude Sonnet Next',
      addToExtraModelServices: true,
      addToClaudeModels: true,
      addToCodexModels: false,
    };

    // 1. Pure client builder output
    const pureBuilt = buildAddModelServiceOperations({
      input: formInput,
      env: 'prod',
      catalog: 'cap_cat',
      existingExtraServices: ['coding_existing'],
      enabledAgents: [
        { agent: 'CODING_AGENT_CLAUDE_CODE', modelServices: ['cap_cat.cap_gateway.coding_default'] },
        { agent: 'CODING_AGENT_CODEX', modelServices: ['cap_cat.cap_gateway.coding_codex'] },
      ],
    });

    // 2. UI Zero-Token form POST /api/cc/draft/quick-preview output
    const { invoke } = makeTestRouter({
      apiCall,
      spApiCall: vi.fn(() => Promise.resolve({})),
      runSql,
    });
    const formPreviewPayload = buildAddModelServiceQuickPreviewPayload({
      changeId: 'chg-add-parity-1',
      note: 'Parity check',
      input: formInput,
    });
    const uiRes = await invoke<{
      summary: string;
      touchesAccess: boolean;
      diffLines: unknown[];
      warnings: string[];
      proposalToken: string;
    }>('POST', '/api/cc/draft/quick-preview', {
      headers: {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      },
      body: formPreviewPayload,
    });
    expect(uiRes.status).toBe(200);

    // Decode signed payload from UI quick-preview token to compare exact editsJson bytes!
    const uiDecoded = JSON.parse(Buffer.from(uiRes.body.proposalToken.split('.')[0], 'base64url').toString('utf8')) as {
      editsJson: string;
      diffLines: unknown[];
      touchesAccess: boolean;
      warnings: string[];
    };

    // 3. Assistant tool `propose_draft_add_model_service` output
    const capturedToolProposals: ProposeDraftInput[] = [];
    const assistantTools = createAssistantTools({
      catalog: ENV.catalog,
      kitFolder: ENV.kitFolder,
      target: ENV.target,
      warehouse: ENV.warehouse,
      apiCall,
      spApiCall: apiCall,
      runSql,
      proposeDraft: (p) => {
        capturedToolProposals.push(p);
        return {
          proposalToken: 'tok_tool',
          action: p.action,
          changeId: p.changeId,
          summary: p.summary,
          touchesAccess: p.touchesAccess,
          params: p.params,
          diffLines: p.diffLines,
          warnings: p.warnings,
          expiresAt: '2026-12-01T02:00:00Z',
        };
      },
    });
    const addTool = assistantTools.find((t) => t.name === 'propose_draft_add_model_service');
    expect(addTool).toBeDefined();
    const toolRes = await addTool!.handler(
      {
        changeId: 'chg-add-parity-1',
        serviceName: formInput.serviceName,
        primaryModel: formInput.primaryModel,
        fallbackModel: formInput.fallbackModel,
        acknowledgedFallbackCompatibility: true,
        comment: formInput.comment,
        modelLabel: formInput.modelLabel,
        addToExtraModelServices: formInput.addToExtraModelServices,
        addToClaudeModels: formInput.addToClaudeModels,
        addToCodexModels: formInput.addToCodexModels,
        note: 'Parity check',
      },
      {}
    );
    expect(toolRes.isError).toBeUndefined();
    expect(capturedToolProposals).toHaveLength(1);
    const toolProposal = capturedToolProposals[0];

    // Mandatory byte-for-byte equality checks across pure builder, UI quick-preview, and Assistant tool:
    expect(uiDecoded.editsJson).toBe(toolProposal.editsJson);
    expect(pureBuilt.editsJson).toBe(toolProposal.editsJson);
    expect(JSON.stringify(uiDecoded.diffLines)).toBe(JSON.stringify(toolProposal.diffLines));
    expect(JSON.stringify(pureBuilt.diffLines)).toBe(JSON.stringify(toolProposal.diffLines));
    expect(uiDecoded.touchesAccess).toBe(toolProposal.touchesAccess);
    expect(uiDecoded.warnings).toEqual(toolProposal.warnings);
    expect(toolProposal.warnings).toContain(RULE_204_FALLBACK_WARNING);

    // Also verify server preparer refuses cap_assistant and existing services:
    await expect(
      prepareAddModelServiceDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        spApiCall: apiCall,
        runSql,
        changeId: 'chg-bad-cap',
        payload: { service_name: 'cap_assistant', primary_model: 'system.ai.databricks-claude-sonnet-5-5' },
      })
    ).rejects.toThrow(/cap_assistant/);
  });

  it('enforces all 5 server-side rollback_part refusals, never touches cap_ops/changes, and flags invisible Unicode <U+XXXX>', async () => {
    const sqlStatements: string[] = [];
    const apiCall: ApiCall = vi.fn(() =>
      Promise.resolve(
        b64Json({
          environment: 'prod',
          release: RELEASE_SHA,
          status: 'finished',
          inputs_digest: CURRENT_DIGEST,
        })
      )
    );

    const makeRollbackSql = (opts?: {
      killed?: string[];
      extra?: string[];
      missingSnapshot?: boolean;
      historicalMcp?: string[];
      historicalKillSwitch?: string[];
    }): SqlRunner =>
      vi.fn((stmt: string, params?: Record<string, string>) => {
        sqlStatements.push(stmt);
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (params?.tbl?.includes('change_approvals_v1') && params?.digest) {
          return Promise.resolve(params.digest === EARLIER_DIGEST ? [['1']] : []);
        }
        if (stmt.includes(CURRENT_DIGEST)) {
          if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml(opts?.extra ?? [])]]);
          if (stmt.includes('/kill-switch.json')) {
            return Promise.resolve([[JSON.stringify({ killed_model_services: opts?.killed ?? [] })]]);
          }
          if (stmt.includes('/coding-agent-config.json')) {
            return Promise.resolve([
              [
                JSON.stringify({
                  default_agent: 'CODING_AGENT_CLAUDE_CODE',
                  enabled_agents: [
                    {
                      agent: 'CODING_AGENT_CLAUDE_CODE',
                      config: { models: { model_services: ['cap_cat.cap_gateway.coding_default'] } },
                    },
                  ],
                  mcp_servers: ['system.ai.current_mcp'],
                }),
              ],
            ]);
          }
        }
        if (stmt.includes(EARLIER_DIGEST)) {
          if (opts?.missingSnapshot) {
            throw new Error('PATH_NOT_FOUND: snapshot missing');
          }
          if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml(opts?.extra ?? [])]]);
          if (stmt.includes('/kill-switch.json')) {
            return Promise.resolve([[JSON.stringify({ killed_model_services: opts?.historicalKillSwitch ?? [] })]]);
          }
          if (stmt.includes('/coding-agent-config.json')) {
            return Promise.resolve([
              [
                JSON.stringify({
                  default_agent: 'CODING_AGENT_CLAUDE_CODE',
                  enabled_agents: [
                    {
                      agent: 'CODING_AGENT_CLAUDE_CODE',
                      config: { models: { model_services: ['cap_cat.cap_gateway.coding_default'] } },
                    },
                  ],
                  mcp_servers: opts?.historicalMcp ?? ['system.ai.earlier_mcp'],
                }),
              ],
            ]);
          }
          if (stmt.includes('/model_services_prod.yml')) {
            return Promise.resolve([
              [
                [
                  'targets:',
                  '  kit:',
                  '    resources:',
                  '      model_services:',
                  '        coding_removed:',
                  '          config:',
                  '            routing:',
                  '              destinations:',
                  '                - name: sonnet',
                  '                  pay_per_token_config:',
                  '                    model: models/system.ai.databricks-claude-sonnet-5-5',
                ].join('\n'),
              ],
            ]);
          }
        }
        return Promise.resolve([]);
      });

    // Refusal 1: Target digest not found in cap_obs.change_approvals_v1
    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql(),
        changeId: 'chg-rb-unapproved',
        payload: { target_digest: UNAPPROVED_DIGEST, part_kind: 'mcp_servers' },
      })
    ).rejects.toThrow(/was not found as an approved tree_inputs/);

    // Refusal 2: Target digest equals currently applied inputs_digest (no-op)
    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql(),
        changeId: 'chg-rb-noop',
        payload: { target_digest: CURRENT_DIGEST, part_kind: 'mcp_servers' },
      })
    ).rejects.toThrow(/no-op rollback refused/);

    // Refusal 3: Target digest immutable cap_ops/inputs/<env>/<digest>/ snapshot missing
    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql({ missingSnapshot: true }),
        changeId: 'chg-rb-missing',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'mcp_servers' },
      })
    ).rejects.toThrow(/missing or unreadable/);

    // Refusal 4a: Rolling back model_service when target killed a service that is still routed refuses identically to Python
    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql({ historicalKillSwitch: ['coding_default'] }),
        changeId: 'chg-rb-killed',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'model_service', part_name: 'coding_default' },
      })
    ).rejects.toThrow(/references model service 'coding_default' which is currently killed in kill-switch\.json/);

    // Refusal 4b: Restoring a model_service absent from both current and historical snapshots is refused as a no-op
    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql({ extra: [] }),
        changeId: 'chg-rb-removed-svc',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'model_service', part_name: 'coding_removed' },
      })
    ).rejects.toThrow(/nothing to draft/);

    // Refusal 5: Unknown part_kind and path traversal in digest/part_name
    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql(),
        changeId: 'chg-rb-bad-kind',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'unknown_kind' },
      })
    ).rejects.toThrow(/unsupported part_kind/);

    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql(),
        changeId: 'chg-rb-traversal',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'skills', part_name: '../evil' },
      })
    ).rejects.toThrow(/forbidden path/);

    // Historical config containing invisible Unicode (U+200B Default_Ignorable + U+F8FF Private Use) is refused fail-closed
    // by Finding 0's strict JSON config validator (matching Python _run_rollback_part), and escapeVisibleUnicode escapes both tags.
    await expect(
      prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeRollbackSql({ historicalMcp: ['system.ai.docs\u200B\uF8FF'] }),
        changeId: 'chg-rb-unicode',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'mcp_servers' },
      })
    ).rejects.toThrow(/U\+200B/);
    const escaped = escapeVisibleUnicode('system.ai.docs\u200B\uF8FF');
    expect(escaped.hasInvisible).toBe(true);
    expect(escaped.escaped).toContain('<U+200B>');
    expect(escaped.escaped).toContain('<U+F8FF>');

    // Verify ZERO SQL queries ever read cap_ops/changes!
    expect(sqlStatements.some((s) => s.includes('cap_ops/changes'))).toBe(false);
  });

  describe('M17 Risk #1 upgrade-order fail-closed tests per route', () => {
    it('degrades gracefully with "Not available until the upgrade finishes" when env vars are unconfigured (0 SP calls)', async () => {
      const spApiCall: ApiCall = vi.fn(() => Promise.resolve({}));
      const unconfiguredEnv = { ...ENV, catalog: '', warehouse: '' };
      const { invoke } = makeTestRouter({
        env: unconfiguredEnv,
        apiCall: vi.fn(() => Promise.resolve({})),
        spApiCall,
        runSql: vi.fn(() => Promise.resolve([])),
      });

      const r1 = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
      const r2 = await invoke<PartsHistoryResponse>('GET', '/api/cc/parts/history', {
        query: { partKind: 'mcp_servers' },
      });
      const r3 = await invoke<PartsCoverageResponse>('GET', '/api/cc/parts/coverage');

      expect(r1.status).toBe(200);
      expect(r1.body.upgradeNote).toBe(UPGRADE_NOT_FINISHED_NOTE);
      expect(r2.status).toBe(200);
      expect(r2.body.upgradeNote).toBe(UPGRADE_NOT_FINISHED_NOTE);
      expect(r3.status).toBe(200);
      expect(r3.body.upgradeNote).toBe(UPGRADE_NOT_FINISHED_NOTE);
      expect(spApiCall).not.toHaveBeenCalled();
    });

    it('degrades gracefully on missing cap_skills_* SP grant, missing change_approvals_v1, and missing harbor_trial_sessions (never 500)', async () => {
      const apiCall: ApiCall = vi.fn(() =>
        Promise.resolve(
          b64Json({
            environment: 'prod',
            release: RELEASE_SHA,
            status: 'finished',
            inputs_digest: CURRENT_DIGEST,
          })
        )
      );
      const spApiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
        if (reqPath === '/api/2.1/unity-catalog/skills') {
          throw new Error('PERMISSION_DENIED: User does not have USE_SCHEMA on cap_skills_stable');
        }
        if (reqPath === '/api/2.1/unity-catalog/models') {
          throw new Error('PERMISSION_DENIED: system.ai listing restricted');
        }
        return Promise.resolve({});
      });
      const runSql: SqlRunner = vi.fn((stmt: string, params?: Record<string, string>) => {
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (params?.tbl?.includes('change_approvals_v1')) {
          throw new Error('TABLE_OR_VIEW_NOT_FOUND: cap_cat.cap_obs.change_approvals_v1 does not exist');
        }
        if (params?.tbl?.includes('harbor_trial_sessions')) {
          throw new Error('TABLE_OR_VIEW_NOT_FOUND: cap_cat.cap_evals.harbor_trial_sessions does not exist');
        }
        if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
        throw new Error('PATH_NOT_FOUND');
      });

      const { invoke } = makeTestRouter({ apiCall, spApiCall, runSql });

      const partsRes = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
      expect(partsRes.status).toBe(200);
      expect(partsRes.body.skills.skillsGrantMissing).toBe(true);
      expect(partsRes.body.skills.upgradeNote).toBe(UPGRADE_NOT_FINISHED_NOTE);
      expect(partsRes.body.models.foundationModels).toEqual([]);
      expect(partsRes.body.models.foundationModelsFallbackReason).toContain('system.ai');

      const historyRes = await invoke<PartsHistoryResponse>('GET', '/api/cc/parts/history', {
        query: { partKind: 'skills' },
      });
      expect(historyRes.status).toBe(200);
      expect(historyRes.body.entries).toEqual([]);
      expect(historyRes.body.upgradeNote).toBe(UPGRADE_NOT_FINISHED_NOTE);

      const covRes = await invoke<PartsCoverageResponse>('GET', '/api/cc/parts/coverage');
      expect(covRes.status).toBe(200);
      expect(covRes.body.totalTrials30d).toBe(0);
      expect(covRes.body.upgradeNote).toBe(UPGRADE_NOT_FINISHED_NOTE);
    });

    it('fails closed (403, 0 SP calls) when caller OBO verification fails', async () => {
      const spApiCall: ApiCall = vi.fn(() => Promise.resolve({}));
      const { invoke } = makeTestRouter({
        apiCall: vi.fn(() => Promise.resolve({})),
        spApiCall,
        runSql: vi.fn(() => {
          throw new Error('PERMISSION_DENIED: Warehouse access denied');
        }),
      });
      const res = await invoke('GET', '/api/cc/parts');
      expect(res.status).toBe(403);
      expect(spApiCall).not.toHaveBeenCalled();
    });
  });

  it('fresh install, no data: returns only base model services, 0 skills, 0 MCP services, 0 approvals, 0 trial sessions, allowEvalLaunch=false', async () => {
    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.0/workspace/export') {
        return Promise.resolve(
          b64Json({
            environment: 'prod',
            release: RELEASE_SHA,
            status: 'finished',
            inputs_digest: CURRENT_DIGEST,
          })
        );
      }
      if (reqPath === '/api/ai-gateway/v2/coding-agent-configs') {
        return Promise.resolve({
          coding_agent_configs: [
            {
              default_agent: 'CODING_AGENT_CLAUDE_CODE',
              enabled_agents: [
                {
                  agent: 'CODING_AGENT_CLAUDE_CODE',
                  config: {
                    models: {
                      model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
                    },
                    default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
                  },
                },
                {
                  agent: 'CODING_AGENT_CODEX',
                  config: {
                    models: { model_services: ['cap_cat.cap_gateway.coding_codex'] },
                    default_models: { model: 'cap_cat.cap_gateway.coding_codex' },
                  },
                },
              ],
              mcp_servers: { names: [] },
              skills: { names: [] },
            },
          ],
        });
      }
      return Promise.resolve({});
    });

    const spApiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.1/unity-catalog/model-services') {
        return Promise.resolve({
          model_services: [
            { name: 'cap_cat.cap_gateway.coding_default' },
            { name: 'cap_cat.cap_gateway.coding_fast' },
            { name: 'cap_cat.cap_gateway.coding_codex' },
          ],
        });
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_default') {
        return Promise.resolve(
          makeLiveUcModelService(
            'cap_cat.cap_gateway.coding_default',
            'system.ai.databricks-claude-sonnet-5-5',
            'system.ai.databricks-claude-sonnet-5'
          )
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_fast') {
        return Promise.resolve(
          makeLiveUcModelService(
            'cap_cat.cap_gateway.coding_fast',
            'system.ai.databricks-claude-haiku-5-5',
            'system.ai.databricks-claude-sonnet-5'
          )
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_codex') {
        return Promise.resolve(
          makeLiveUcModelService(
            'cap_cat.cap_gateway.coding_codex',
            'system.ai.databricks-gpt-6-2-sol',
            'system.ai.databricks-gpt-6-1-sol'
          )
        );
      }
      if (reqPath.startsWith('/api/2.1/unity-catalog/effective-permissions/')) {
        return Promise.resolve({ privilege_assignments: [] });
      }
      if (reqPath === '/api/2.1/unity-catalog/mcp-services') {
        return Promise.resolve({ mcp_services: [] });
      }
      if (reqPath === '/api/2.1/unity-catalog/skills') {
        return Promise.resolve({ skills: [] });
      }
      return Promise.resolve({});
    });

    const runSql: SqlRunner = vi.fn((stmt: string, params?: Record<string, string>) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml([], 'false')]]);
      if (stmt.includes('/kill-switch.json')) return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
      if (params?.tbl?.includes('change_approvals_v1')) return Promise.resolve([]);
      if (params?.tbl?.includes('harbor_trial_sessions')) return Promise.resolve([]);
      throw new Error('PATH_NOT_FOUND');
    });

    const { invoke } = makeTestRouter({ apiCall, spApiCall, runSql });

    const overview = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
    expect(overview.status).toBe(200);
    expect(overview.body.upgradeNote).toBeNull();
    expect(overview.body.models.rows.filter((r) => !r.isAdminOnly).map((r) => r.shortName)).toEqual([
      'coding_default',
      'coding_fast',
      'coding_codex',
    ]);
    expect(overview.body.mcp.rows).toEqual([]);
    expect(overview.body.skills.rows).toEqual([]);
    expect(overview.body.harnesses.allowEvalLaunch).toBe(false);

    const history = await invoke<PartsHistoryResponse>('GET', '/api/cc/parts/history', {
      query: { partKind: 'model_service', partName: 'coding_default' },
    });
    expect(history.status).toBe(200);
    expect(history.body.entries).toEqual([]);
    expect(history.body.upgradeNote).toBeNull();

    const coverage = await invoke<PartsCoverageResponse>('GET', '/api/cc/parts/coverage');
    expect(coverage.status).toBe(200);
    expect(coverage.body.totalTrials30d).toBe(0);
    expect(coverage.body.skills).toEqual({});
    expect(coverage.body.mcpServers).toEqual({});
    expect(coverage.body.upgradeNote).toBeNull();
  });

  it('parses task.toml [metadata] covers_* and validates covers_* template-injection refusal in validateAdoptInput', () => {
    const sampleToml = [
      'version = "1.0"',
      '[metadata]',
      'work_type = "coding"',
      'covers_skills = ["release-notes", "sql-tuning"]',
      'covers_mcp_servers = ["system.ai.databricks_docs"]',
      'covers_harnesses = ["claude-code"]',
      '[verifier]',
      'timeout_sec = 300',
    ].join('\n');
    expect(parseTaskTomlCoversMetadata(sampleToml)).toEqual({
      coversSkills: ['release-notes', 'sql-tuning'],
      coversMcpServers: ['system.ai.databricks_docs'],
      coversHarnesses: ['claude-code'],
    });

    const valid = validateAdoptInput({
      changeId: 'chg-adopt-cov',
      primaryExampleId: 'ex-1',
      genId: 'gen-1',
      taskSlug: 'task-1',
      workType: 'coding',
      coversSkills: ['release-notes'],
      coversMcpServers: ['system.ai.databricks_docs'],
      coversHarnesses: ['claude-code'],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.coversSkills).toEqual(['release-notes']);
      expect(valid.value.coversMcpServers).toEqual(['system.ai.databricks_docs']);
      expect(valid.value.coversHarnesses).toEqual(['claude-code']);
    }

    const injected = validateAdoptInput({
      changeId: 'chg-adopt-bad',
      primaryExampleId: 'ex-1',
      genId: 'gen-1',
      taskSlug: 'task-1',
      workType: 'coding',
      coversSkills: ['${var.secret}'],
    });
    expect(injected.ok).toBe(false);
    if (!injected.ok) {
      expect(injected.error).toContain('forbidden template');
    }
  });

  describe('Parts v2 follow-ups: failed reads -> unknown (Probes A & B), single allow_eval_launch source, Rule #204 strict ack, rollback parity, who-can-use, and validators', () => {
    const baseInstall = b64Json({
      environment: 'prod',
      release: RELEASE_SHA,
      status: 'finished',
      inputs_digest: CURRENT_DIGEST,
    });
    const cfgWithSkill = JSON.stringify({
      enabled_agents: [],
      skills: { names: ['cap_cat.cap_skills_stable.release-notes-v1'] },
      mcp_servers: { names: ['cap_cat.cap_gateway.probe_mcp'] },
    });

    it('PROBE A: generic UC skills read failure renders configured skill as unknown (NEVER in_sync)', async () => {
      const apiCall: ApiCall = vi.fn(() => Promise.resolve(baseInstall));
      const spApiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
        if (reqPath === '/api/2.1/unity-catalog/skills') throw new Error('INTERNAL_ERROR: upstream returned 500');
        return Promise.resolve({});
      });
      const runSql: SqlRunner = vi.fn((stmt: string) => {
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (stmt.includes('coding-agent-config.json')) return Promise.resolve([[cfgWithSkill]]);
        if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
        throw new Error('PATH_NOT_FOUND');
      });
      const { invoke } = makeTestRouter({ apiCall, spApiCall, runSql });
      const res = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
      const row = res.body.skills.rows.find((r) => r.fqn.endsWith('release-notes-v1'));
      expect(row?.driftStatus).not.toBe('in_sync');
      expect(row?.driftStatus).toBe('unknown');
    });

    it('PROBE B: generic MCP/model-services read failure renders unknown state (NEVER config_only)', async () => {
      const apiCall: ApiCall = vi.fn(() => Promise.resolve(baseInstall));
      const spApiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
        if (
          reqPath.startsWith('/api/2.1/unity-catalog/model-services') ||
          reqPath === '/api/2.1/unity-catalog/mcp-services'
        ) {
          throw new Error('INTERNAL_ERROR: upstream returned 500');
        }
        return Promise.resolve({});
      });
      const runSql: SqlRunner = vi.fn((stmt: string) => {
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (stmt.includes('coding-agent-config.json')) return Promise.resolve([[cfgWithSkill]]);
        if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
        throw new Error('PATH_NOT_FOUND');
      });
      const { invoke } = makeTestRouter({ apiCall, spApiCall, runSql });
      const res = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
      const base = res.body.models.rows.find((r) => r.shortName === 'coding_default');
      const mcp = res.body.mcp.rows.find((r) => r.fqn.endsWith('probe_mcp'));
      expect(base?.healthStatus).not.toBe('config_only');
      expect(base?.healthStatus).toBe('unknown');
      expect(mcp?.status).not.toBe('config_only');
      expect(mcp?.status).toBe('unknown');
    });

    it('T7: reads CAP_ALLOW_EVAL_LAUNCH env var as the single source of truth (same helper as Broker), ignoring kit.yaml', async () => {
      const prevEnv = process.env.CAP_ALLOW_EVAL_LAUNCH;
      try {
        const apiCall: ApiCall = vi.fn(() => Promise.resolve(baseInstall));
        const spApiCall: ApiCall = vi.fn(() => Promise.resolve({}));
        const kitFalse = makeSampleKitYaml([], 'false');
        const kitTrue = makeSampleKitYaml([], 'true');

        for (const [envVal, yamlText, expected] of [
          [undefined, kitTrue, false],
          ['false', kitTrue, false],
          ['1', kitTrue, false],
          ['true', kitFalse, true],
        ] as const) {
          if (envVal === undefined) delete process.env.CAP_ALLOW_EVAL_LAUNCH;
          else process.env.CAP_ALLOW_EVAL_LAUNCH = envVal;
          const { invoke } = makeTestRouter({
            apiCall,
            spApiCall,
            runSql: vi.fn((stmt: string) => {
              if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
              if (stmt.includes('/kit.yaml')) return Promise.resolve([[yamlText]]);
              throw new Error('PATH_NOT_FOUND');
            }),
          });
          const res = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
          expect(res.status).toBe(200);
          expect(res.body.harnesses.allowEvalLaunch).toBe(expected);
        }
      } finally {
        if (prevEnv === undefined) delete process.env.CAP_ALLOW_EVAL_LAUNCH;
        else process.env.CAP_ALLOW_EVAL_LAUNCH = prevEnv;
      }
    });

    it('derives whoCanUse for Tools (MCP) and Skills strictly from kit.yaml labelled "per the kit\'s config" with ZERO new SP calls', async () => {
      const spPaths: string[] = [];
      const spApiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
        spPaths.push(reqPath);
        return Promise.resolve({});
      });
      const kitWithPoliciesAndBeta = [
        makeSampleKitYaml().trimEnd(),
        '  beta_skill_users: ["beta-testers-group"]',
        '  grant_policies:',
        '    grant_approved_mcp_services:',
        '      schema: "system.ai"',
        '      for_securable_type: "MCP_SERVICE"',
        '      to_principals: ["account users"]',
        "      when_condition: \"has_tag_value('access_status', 'approved')\"",
        '',
      ].join('\n');
      const { invoke } = makeTestRouter({
        apiCall: vi.fn(() => Promise.resolve(baseInstall)),
        spApiCall,
        runSql: vi.fn((stmt: string) => {
          if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
          if (stmt.includes('/kit.yaml')) return Promise.resolve([[kitWithPoliciesAndBeta]]);
          throw new Error('PATH_NOT_FOUND');
        }),
      });
      const res = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
      expect(res.status).toBe(200);
      expect(res.body.mcp.whoCanUse).toEqual({
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        modelServiceUsers: ['devs-group'],
        probeClientId: 'probe-1',
        mcpGrantPolicies: [
          {
            name: 'grant_approved_mcp_services',
            schema: 'system.ai',
            principals: ['account users'],
            whenCondition: "has_tag_value('access_status', 'approved')",
          },
        ],
      });
      expect(res.body.skills.whoCanUse).toEqual({
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        stableReaders: ['devs-group', 'probe-1'],
        betaReaders: ['beta-testers-group', 'probe-1'],
        probeClientId: 'probe-1',
      });
      expect(
        spPaths.some((p) => p.includes('effective-permissions/mcp') || p.includes('effective-permissions/skill'))
      ).toBe(false);
    });

    it('Rule #204 & Nit #9b: enforces strict boolean acknowledgedFallbackCompatibility === true across preview, confirm, and tool, plus base model_services.yml collision check', async () => {
      const cfgJson = JSON.stringify({
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: { models: { model_services: ['cap_cat.cap_gateway.coding_default'] } },
          },
        ],
      });
      const apiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
        if (reqPath === '/api/2.0/workspace/export') return Promise.resolve(baseInstall);
        if (reqPath === '/api/2.2/jobs/list') {
          return Promise.resolve({ jobs: [{ job_id: 99, settings: { name: 'cap-draft-change' } }] });
        }
        if (reqPath === '/api/2.2/jobs/run-now') {
          return Promise.resolve({ run_id: 501 });
        }
        return Promise.resolve({});
      });
      const baseYamlWithCustom = [
        'resources:',
        '  model_services:',
        '    coding_base_custom:',
        '      config:',
        '        routing:',
        '          destinations:',
        '            - name: sonnet',
        '              pay_per_token_config:',
        '                model: models/system.ai.databricks-claude-sonnet-5-5',
      ].join('\n');
      const runSql: SqlRunner = vi.fn((stmt: string) => {
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
        if (stmt.includes('/coding-agent-config.json')) return Promise.resolve([[cfgJson]]);
        if (stmt.includes('/bundles/core/resources/model_services.yml')) return Promise.resolve([[baseYamlWithCustom]]);
        return Promise.resolve([]);
      });

      // Nit #9b: Collisions against base bundles/core/resources/model_services.yml are refused!
      await expect(
        prepareAddModelServiceDraft({
          catalog: ENV.catalog,
          target: ENV.target,
          kitFolder: ENV.kitFolder,
          apiCall,
          runSql,
          changeId: 'chg-collide-base',
          payload: {
            service_name: 'coding_base_custom',
            primary_model: 'system.ai.databricks-claude-sonnet-5-5',
          },
        })
      ).rejects.toThrow(/already exists/);

      // Rule #204: Every non-`true` value (undefined, false, "true", 1) is rejected when fallback_model is set!
      for (const badAck of [undefined, false, 'true', 1]) {
        await expect(
          prepareAddModelServiceDraft({
            catalog: ENV.catalog,
            target: ENV.target,
            kitFolder: ENV.kitFolder,
            apiCall,
            runSql,
            changeId: 'chg-bad-ack',
            payload: {
              service_name: 'coding_candidate_fb',
              primary_model: 'system.ai.databricks-claude-sonnet-5-5',
              fallback_model: 'system.ai.databricks-claude-sonnet-5',
              ...(badAck !== undefined ? { acknowledgedFallbackCompatibility: badAck } : {}),
            },
          })
        ).rejects.toThrow(/acknowledgedFallbackCompatibility: true/);
      }

      const { invoke } = makeTestRouter({ apiCall, spApiCall: vi.fn(() => Promise.resolve({})), runSql });
      const previewRes = await invoke<{ proposalToken: string; requiresFallbackCompatibilityAck?: boolean }>(
        'POST',
        '/api/cc/draft/quick-preview',
        {
          headers: {
            'content-type': 'application/json',
            'x-cc-action': 'draft-quick-preview',
            'x-forwarded-email': 'alice@example.com',
          },
          body: {
            kind: 'add_model_service',
            changeId: 'chg-ok-ack',
            serviceName: 'coding_candidate_fb',
            primaryModel: 'system.ai.databricks-claude-sonnet-5-5',
            fallbackModel: 'system.ai.databricks-claude-sonnet-5',
            acknowledgedFallbackCompatibility: true,
          },
        }
      );
      expect(previewRes.status).toBe(200);
      expect(previewRes.body.requiresFallbackCompatibilityAck).toBe(true);

      // Quick-confirm rejects non-boolean or false acknowledgement WITHOUT consuming the one-time token:
      for (const badAck of [undefined, false, 'true', 1]) {
        const denied = await invoke('POST', '/api/cc/draft/quick-confirm', {
          headers: {
            'content-type': 'application/json',
            'x-cc-action': 'draft-quick-confirm',
            'x-forwarded-email': 'alice@example.com',
          },
          body: {
            proposalToken: previewRes.body.proposalToken,
            ...(badAck !== undefined ? { acknowledgedFallbackCompatibility: badAck } : {}),
          },
        });
        expect(denied.status).toBe(400);
      }

      // Strict boolean true succeeds with 202:
      const confirmed = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          proposalToken: previewRes.body.proposalToken,
          acknowledgedFallbackCompatibility: true,
        },
      });
      expect(confirmed.status).toBe(202);

      // Without fallbackModel, acknowledgedFallbackCompatibility is NOT required:
      const noFb = await prepareAddModelServiceDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        spApiCall: apiCall,
        runSql,
        changeId: 'chg-no-fb',
        payload: {
          service_name: 'coding_no_fallback',
          primary_model: 'system.ai.databricks-claude-sonnet-5-5',
        },
      });
      expect(noFb.payload.fallback_model).toBeUndefined();
      expect(
        formatFallbackCompatibilityAckLabel(
          'system.ai.databricks-claude-sonnet-5',
          'system.ai.databricks-claude-sonnet-5-5'
        )
      ).toBe(
        'I checked that system.ai.databricks-claude-sonnet-5 accepts every parameter system.ai.databricks-claude-sonnet-5-5 takes (adaptive thinking included)'
      );
    });

    it('T3, P4 (TS), & base_inputs rollback parity: kills killed-service config rollback, allows approved system.ai.* on rollback while refusing NEW system.ai.*, and accepts base_inputs', async () => {
      const apiCall: ApiCall = vi.fn(() => Promise.resolve(baseInstall));
      const baseOnlyDigest = 'e'.repeat(64);

      const makeSql = (opts: {
        curModels: string[];
        tgtModels: string[];
        killed?: string[];
        tgtSmartTierModel?: string;
        approveViaBaseInputs?: boolean;
      }): SqlRunner =>
        vi.fn((stmt: string, params?: Record<string, string>) => {
          if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
          if (params?.tbl?.includes('change_approvals_v1')) {
            if (params.digest) {
              if (opts.approveViaBaseInputs) {
                expect(stmt).toContain('base_inputs = :digest');
                return Promise.resolve(params.digest === baseOnlyDigest ? [['1']] : []);
              }
              return Promise.resolve(params.digest === EARLIER_DIGEST ? [['1']] : []);
            }
            // GET /api/cc/parts/history query: single row whose base_inputs is baseOnlyDigest!
            return Promise.resolve([['chg-1', baseOnlyDigest, RELEASE_SHA, CURRENT_DIGEST, 'First change', '1']]);
          }
          if (stmt.includes(CURRENT_DIGEST)) {
            if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
            if (stmt.includes('/kill-switch.json')) {
              return Promise.resolve([[JSON.stringify({ killed_model_services: opts.killed ?? [] })]]);
            }
            if (stmt.includes('/coding-agent-config.json')) {
              return Promise.resolve([
                [
                  JSON.stringify({
                    default_agent: 'CODING_AGENT_CLAUDE_CODE',
                    enabled_agents: [
                      {
                        agent: 'CODING_AGENT_CLAUDE_CODE',
                        config: { models: { model_services: opts.curModels } },
                      },
                    ],
                  }),
                ],
              ]);
            }
          }
          if (stmt.includes(EARLIER_DIGEST) || stmt.includes(baseOnlyDigest)) {
            if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
            if (stmt.includes('/kill-switch.json')) {
              return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
            }
            if (stmt.includes('/coding-agent-config.json')) {
              return Promise.resolve([
                [
                  JSON.stringify({
                    default_agent: 'CODING_AGENT_CLAUDE_CODE',
                    enabled_agents: [
                      {
                        agent: 'CODING_AGENT_CLAUDE_CODE',
                        config: { models: { model_services: opts.tgtModels } },
                      },
                    ],
                    ...(opts.tgtSmartTierModel
                      ? { smart_defaults: { tiers: [{ tier: 'fast', recommended_model: opts.tgtSmartTierModel }] } }
                      : {}),
                  }),
                ],
              ]);
            }
          }
          return Promise.resolve([]);
        });

      // T3: Rolling coding_agent_config back to snapshot referencing currently killed coding_fast -> refused!
      await expect(
        prepareRollbackPartDraft({
          catalog: ENV.catalog,
          target: ENV.target,
          kitFolder: ENV.kitFolder,
          apiCall,
          runSql: makeSql({
            curModels: ['cap_cat.cap_gateway.coding_default'],
            tgtModels: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
            killed: ['coding_fast'],
          }),
          changeId: 'chg-t3-killed-cfg',
          payload: { target_digest: EARLIER_DIGEST, part_kind: 'coding_agent_config' },
        })
      ).rejects.toThrow(/currently killed in kill-switch\.json/);

      // P4 (Allowed): Rolling coding_agent_config back to approved snapshot that ALREADY had system.ai.* -> allowed!
      const p4Allowed = await prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: makeSql({
          curModels: ['cap_cat.cap_gateway.coding_default'],
          tgtModels: ['cap_cat.cap_gateway.coding_default', 'system.ai.databricks-claude-opus-4-6'],
        }),
        changeId: 'chg-p4-ts-ok',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'coding_agent_config' },
      });
      expect(p4Allowed.diffLines.length).toBeGreaterThan(0);

      // P4 (Refused): Introducing a NEW direct system.ai.* ref NOT in approved target/current (e.g. rolling model_service when current config lacks it, or unapproved smart_defaults) -> refused!
      const badMergedSql: SqlRunner = vi.fn((stmt: string, params?: Record<string, string>) => {
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (params?.tbl?.includes('change_approvals_v1')) return Promise.resolve([['1']]);
        if (stmt.includes(CURRENT_DIGEST)) {
          if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml(['coding_cand'])]]);
          if (stmt.includes('/kill-switch.json'))
            return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
          if (stmt.includes('/coding-agent-config.json')) {
            return Promise.resolve([
              [
                JSON.stringify({
                  default_agent: 'CODING_AGENT_CLAUDE_CODE',
                  enabled_agents: [
                    {
                      agent: 'CODING_AGENT_CLAUDE_CODE',
                      config: {
                        models: { model_services: ['cap_cat.cap_gateway.coding_default'] },
                        default_models: { default_model: 'system.ai.databricks-claude-opus-4-6' },
                      },
                    },
                  ],
                }),
              ],
            ]);
          }
        }
        if (stmt.includes(EARLIER_DIGEST)) {
          if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml(['coding_cand'])]]);
          if (stmt.includes('/coding-agent-config.json')) {
            return Promise.resolve([
              [
                JSON.stringify({
                  default_agent: 'CODING_AGENT_CLAUDE_CODE',
                  enabled_agents: [
                    {
                      agent: 'CODING_AGENT_CLAUDE_CODE',
                      config: {
                        models: {
                          model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_cand'],
                        },
                      },
                    },
                  ],
                }),
              ],
            ]);
          }
        }
        return Promise.resolve([]);
      });
      await expect(
        prepareRollbackPartDraft({
          catalog: ENV.catalog,
          target: ENV.target,
          kitFolder: ENV.kitFolder,
          apiCall,
          runSql: badMergedSql,
          changeId: 'chg-p4-ts-dm-mismatch',
          payload: { target_digest: EARLIER_DIGEST, part_kind: 'model_service', part_name: 'coding_cand' },
        })
      ).rejects.toThrow(/is not in model_services/);

      // P4 (Refused): Malformed system.ai.* FQN in rollback target -> refused!
      await expect(
        prepareRollbackPartDraft({
          catalog: ENV.catalog,
          target: ENV.target,
          kitFolder: ENV.kitFolder,
          apiCall,
          runSql: makeSql({
            curModels: ['cap_cat.cap_gateway.coding_default'],
            tgtModels: ['cap_cat.cap_gateway.coding_default', 'system.ai..bad'],
          }),
          changeId: 'chg-p4-ts-bad',
          payload: { target_digest: EARLIER_DIGEST, part_kind: 'coding_agent_config' },
        })
      ).rejects.toThrow(/malformed system\.ai model/);

      // base_inputs parity (#229): GET /api/cc/parts/history lists baseOnlyDigest AND prepareRollbackPartDraft accepts it!
      const baseSql = makeSql({
        curModels: ['cap_cat.cap_gateway.coding_default'],
        tgtModels: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
        approveViaBaseInputs: true,
      });
      const { invoke } = makeTestRouter({ apiCall, spApiCall: vi.fn(() => Promise.resolve({})), runSql: baseSql });
      const histRes = await invoke<PartsHistoryResponse>('GET', '/api/cc/parts/history', {
        query: { partKind: 'coding_agent_config' },
      });
      expect(histRes.status).toBe(200);
      expect(histRes.body.entries.map((e) => e.treeInputs)).toContain(baseOnlyDigest);

      const rbBase = await prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql: baseSql,
        changeId: 'chg-rb-base-inputs',
        payload: { target_digest: baseOnlyDigest, part_kind: 'coding_agent_config' },
      });
      expect(rbBase.payload.target_digest).toBe(baseOnlyDigest);
    });

    it('T6, T8, T9, T11, T12: pins Default_Ignorable-only Unicode escape (U+FE0F, U+034F, U+3164) and name/FQN validators', () => {
      // T6: U+FE0F (Variation Selector-16, Mn) & U+034F (Combining Grapheme Joiner, Mn) & U+3164 (Hangul Filler, Lo)
      const esc = escapeVisibleUnicode('icon\uFE0Fjoin\u034Ffill\u3164done');
      expect(esc.hasInvisible).toBe(true);
      expect(esc.count).toBe(3);
      expect(esc.escaped).toBe('icon<U+FE0F>join<U+034F>fill<U+3164>done');

      // T8: Invalid serviceName patterns
      for (const badName of ['UpperCase', '1digit_start', 'a', 'has-hyphen', 'a'.repeat(64)]) {
        const r = validateNewModelServiceInput(
          { serviceName: badName, primaryModel: 'system.ai.databricks-claude-sonnet-5-5' },
          new Set()
        );
        expect(r.ok, `expected ${badName} to fail T8`).toBe(false);
      }

      // T9: Base services rejected even when existingServices passed to validateNewModelServiceInput is empty!
      for (const baseSvc of ['coding_default', 'coding_fast', 'coding_codex']) {
        const r = validateNewModelServiceInput(
          { serviceName: baseSvc, primaryModel: 'system.ai.databricks-claude-sonnet-5-5' },
          new Set()
        );
        expect(r.ok, `expected base service ${baseSvc} to fail T9`).toBe(false);
      }

      // T11: Invalid fallbackModel FQNs
      for (const badFb of ['cap_cat.cap_gateway.coding_fast', 'claude-sonnet-5', 'system.ai.', 'system.ai.bad/slash']) {
        const r = validateNewModelServiceInput(
          {
            serviceName: 'coding_valid_svc',
            primaryModel: 'system.ai.databricks-claude-sonnet-5-5',
            fallbackModel: badFb,
          },
          new Set()
        );
        expect(r.ok, `expected fallback ${badFb} to fail T11`).toBe(false);
      }

      // T12: Non-empty invalid primaryModel FQNs
      for (const badPri of [
        'cap_cat.cap_gateway.coding_default',
        'claude-sonnet-5-5',
        'system.ai.',
        'system.ai.bad space',
      ]) {
        const r = validateNewModelServiceInput({ serviceName: 'coding_valid_svc', primaryModel: badPri }, new Set());
        expect(r.ok, `expected primary ${badPri} to fail T12`).toBe(false);
      }
    });
  });

  describe('Parts v3 review fixes (model_service rollback parity, M14, eval flag, regex, and read-failure probes)', () => {
    const RELEASE_SHA = 'a'.repeat(64);
    const CURRENT_DIGEST = 'b'.repeat(64);
    const EARLIER_DIGEST = 'c'.repeat(64);
    const SKILL = 'cap_cat.cap_skills_stable.release-notes-v1';
    const BETA_SKILL = 'cap_cat.cap_skills_beta.beta-notes-v1';
    const MCP = 'cap_cat.cap_gateway.probe_mcp';

    const GENERIC = () => new Error('INTERNAL_ERROR: upstream returned 500');
    const DENIED = () =>
      Object.assign(new Error('PERMISSION_DENIED: user lacks USE on catalog cap_cat'), {
        statusCode: 403,
        errorCode: 'PERMISSION_DENIED',
      });
    const MISSING = () =>
      Object.assign(new Error('NOT_FOUND: object does not exist'), { statusCode: 404, errorCode: 'NOT_FOUND' });

    function sampleKitYaml(extra?: { allowEvalLaunch?: string; extraServices?: string[] }): string {
      const extraLine = extra?.extraServices ? `  extra_model_services: ${JSON.stringify(extra.extraServices)}\n` : '';
      return [
        'catalog: "cap_cat"',
        'workspace_host: "https://workspace.example.invalid"',
        'workspace_id: "1"',
        'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
        'warehouse_id: "wh-1"',
        'kit_folder: "/Workspace/kit"',
        'ci_client_id: "ci-1"',
        'probe_client_id: "probe-1"',
        'eval_client_id: "eval-1"',
        'trial_client_id: "trial-1"',
        'bundles:',
        '  admin:',
        `    allow_eval_launch: "${extra?.allowEvalLaunch ?? 'false'}"`,
        'terraform:',
        extraLine.trimEnd(),
        '  model_service_users: ["devs-group"]',
        '  trace_table: "cap_cat.default.otel_spans"',
        '  trace_view_days: 30',
        '',
      ]
        .filter((line, idx, arr) => !(line === '' && idx > 0 && arr[idx - 1] === 'terraform:'))
        .join('\n');
    }

    const liveSvc = (fqn: string) => ({
      name: fqn,
      effective_owner: 'cap-owners',
      supported_api_types: ['anthropic/v1/messages'],
      config: {
        routing: {
          destinations: [
            { name: 'm', pay_per_token_config: { model: 'models/system.ai.databricks-claude-sonnet-5-5' } },
          ],
        },
        rate_limits: [],
      },
    });

    const cfgWith = (skills: string[], mcps: string[]) => ({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: { models: { model_services: ['cap_cat.cap_gateway.coding_default'] } },
        },
      ],
      skills: { names: skills },
      mcp_servers: { names: mcps },
    });

    function healthySp(_method: string, pathStr: string, q?: Record<string, string>): unknown {
      if (pathStr === '/api/2.1/unity-catalog/model-services') {
        return {
          model_services: ['coding_default', 'coding_fast', 'coding_codex'].map((s) => ({
            name: `cap_cat.cap_gateway.${s}`,
          })),
        };
      }
      if (pathStr.startsWith('/api/2.1/unity-catalog/model-services/'))
        return liveSvc(pathStr.split('/').pop() as string);
      if (pathStr.startsWith('/api/2.1/unity-catalog/effective-permissions')) return { privilege_assignments: [] };
      if (pathStr === '/api/2.1/unity-catalog/models') return {};
      if (pathStr === '/api/2.1/unity-catalog/mcp-services')
        return { mcp_services: [{ full_name: MCP, effective_owner: 'o' }] };
      if (pathStr === '/api/2.1/unity-catalog/skills') {
        if (!q?.parent || q.catalog_name !== undefined || q.schema_name !== undefined) {
          throw new Error(
            "INVALID_PARAMETER_VALUE: parent is required and must be of the form 'schemas/{catalog}.{schema}'"
          );
        }
        if (q.parent === 'schemas/cap_cat.cap_skills_stable') {
          return { skills: [{ name: `skills/${SKILL}`, finalize_time: '2026-11-01T00:00:00Z' }] };
        }
        if (q.parent === 'schemas/cap_cat.cap_skills_beta') {
          return { skills: [{ name: `skills/${BETA_SKILL}`, finalize_time: '2026-11-01T00:00:00Z' }] };
        }
      }
      return {};
    }

    function failOn(err: () => Error, match: (method: string, pathStr: string, q?: Record<string, string>) => boolean) {
      return (m: string, p: string, q?: Record<string, string>) => {
        if (match(m, p, q)) throw err();
        return healthySp(m, p, q);
      };
    }

    function makeProbeHarness(opts: {
      sp: (method: string, pathStr: string, query?: Record<string, string>) => unknown;
      cfg: Record<string, unknown>;
      kitYaml?: string;
      processEnv?: NodeJS.ProcessEnv;
    }) {
      const baseInstall = {
        content: Buffer.from(
          JSON.stringify({
            environment: 'prod',
            release: RELEASE_SHA,
            status: 'finished',
            inputs_digest: CURRENT_DIGEST,
          }),
          'utf8'
        ).toString('base64'),
      };
      const apiCall: ApiCall = vi.fn<ApiCall>((_m, p) => {
        if (p === '/api/2.0/workspace/export') return Promise.resolve(baseInstall);
        if (p === '/api/2.2/jobs/list')
          return Promise.resolve({ jobs: [{ job_id: 99, settings: { name: 'cap-draft-change' } }] });
        if (p === '/api/2.2/jobs/run-now') return Promise.resolve({ run_id: 501 });
        if (p.startsWith('/api/2.1/unity-catalog/models/')) {
          return Promise.resolve({ full_name: p.slice('/api/2.1/unity-catalog/models/'.length) });
        }
        return Promise.reject(new Error('not configured'));
      });
      const spApiCall: ApiCall = vi.fn<ApiCall>((m, p, q) => {
        try {
          return Promise.resolve(opts.sp(m, p, q));
        } catch (e) {
          return Promise.reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
      const runSql: SqlRunner = vi.fn<SqlRunner>((stmt) => {
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (stmt.includes('coding-agent-config.json')) return Promise.resolve([[JSON.stringify(opts.cfg)]]);
        if (stmt.includes('/kit.yaml')) return Promise.resolve([[opts.kitYaml ?? sampleKitYaml()]]);
        if (stmt.includes('/kill-switch.json'))
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        return Promise.resolve([]);
      });

      type Route = (req: Request, res: Response) => unknown;
      const routes = new Map<string, Route>();
      const appStub: Partial<Application> = {
        get: ((p: string, h: Route) => {
          routes.set(`GET ${p}`, h);
        }) as Application['get'],
        post: ((p: string, h: Route) => {
          routes.set(`POST ${p}`, h);
        }) as Application['post'],
      };
      const app = appStub as Application;
      registerPartsRoutes(app, async (_r, fn) => fn(), ENV, {
        apiCall,
        spApiCall,
        runSql,
        processEnv: opts.processEnv ?? {},
      });
      registerDraftRoutes(app, async (_r, fn) => fn(), ENV, {
        draftConfirmStore: new DraftConfirmStore(),
        apiCall,
        spApiCall,
        runSql,
      });

      async function invoke<T>(
        method: 'GET' | 'POST',
        p: string,
        reqOpts: { body?: unknown; headers?: Record<string, string>; query?: Record<string, string> } = {}
      ) {
        const h = routes.get(`${method} ${p}`);
        if (!h) throw new Error(`no route ${method} ${p}`);
        const headers = Object.fromEntries(Object.entries(reqOpts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
        const contentType = headers['content-type'];
        let status = 200;
        let json: unknown = {};
        const reqStub: Partial<Request> = {
          query: reqOpts.query ?? {},
          params: {},
          body: reqOpts.body,
          header: ((n: string) => headers[n.toLowerCase()]) as Request['header'],
          is: ((t: string) =>
            contentType ? contentType.toLowerCase().includes(t.toLowerCase()) : null) as Request['is'],
        };
        const resStub: Partial<Response> = {
          status(c: number) {
            status = c;
            return this as Response;
          },
          json(j: unknown) {
            json = j;
            return this as Response;
          },
        };
        await h(reqStub as Request, resStub as Response);
        return { status, body: json as T };
      }
      return { invoke };
    }

    function rowsOf(res: { body: PartsOverviewResponse }) {
      return {
        models: Object.fromEntries(res.body.models.rows.map((r) => [r.shortName, r.healthStatus])),
        mcp: Object.fromEntries(res.body.mcp.rows.map((r) => [r.fqn, r.status])),
        skills: Object.fromEntries(res.body.skills.rows.map((r) => [r.fqn, r.driftStatus])),
      };
    }

    it('Blocking #1: model_service rollback preview drops overlay routing diff and matches Python _run_rollback_part', async () => {
      const overlayCur = [
        'resources:',
        '  model_services:',
        '    coding_cand:',
        '      config:',
        '        routing:',
        '          destinations:',
        '            - name: "cur"',
        '              pay_per_token_config:',
        '                model: "models/system.ai.databricks-claude-sonnet-5-5"',
        '',
      ].join('\n');
      const overlayTgt = [
        'resources:',
        '  model_services:',
        '    coding_cand:',
        '      config:',
        '        routing:',
        '          destinations:',
        '            - name: "new"',
        '              pay_per_token_config:',
        '                model: "models/system.ai.databricks-brand-new-model"',
        '',
      ].join('\n');

      const curKit = `${sampleKitYaml({ extraServices: ['coding_cand'] })}model_labels:\n  coding_cand: "Current Candidate"\n`;
      const tgtKit = `${sampleKitYaml({ extraServices: ['coding_cand'] })}model_labels:\n  coding_cand: "Earlier Candidate"\n`;
      const curCfg = {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: { models: { model_services: ['cap_cat.cap_gateway.coding_default'] } },
          },
        ],
      };
      const tgtCfg = {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_cand'] },
            },
          },
        ],
      };
      const runSql: SqlRunner = vi.fn<SqlRunner>((stmt) => {
        const isTgt = stmt.includes(EARLIER_DIGEST);
        if (stmt.includes('SELECT 1 FROM')) return Promise.resolve([['1']]);
        if (stmt.includes('model_services_prod.yml')) return Promise.resolve([[isTgt ? overlayTgt : overlayCur]]);
        if (stmt.includes('coding-agent-config.json'))
          return Promise.resolve([[JSON.stringify(isTgt ? tgtCfg : curCfg)]]);
        if (stmt.includes('/kit.yaml')) return Promise.resolve([[isTgt ? tgtKit : curKit]]);
        if (stmt.includes('/kill-switch.json'))
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        return Promise.resolve([]);
      });
      const apiCall: ApiCall = vi.fn<ApiCall>((_m, p) => {
        if (p === '/api/2.0/workspace/export') {
          return Promise.resolve({
            content: Buffer.from(
              JSON.stringify({
                environment: 'prod',
                release: RELEASE_SHA,
                status: 'finished',
                inputs_digest: CURRENT_DIGEST,
              }),
              'utf8'
            ).toString('base64'),
          });
        }
        return Promise.reject(new Error('nope'));
      });

      const prep = await prepareRollbackPartDraft({
        catalog: ENV.catalog,
        target: ENV.target,
        kitFolder: ENV.kitFolder,
        apiCall,
        runSql,
        changeId: 'chg-overlay-no-diff',
        payload: { target_digest: EARLIER_DIGEST, part_kind: 'model_service', part_name: 'coding_cand' },
      });

      expect(prep.diffLines.some((d) => d.file.includes('model_services_'))).toBe(false);
      expect(prep.diffLines.map((d) => `${d.file}:${d.path}`)).toEqual([
        'kit.yaml:model_labels.coding_cand',
        'coding-agent-config.json:enabled_agents[CODING_AGENT_CLAUDE_CODE].config.models.model_services',
      ]);
      expect(prep.warnings).toContain(MODEL_SERVICE_ROLLBACK_ROUTING_NOTE);
    });

    it('v4 Blocking #1 + A2: shared rollback-model-service-parity.json fixture matches Python _run_rollback_part 100%', async () => {
      interface ParitySnapshotState {
        extra_model_services: string[];
        model_labels: Record<string, string>;
        killed_model_services: string[];
        agent_model_services: string[];
        overlay_model?: string;
      }
      interface ParityCase {
        id: string;
        part_name: string;
        current: ParitySnapshotState;
        target: ParitySnapshotState;
        expected:
          | {
              ok: true;
              touched_files: string[];
              touches_access: boolean;
              kill_switch_diff: { oldValue: string[]; newValue: string[]; accessImpact: boolean } | null;
              extra_model_services_diff: { oldValue: string[]; newValue: string[]; accessImpact: boolean } | null;
            }
          | {
              ok: false;
              error_contains: string;
            };
      }
      interface ParityFixture {
        catalog: string;
        env: string;
        cases: ParityCase[];
      }

      const fixtureRaw = fs.readFileSync(
        path.join(REPO_ROOT, 'tests/harbor/fixtures/rollback-model-service-parity.json'),
        'utf8'
      );
      const fixture = JSON.parse(fixtureRaw) as ParityFixture;

      const buildKitYaml = (state: ParitySnapshotState): string => {
        const labelLines = Object.entries(state.model_labels).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`);
        return [
          `catalog: ${JSON.stringify(fixture.catalog)}`,
          'workspace_host: "https://test.cloud.databricks.com"',
          'workspace_id: "1234567890"',
          'account_id: "00000000-0000-0000-0000-000000000001"',
          'warehouse_id: "wh11111111111111"',
          'kit_folder: "/Workspace/Users/ci-sp"',
          'model_labels:',
          ...labelLines,
          'ci_client_id: "00000000-0000-0000-0000-000000000010"',
          'probe_client_id: "00000000-0000-0000-0000-000000000011"',
          'eval_client_id: "00000000-0000-0000-0000-000000000012"',
          'trial_client_id: "00000000-0000-0000-0000-000000000013"',
          'bundles:',
          '  evals:',
          `    eval_suite: "envs/${fixture.env}/suites/own-work.yaml"`,
          'terraform:',
          '  eval_job_deployers: ["users/admin@example.com"]',
          '  obs_readers: ["admin@example.com"]',
          '  eval_readers: ["admin@example.com"]',
          '  model_service_users: ["admin@example.com"]',
          `  extra_model_services: ${JSON.stringify(state.extra_model_services)}`,
          `  trace_table: "${fixture.catalog}.default.unity_gateway_otel_spans"`,
          '  trace_view_days: 30',
          '',
        ].join('\n');
      };

      const buildCfgJson = (state: ParitySnapshotState): string =>
        JSON.stringify({
          default_agent: 'CODING_AGENT_CLAUDE_CODE',
          enabled_agents: [
            {
              agent: 'CODING_AGENT_CLAUDE_CODE',
              config: {
                models: { model_services: state.agent_model_services },
                default_models: { default_model: `${fixture.catalog}.cap_gateway.coding_default` },
              },
            },
          ],
        });

      const apiCall: ApiCall = vi.fn(() =>
        Promise.resolve(
          b64Json({
            environment: fixture.env,
            release: RELEASE_SHA,
            status: 'finished',
            inputs_digest: CURRENT_DIGEST,
          })
        )
      );

      for (const tc of fixture.cases) {
        const runSql: SqlRunner = vi.fn((stmt: string, params?: Record<string, string>) => {
          if (stmt.includes('SELECT current_user()')) return Promise.resolve([['admin@example.com']]);
          if (params?.tbl?.includes('change_approvals_v1') && params?.digest) {
            return Promise.resolve(params.digest === EARLIER_DIGEST ? [['1']] : []);
          }
          const pickState = stmt.includes(CURRENT_DIGEST)
            ? tc.current
            : stmt.includes(EARLIER_DIGEST)
              ? tc.target
              : null;
          if (pickState) {
            if (stmt.includes('/kit.yaml')) return Promise.resolve([[buildKitYaml(pickState)]]);
            if (stmt.includes('/kill-switch.json')) {
              return Promise.resolve([[JSON.stringify({ killed_model_services: pickState.killed_model_services })]]);
            }
            if (stmt.includes('/coding-agent-config.json')) {
              return Promise.resolve([[buildCfgJson(pickState)]]);
            }
            if (stmt.includes(`/model_services_${fixture.env}.yml`) && pickState.overlay_model) {
              return Promise.resolve([
                [
                  `targets:\n  kit:\n    resources:\n      model_services:\n        coding_default:\n          config:\n            routing:\n              destinations:\n                - name: model\n                  pay_per_token_config:\n                    model: ${pickState.overlay_model}\n`,
                ],
              ]);
            }
          }
          return Promise.resolve([]);
        });

        const call = prepareRollbackPartDraft({
          catalog: fixture.catalog,
          target: fixture.env,
          kitFolder: ENV.kitFolder,
          apiCall,
          runSql,
          changeId: `chg-parity-${tc.id}`.replace(/_/g, '-'),
          payload: { target_digest: EARLIER_DIGEST, part_kind: 'model_service', part_name: tc.part_name },
        });

        if (!tc.expected.ok) {
          await expect(call, `parity case ${tc.id} should refuse`).rejects.toThrow(tc.expected.error_contains);
        } else {
          const prep = await call;
          const touched = Array.from(new Set(prep.diffLines.map((d) => d.file))).sort();
          expect(touched, `parity case ${tc.id} touched_files`).toEqual(tc.expected.touched_files);
          expect(prep.touchesAccess, `parity case ${tc.id} touchesAccess`).toBe(tc.expected.touches_access);
          expect(
            prep.diffLines.some((d) => d.file.includes('model_services_')),
            `parity case ${tc.id} zero overlay diffs`
          ).toBe(false);
          expect(prep.warnings, `parity case ${tc.id} routing warning`).toContain(MODEL_SERVICE_ROLLBACK_ROUTING_NOTE);

          const ksDiff = prep.diffLines.find(
            (d) => d.file === 'kill-switch.json' && d.path === 'killed_model_services'
          );
          if (tc.expected.kill_switch_diff === null) {
            expect(ksDiff, `parity case ${tc.id} kill_switch_diff`).toBeUndefined();
          } else {
            expect(ksDiff, `parity case ${tc.id} kill_switch_diff`).toEqual({
              file: 'kill-switch.json',
              path: 'killed_model_services',
              op: 'set',
              oldValue: tc.expected.kill_switch_diff.oldValue,
              newValue: tc.expected.kill_switch_diff.newValue,
              accessImpact: tc.expected.kill_switch_diff.accessImpact,
            });
          }

          const extraDiff = prep.diffLines.find(
            (d) => d.file === 'kit.yaml' && d.path === 'terraform.extra_model_services'
          );
          if (tc.expected.extra_model_services_diff === null) {
            expect(extraDiff, `parity case ${tc.id} extra_model_services_diff`).toBeUndefined();
          } else {
            expect(extraDiff, `parity case ${tc.id} extra_model_services_diff`).toEqual({
              file: 'kit.yaml',
              path: 'terraform.extra_model_services',
              op: 'set',
              oldValue: tc.expected.extra_model_services_diff.oldValue,
              newValue: tc.expected.extra_model_services_diff.newValue,
              accessImpact: tc.expected.extra_model_services_diff.accessImpact,
            });
          }
        }
      }
    });

    it('M14: TS agent-model NEW unapproved system.ai model refusal on rollback contains "introduces unapproved"', () => {
      expect(() =>
        validateRollbackAgentList({
          agentsRaw: [
            {
              agent: 'CODING_AGENT_CLAUDE_CODE',
              config: {
                models: {
                  model_services: ['cap_cat.cap_gateway.coding_default', 'system.ai.databricks-unapproved-model'],
                },
              },
            },
          ],
          whereLabel: 'merged coding-agent-config.json',
          currentCatalog: 'cap_cat',
          currentGrantedServices: new Set(['coding_default']),
          currentKilledServicesSet: new Set(),
          allowedSystemAiRefs: new Set(),
        })
      ).toThrow(/introduces unapproved/);
    });

    describe('failed reads must render unknown', () => {
      const cfgAll = cfgWith([SKILL, BETA_SKILL], [MCP]);

      it('healthy reads render live / live / in_sync', async () => {
        const h = makeProbeHarness({ sp: healthySp, cfg: cfgAll });
        const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
        expect(r.models.coding_default).toBe('live');
        expect(r.mcp[MCP]).toBe('live');
        expect(r.skills[SKILL]).toBe('in_sync');
        expect(r.skills[BETA_SKILL]).toBe('in_sync');
      });

      for (const [label, err] of [
        ['models list 403', DENIED],
        ['models list 404', MISSING],
        ['models list 500', GENERIC],
      ] as Array<[string, () => Error]>) {
        it(`${label}: every base model row is unknown`, async () => {
          const h = makeProbeHarness({
            sp: failOn(err, (_m, p) => p === '/api/2.1/unity-catalog/model-services'),
            cfg: cfgAll,
          });
          const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
          for (const s of ['coding_default', 'coding_fast', 'coding_codex', 'cap_assistant']) {
            expect(r.models[s], s).toBe('unknown');
          }
        });
      }

      for (const [label, err, target] of [
        ['per-service GET 500', GENERIC, '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_fast'],
        ['per-service GET 403', DENIED, '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_fast'],
        ['per-service GET 404', MISSING, '/api/2.1/unity-catalog/model-services/cap_cat.cap_gateway.coding_fast'],
        [
          'effective-permissions 403',
          DENIED,
          '/api/2.1/unity-catalog/effective-permissions/model_service/cap_cat.cap_gateway.coding_fast',
        ],
      ] as Array<[string, () => Error, string]>) {
        it(`${label} on coding_fast: that row is unknown`, async () => {
          const h = makeProbeHarness({
            sp: failOn(err, (_m, p) => p === target),
            cfg: cfgAll,
          });
          const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
          expect(r.models.coding_fast).toBe('unknown');
          expect(r.models.coding_default).toBe('live');
        });
      }

      for (const [label, err] of [
        ['mcp list 403', DENIED],
        ['mcp list 404', MISSING],
        ['mcp list 500', GENERIC],
      ] as Array<[string, () => Error]>) {
        it(`${label}: configured MCP is unknown`, async () => {
          const h = makeProbeHarness({
            sp: failOn(err, (_m, p) => p === '/api/2.1/unity-catalog/mcp-services'),
            cfg: cfgAll,
          });
          const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
          expect(r.mcp[MCP]).toBe('unknown');
        });
      }

      it('system.ai MCP listing 403 when a system.ai MCP is configured: that FQN is unknown', async () => {
        const sysMcp = 'system.ai.genie_one_mcp';
        const h = makeProbeHarness({
          sp: failOn(DENIED, (_m, p, q) => p === '/api/2.1/unity-catalog/mcp-services' && q?.catalog_name === 'system'),
          cfg: cfgWith([], [MCP, sysMcp]),
        });
        const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
        expect(r.mcp[sysMcp]).toBe('unknown');
        expect(r.mcp[MCP]).toBe('live');
      });

      it('skills listing sends parent=schemas/<catalog>.<schema> (never catalog_name/schema_name) and parses skills/<fqn> names', async () => {
        const seenQueries: Array<Record<string, string> | undefined> = [];
        const h = makeProbeHarness({
          sp: (m, p, q) => {
            if (p === '/api/2.1/unity-catalog/skills') {
              seenQueries.push(q);
            }
            return healthySp(m, p, q);
          },
          cfg: cfgAll,
        });
        const res = await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
        expect(res.status).toBe(200);
        expect(res.body.skills.upgradeNote).toBeNull();
        expect(seenQueries).toEqual([
          { parent: 'schemas/cap_cat.cap_skills_stable', page_size: '200' },
          { parent: 'schemas/cap_cat.cap_skills_beta', page_size: '200' },
        ]);
        const r = rowsOf(res);
        expect(r.skills[SKILL]).toBe('in_sync');
        expect(r.skills[BETA_SKILL]).toBe('in_sync');
      });

      it('skills stable schema 403 only: stable skill unknown, beta skill stays in_sync', async () => {
        const h = makeProbeHarness({
          sp: failOn(
            DENIED,
            (_m, p, q) => p === '/api/2.1/unity-catalog/skills' && q?.parent === 'schemas/cap_cat.cap_skills_stable'
          ),
          cfg: cfgAll,
        });
        const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
        expect(r.skills[SKILL]).toBe('unknown');
        expect(r.skills[BETA_SKILL]).toBe('in_sync');
      });

      it('skills beta schema 404 only: beta skill unknown, stable stays in_sync', async () => {
        const h = makeProbeHarness({
          sp: failOn(
            MISSING,
            (_m, p, q) => p === '/api/2.1/unity-catalog/skills' && q?.parent === 'schemas/cap_cat.cap_skills_beta'
          ),
          cfg: cfgAll,
        });
        const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
        expect(r.skills[BETA_SKILL]).toBe('unknown');
        expect(r.skills[SKILL]).toBe('in_sync');
      });

      it('skills generic 500 on both schemas: all configured skills unknown', async () => {
        const h = makeProbeHarness({
          sp: failOn(GENERIC, (_m, p) => p === '/api/2.1/unity-catalog/skills'),
          cfg: cfgAll,
        });
        const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
        expect(r.skills[SKILL]).toBe('unknown');
        expect(r.skills[BETA_SKILL]).toBe('unknown');
      });

      it('skills stable page 2 throws after page 1 succeeded: stable skill is unknown', async () => {
        let calls = 0;
        const h = makeProbeHarness({
          sp: (m, p, q) => {
            if (p === '/api/2.1/unity-catalog/skills' && q?.parent === 'schemas/cap_cat.cap_skills_stable') {
              calls += 1;
              if (calls === 1) {
                return {
                  skills: [{ name: `skills/${SKILL}`, finalize_time: '2026-11-01T00:00:00Z' }],
                  next_page_token: 'p2',
                };
              }
              throw GENERIC();
            }
            return healthySp(m, p, q);
          },
          cfg: cfgAll,
        });
        const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
        expect(r.skills[SKILL]).toBe('unknown');
      });

      it('model-services 403 on list: repo-only services never show config_only or live', async () => {
        const h = makeProbeHarness({
          sp: failOn(DENIED, (_m, p) => p === '/api/2.1/unity-catalog/model-services'),
          cfg: cfgWith([], []),
        });
        const r = rowsOf(await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts'));
        const vals = Object.values(r.models);
        expect(vals.includes('config_only')).toBe(false);
        expect(vals.includes('live')).toBe(false);
      });
    });

    describe('Rule 204 fallback ack enforced at the server routes', () => {
      const hdr = {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      };
      const confirmHdr = { ...hdr, 'x-cc-action': 'draft-quick-confirm' };
      const body = {
        kind: 'add_model_service',
        changeId: 'chg-probe-ack',
        serviceName: 'coding_candidate_fb',
        primaryModel: 'system.ai.databricks-claude-sonnet-5-5',
        fallbackModel: 'system.ai.databricks-claude-sonnet-5',
      };

      it('preview with fallback and NO ack is refused (400)', async () => {
        const h = makeProbeHarness({ sp: healthySp, cfg: cfgWith([], []) });
        const r = await h.invoke<{ error?: string; proposalToken?: string }>('POST', '/api/cc/draft/quick-preview', {
          headers: hdr,
          body,
        });
        expect(r.status).toBe(400);
        expect(r.body.proposalToken).toBeUndefined();
      });

      for (const bad of ['true', 1, false]) {
        it(`preview with fallback and non-boolean-true ack ${JSON.stringify(bad)} is refused (400)`, async () => {
          const h = makeProbeHarness({ sp: healthySp, cfg: cfgWith([], []) });
          const r = await h.invoke<{ error?: string }>('POST', '/api/cc/draft/quick-preview', {
            headers: hdr,
            body: { ...body, acknowledgedFallbackCompatibility: bad },
          });
          expect(r.status).toBe(400);
        });
      }

      it('preview WITHOUT fallback needs no ack (200)', async () => {
        const h = makeProbeHarness({ sp: healthySp, cfg: cfgWith([], []) });
        const { fallbackModel: _omit, ...noFb } = body;
        void _omit;
        const r = await h.invoke<{ error?: string }>('POST', '/api/cc/draft/quick-preview', {
          headers: hdr,
          body: noFb,
        });
        expect(r.status).toBe(200);
      });

      it('confirm of a fallback proposal without strict-true ack is refused and token is preserved', async () => {
        const h = makeProbeHarness({ sp: healthySp, cfg: cfgWith([], []) });
        const prev = await h.invoke<{ proposalToken?: string }>('POST', '/api/cc/draft/quick-preview', {
          headers: hdr,
          body: { ...body, acknowledgedFallbackCompatibility: true },
        });
        expect(prev.status).toBe(200);
        const token = prev.body.proposalToken as string;
        for (const bad of [undefined, false, 'true', 1]) {
          const c = await h.invoke<{ error?: string }>('POST', '/api/cc/draft/quick-confirm', {
            headers: confirmHdr,
            body: { proposalToken: token, ...(bad === undefined ? {} : { acknowledgedFallbackCompatibility: bad }) },
          });
          expect(c.status).toBe(400);
        }
        const ok = await h.invoke<{ error?: string }>('POST', '/api/cc/draft/quick-confirm', {
          headers: confirmHdr,
          body: { proposalToken: token, acknowledgedFallbackCompatibility: true },
        });
        expect(ok.status).not.toBe(400);
      });
    });

    it.each([
      { table: 'cap_cat.default.otel_spans', configured: true, unavailable: false },
      { table: 'unavailable', configured: false, unavailable: true },
      { table: '', configured: false, unavailable: false },
      { table: null, configured: false, unavailable: false },
    ])(
      'reports applied trace_table=$table independently of harness tracing',
      async ({ table, configured, unavailable }) => {
        const kitYaml = sampleKitYaml().replace(
          '  trace_table: "cap_cat.default.otel_spans"',
          table === null ? '' : `  trace_table: "${table}"`
        );
        const h = makeProbeHarness({ sp: healthySp, cfg: cfgWith([], []), kitYaml });
        const res = await h.invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
        expect(res.status).toBe(200);
        const tracing = res.body.harnesses.tracing;
        expect(tracing.traceTableConfigured).toBe(configured);
        expect('traceTableUnavailable' in tracing && tracing.traceTableUnavailable === true).toBe(unavailable);
      }
    );

    describe('CAP_ALLOW_EVAL_LAUNCH single source of truth', () => {
      it('isEvalLaunchAllowed is true only when CAP_ALLOW_EVAL_LAUNCH === "true"', () => {
        expect(isEvalLaunchAllowed({})).toBe(false);
        expect(isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: 'false' })).toBe(false);
        expect(isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: '1' })).toBe(false);
        expect(isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: 'true' })).toBe(true);
      });

      it('harnesses.allowEvalLaunch follows CAP_ALLOW_EVAL_LAUNCH and ignores kit.yaml when they disagree', async () => {
        const hFalse = makeProbeHarness({
          sp: healthySp,
          cfg: cfgWith([], []),
          kitYaml: sampleKitYaml({ allowEvalLaunch: 'true' }),
          processEnv: { CAP_ALLOW_EVAL_LAUNCH: 'false' },
        });
        const rFalse = await hFalse.invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
        expect(rFalse.body.harnesses.allowEvalLaunch).toBe(false);

        const hTrue = makeProbeHarness({
          sp: healthySp,
          cfg: cfgWith([], []),
          kitYaml: sampleKitYaml({ allowEvalLaunch: 'false' }),
          processEnv: { CAP_ALLOW_EVAL_LAUNCH: 'true' },
        });
        const rTrue = await hTrue.invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
        expect(rTrue.body.harnesses.allowEvalLaunch).toBe(true);
      });
    });

    describe('SYSTEM_AI_MODEL_FQN_RE alignment with DIRECT_SYSTEM_AI_MODEL_RE', () => {
      it('shares the exact regex and refuses system.ai..bad, leading punctuation, and >128-char names', () => {
        expect(SYSTEM_AI_MODEL_FQN_RE).toBe(DIRECT_SYSTEM_AI_MODEL_RE);
        expect(SYSTEM_AI_MODEL_FQN_RE.test('system.ai.databricks-claude-sonnet-5-5')).toBe(true);
        expect(SYSTEM_AI_MODEL_FQN_RE.test('system.ai..bad')).toBe(false);
        expect(SYSTEM_AI_MODEL_FQN_RE.test('system.ai.-bad')).toBe(false);
        expect(SYSTEM_AI_MODEL_FQN_RE.test('system.ai._bad')).toBe(false);
        expect(SYSTEM_AI_MODEL_FQN_RE.test(`system.ai.${'a'.repeat(128)}`)).toBe(true);
        expect(SYSTEM_AI_MODEL_FQN_RE.test(`system.ai.${'a'.repeat(129)}`)).toBe(false);
      });
    });

    describe('E5: applied skills discovery pins upload-card layout (skills/<name>/v<N>/<name>/SKILL.md)', () => {
      function globToPathRegex(glob: string): RegExp {
        const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+');
        return new RegExp(`^${escaped}$`);
      }

      it('pins applyDraftSkillVersionAndDiff targetPath to GET /api/cc/parts read_files glob and returns staged repo_only skill with inRepoOverlay=true', async () => {
        const skillMd =
          '---\nname: team-bundle-guide\ndescription: "Bundle conventions for staging and evals."\n---\n\n# Guide\n';
        const sha = sha256Hex(skillMd);
        const evaluated = applyDraftSkillVersionAndDiff(
          {
            kitDoc: { catalog: 'cap_cat' },
            codingAgentConfigDoc: {
              default_agent: 'CODING_AGENT_CLAUDE_CODE',
              enabled_agents: [],
            },
            installedPaths: [],
            releasePaths: [],
          },
          {
            mode: 'stage_version',
            staging_user_hash: '0123456789abcdef',
            staging_id: 'stg-0123456789abcdef01234567',
            skill_name: 'team-bundle-guide',
            version: 1,
            files_manifest: { 'SKILL.md': sha },
            register_in_config: false,
            skills_schema: 'cap_skills_stable',
          },
          [{ relPath: 'SKILL.md', bytes: Buffer.byteLength(skillMd, 'utf8'), sha256: sha, content: skillMd }]
        );
        expect(evaluated.targetPath).toBe('skills/team-bundle-guide/v1/team-bundle-guide/SKILL.md');

        const appliedVolumePath = `/Volumes/cap_cat/cap_ops/inputs/prod/${CURRENT_DIGEST}/${evaluated.targetPath}`;
        const seenSkillGlobs: string[] = [];

        const baseInstall = {
          content: Buffer.from(
            JSON.stringify({
              environment: 'prod',
              release: RELEASE_SHA,
              status: 'finished',
              inputs_digest: CURRENT_DIGEST,
            }),
            'utf8'
          ).toString('base64'),
        };
        const apiCall: ApiCall = vi.fn<ApiCall>((_m, p) => {
          if (p === '/api/2.0/workspace/export') return Promise.resolve(baseInstall);
          return Promise.reject(new Error('not configured'));
        });
        const spApiCall: ApiCall = vi.fn<ApiCall>((_m, p) => {
          if (p === '/api/2.1/unity-catalog/skills') return Promise.resolve({ skills: [] });
          if (p === '/api/2.1/unity-catalog/model-services') return Promise.resolve({ model_services: [] });
          if (p === '/api/2.1/unity-catalog/mcp-services') return Promise.resolve({ mcp_services: [] });
          return Promise.resolve({});
        });
        const runSql: SqlRunner = vi.fn<SqlRunner>((stmt) => {
          if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
          if (stmt.includes('coding-agent-config.json')) {
            return Promise.resolve([[JSON.stringify(cfgWith([], []))]]);
          }
          if (stmt.includes('/kit.yaml')) return Promise.resolve([[sampleKitYaml()]]);
          if (stmt.includes('/kill-switch.json')) {
            return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
          }
          const globMatch = /read_files\('([^']*\/skills\/[^']*)'/.exec(stmt);
          if (globMatch) {
            const glob = globMatch[1];
            seenSkillGlobs.push(glob);
            if (globToPathRegex(glob).test(appliedVolumePath)) {
              return Promise.resolve([[`dbfs:${appliedVolumePath}`, skillMd]]);
            }
            return Promise.reject(new Error('PATH_NOT_FOUND'));
          }
          return Promise.resolve([]);
        });

        const router = makeTestRouter({ apiCall, spApiCall, runSql });
        const res = await router.invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
        expect(res.status).toBe(200);
        expect(seenSkillGlobs).toEqual([
          `/Volumes/cap_cat/cap_ops/inputs/prod/${CURRENT_DIGEST}/${APPLIED_SKILLS_GLOB_SUFFIX}`,
        ]);
        expect(res.body.skills.rows).toHaveLength(1);
        const row = res.body.skills.rows[0];
        expect(row.skillName).toBe('team-bundle-guide');
        expect(row.version).toBe('v1');
        expect(row.fqn).toBe('cap_cat.cap_skills_stable.team-bundle-guide-v1');
        expect(row.channel).toBe('repo_only');
        expect(row.inRepoOverlay).toBe(true);
        expect(row.inConfig).toBe(false);
        expect(row.livePresent).toBe(false);
        expect(row.driftStatus).toBe('unpublished_in_uc');
        expect(row.description).toBe('Bundle conventions for staging and evals.');
      });

      it('parseAppliedSkillPath accepts canonical depth-3 paths and rejects depth-2, mismatched inner folder, v0, and non-skills paths', () => {
        expect(
          parseAppliedSkillPath('/Volumes/c/cap_ops/inputs/prod/abc/skills/my-skill/v1/my-skill/SKILL.md')
        ).toEqual({ skillName: 'my-skill', version: 'v1' });
        expect(
          parseAppliedSkillPath('dbfs:/Volumes/c/cap_ops/inputs/prod/abc/skills/sql_audit/v12/sql_audit/SKILL.md')
        ).toEqual({ skillName: 'sql_audit', version: 'v12' });
        // Depth-2 layout (not written by the kit and not a Harbor skill root) is rejected
        expect(parseAppliedSkillPath('/Volumes/c/cap_ops/inputs/prod/abc/skills/my-skill/v1/SKILL.md')).toBeNull();
        // Inner directory must match outer skill name
        expect(
          parseAppliedSkillPath('/Volumes/c/cap_ops/inputs/prod/abc/skills/my-skill/v1/other-name/SKILL.md')
        ).toBeNull();
        // v0 is invalid
        expect(
          parseAppliedSkillPath('/Volumes/c/cap_ops/inputs/prod/abc/skills/my-skill/v0/my-skill/SKILL.md')
        ).toBeNull();
        // Wrong parent directory
        expect(
          parseAppliedSkillPath('/Volumes/c/cap_ops/inputs/prod/abc/other/my-skill/v1/my-skill/SKILL.md')
        ).toBeNull();
        // Wrong filename (must be SKILL.md)
        expect(
          parseAppliedSkillPath('/Volumes/c/cap_ops/inputs/prod/abc/skills/my-skill/v1/my-skill/README.md')
        ).toBeNull();
      });
    });
  });
});
