import type { Application } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { DraftRefused, prepareAddModelServiceDraft } from './draft';
import type { ApiCall, AsUser, SqlRunner } from './install-record';
import { registerPartsRoutes } from './parts';
import {
  listSystemAiFoundationModelsObo,
  resolveSystemAiModelDestination,
  verifySystemAiDestinationModelExistsObo,
} from './system-ai-models';
import type { PartsOverviewResponse, ResolveModelDestinationResponse } from '../shared/parts-types';

type RouteHandler = (req: unknown, res: unknown) => Promise<void> | void;

function makePartsRouter(deps: { apiCall: ApiCall; spApiCall: ApiCall; runSql: SqlRunner }) {
  const routes = new Map<string, RouteHandler>();
  const registerGet = (path: string, handler: RouteHandler) => {
    routes.set(`GET ${path}`, handler);
  };
  const appStub: Pick<Application, 'get'> = {
    get: registerGet as Application['get'],
  };
  const asUser: AsUser = async (_req, fn) => fn();
  registerPartsRoutes(
    appStub as Application,
    asUser,
    {
      catalog: 'cap_cat',
      kitFolder: '/Workspace/cap-kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://workspace.example.invalid',
      warehouse: 'wh-1',
    },
    deps
  );

  async function invoke<T = Record<string, unknown>>(
    method: 'GET',
    path: string,
    opts?: { query?: Record<string, string> }
  ): Promise<{ status: number; body: T }> {
    const handler = routes.get(`${method} ${path}`);
    if (!handler) throw new Error(`No route registered for ${method} ${path}`);
    let statusCode = 200;
    let payload: unknown = null;
    const res = {
      status: (code: number) => {
        statusCode = code;
        return res;
      },
      json: (body: unknown) => {
        payload = body;
        return res;
      },
    };
    await handler({ query: opts?.query ?? {}, headers: {} }, res);
    return { status: statusCode, body: payload as T };
  }

  return { invoke };
}

function b64Json(obj: unknown): { content: string } {
  return { content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') };
}

const RELEASE_SHA = 'a'.repeat(64);
const CURRENT_DIGEST = 'b'.repeat(64);

function makeSampleKitYaml(): string {
  return [
    'catalog: "cap_cat"',
    'workspace_host: "https://workspace.example.invalid"',
    'workspace_id: "1234567890"',
    'account_id: "acc-1"',
    'warehouse_id: "wh-1"',
    'kit_folder: "/Workspace/cap-kit"',
    'ci_client_id: "ci-1"',
    'probe_client_id: "probe-1"',
    'eval_client_id: "eval-1"',
    'trial_client_id: "trial-1"',
    'bundles:',
    '  admin:',
    '    allow_eval_launch: "false"',
    'terraform:',
    '  eval_job_deployers: ["g"]',
    '  obs_readers: ["g"]',
    '  model_service_users: ["g"]',
    '  eval_readers: ["g"]',
    '  trace_table: "cap_cat.cap_obs.traces"',
  ].join('\n');
}

function makeCodingAgentConfigJson(): string {
  return JSON.stringify({
    default_agent: 'CODING_AGENT_CLAUDE_CODE',
    enabled_agents: [
      {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        config: {
          models: {
            model_services: ['cap_cat.cap_gateway.coding_default'],
          },
        },
      },
    ],
  });
}

describe('system.ai v3 model picker listing (OBO), destination resolution, and preview verification', () => {
  it('lists v3 Unity Gateway model services via OBO (Claude first, no databricks- prefix, embeddings filtered, paginated, 0 SP calls for system.ai)', async () => {
    const oboCalls: Array<{ path: string; query?: Record<string, string> }> = [];
    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string, query?: Record<string, string>) => {
      oboCalls.push({ path: reqPath, query });
      if (reqPath === '/api/2.1/unity-catalog/model-services' && query?.parent === 'schemas/system.ai') {
        if (!query.page_token) {
          return Promise.resolve({
            model_services: [
              { name: 'model-services/system.ai.gpt-6-1-sol', supported_api_types: ['OPENAI_RESPONSES'] },
              { name: 'model-services/system.ai.claude-sonnet-5-5', supported_api_types: ['ANTHROPIC_MESSAGES'] },
              { name: 'model-services/system.ai.bge-large-en', supported_api_types: ['OPENAI_EMBEDDINGS'] },
            ],
            next_page_token: 'page-2',
          });
        }
        return Promise.resolve({
          model_services: [
            { name: 'model-services/system.ai.claude-opus-5-5', supported_api_types: ['ANTHROPIC_MESSAGES'] },
            { name: 'model-services/system.ai.claude-haiku-5-5', supported_api_types: ['ANTHROPIC_MESSAGES'] },
          ],
        });
      }
      if (reqPath === '/api/2.0/workspace/export') {
        return Promise.resolve(
          b64Json({ environment: 'prod', release: RELEASE_SHA, status: 'finished', inputs_digest: CURRENT_DIGEST })
        );
      }
      return Promise.resolve({});
    });
    const spApiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.1/unity-catalog/models') {
        throw new Error('SP must never be called to list system.ai models');
      }
      return Promise.resolve({});
    });
    const runSql: SqlRunner = vi.fn((stmt: string) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
      throw new Error('PATH_NOT_FOUND');
    });

    const { invoke } = makePartsRouter({ apiCall, spApiCall, runSql });
    const res = await invoke<PartsOverviewResponse>('GET', '/api/cc/parts');
    expect(res.status).toBe(200);
    expect(res.body.models.foundationModelsSource).toBe('v3_model_services');
    expect(res.body.models.foundationModelsFallbackReason).toBeNull();

    const fqns = res.body.models.foundationModels.map((m) => m.fqn);
    // Claude models sorted first, then non-Claude; embedding bge-large-en excluded; ZERO databricks- prefix!
    expect(fqns).toEqual([
      'system.ai.claude-haiku-5-5',
      'system.ai.claude-opus-5-5',
      'system.ai.claude-sonnet-5-5',
      'system.ai.gpt-6-1-sol',
    ]);
    expect(fqns.some((f) => f.includes('databricks-'))).toBe(false);
    expect(
      oboCalls.filter(
        (c) => c.path === '/api/2.1/unity-catalog/model-services' && c.query?.parent === 'schemas/system.ai'
      )
    ).toHaveLength(2);
    expect(spApiCall).not.toHaveBeenCalledWith('GET', '/api/2.1/unity-catalog/models', expect.anything());
  });

  it('falls back from v3 model-services to OBO registered-models with a visible reason and v3 labels (no databricks- prefix)', async () => {
    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string, query?: Record<string, string>) => {
      if (reqPath === '/api/2.1/unity-catalog/model-services' && query?.parent === 'schemas/system.ai') {
        return Promise.reject(new Error('PERMISSION_DENIED: cannot list model services in system.ai'));
      }
      if (
        reqPath === '/api/2.1/unity-catalog/models' &&
        query?.catalog_name === 'system' &&
        query?.schema_name === 'ai'
      ) {
        return Promise.resolve({
          registered_models: [
            { full_name: 'system.ai.databricks-gpt-6-1-sol' },
            { full_name: 'system.ai.databricks-claude-opus-5-5' },
            { full_name: 'system.ai.databricks-bge-large-en' },
          ],
        });
      }
      return Promise.resolve({});
    });

    const out = await listSystemAiFoundationModelsObo(apiCall);
    expect(out.foundationModelsSource).toBe('registered_models');
    expect(out.foundationModelsFallbackReason).toContain('PERMISSION_DENIED');
    expect(out.foundationModelsFallbackReason).toContain('registered models');
    expect(out.foundationModels).toEqual([
      {
        fqn: 'system.ai.claude-opus-5-5',
        shortName: 'claude-opus-5-5',
        apiTypes: [],
        destinationModel: 'system.ai.databricks-claude-opus-5-5',
        source: 'registered_models',
      },
      {
        fqn: 'system.ai.gpt-6-1-sol',
        shortName: 'gpt-6-1-sol',
        apiTypes: [],
        destinationModel: 'system.ai.databricks-gpt-6-1-sol',
        source: 'registered_models',
      },
    ]);
    expect(out.foundationModels.every((m) => !m.fqn.includes('databricks-'))).toBe(true);
  });

  it('falls back to manual mode with a visible reason naming both failures when both OBO lists fail', async () => {
    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.1/unity-catalog/model-services') {
        return Promise.reject(new Error('403 v3 service list denied'));
      }
      if (reqPath === '/api/2.1/unity-catalog/models') {
        return Promise.reject(new Error('403 registered models denied'));
      }
      return Promise.resolve({});
    });

    const out = await listSystemAiFoundationModelsObo(apiCall);
    expect(out.foundationModels).toEqual([]);
    expect(out.foundationModelsSource).toBe('manual');
    expect(out.foundationModelsFallbackReason).toContain('403 v3 service list denied');
    expect(out.foundationModelsFallbackReason).toContain('403 registered models denied');
  });

  it('resolves a selected v3 service via OBO get-model-service and fails closed when not found or lacking pay-per-token destination', async () => {
    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.1/unity-catalog/model-services/system.ai.claude-opus-5-5') {
        return Promise.resolve({
          name: 'model-services/system.ai.claude-opus-5-5',
          supported_api_types: ['ANTHROPIC_MESSAGES'],
          config: {
            routing: {
              destinations: [{ pay_per_token_config: { model: 'models/system.ai.databricks-claude-opus-5-5' } }],
            },
          },
        });
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/system.ai.missing-model') {
        return Promise.reject(new Error('404 RESOURCE_DOES_NOT_EXIST: model service not found'));
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/system.ai.external-only') {
        return Promise.resolve({
          name: 'model-services/system.ai.external-only',
          config: { routing: { destinations: [{ external_model_config: { provider: 'openai' } }] } },
        });
      }
      return Promise.reject(new Error(`Unexpected path: ${reqPath}`));
    });
    const spApiCall: ApiCall = vi.fn(() => {
      throw new Error('SP must not be called on resolve-model');
    });
    const runSql: SqlRunner = vi.fn((stmt: string) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      return Promise.resolve([]);
    });

    const { invoke } = makePartsRouter({ apiCall, spApiCall, runSql });

    const okRes = await invoke<ResolveModelDestinationResponse>('GET', '/api/cc/parts/resolve-model', {
      query: { service: 'system.ai.claude-opus-5-5' },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      resolved: true,
      service: 'system.ai.claude-opus-5-5',
      destinationModel: 'system.ai.databricks-claude-opus-5-5',
      apiTypes: ['ANTHROPIC_MESSAGES'],
    });

    const notFoundRes = await invoke<{ error: string }>('GET', '/api/cc/parts/resolve-model', {
      query: { service: 'system.ai.missing-model' },
    });
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.body.error).toContain('system.ai.missing-model');

    const noPptRes = await invoke<{ error: string }>('GET', '/api/cc/parts/resolve-model', {
      query: { service: 'system.ai.external-only' },
    });
    expect(noPptRes.status).toBe(422);
    expect(noPptRes.body.error).toContain('no pay-per-token');

    // Direct helper check: never guesses databricks-<name> on failure
    const directMissing = await resolveSystemAiModelDestination(apiCall, 'system.ai.missing-model');
    expect(directMissing.ok).toBe(false);
    expect(spApiCall).not.toHaveBeenCalled();
  });

  it('at preview time, refuses Austin 07:21Z live failure (v3 service name typed as primary/fallback) and offers the verified destination model', async () => {
    const apiCall: ApiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.0/workspace/export') {
        return Promise.resolve(
          b64Json({ environment: 'prod', release: RELEASE_SHA, status: 'finished', inputs_digest: CURRENT_DIGEST })
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/models/system.ai.claude-opus-5-5') {
        return Promise.reject(
          new Error("RESOURCE_DOES_NOT_EXIST: Routine or Model 'system.ai.claude-opus-5-5' does not exist.")
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/models/system.ai.claude-sonnet-5-5') {
        return Promise.reject(
          new Error("RESOURCE_DOES_NOT_EXIST: Routine or Model 'system.ai.claude-sonnet-5-5' does not exist.")
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/models/system.ai.databricks-claude-opus-5-5') {
        return Promise.resolve({ full_name: 'system.ai.databricks-claude-opus-5-5' });
      }
      if (reqPath === '/api/2.1/unity-catalog/models/system.ai.databricks-claude-sonnet-5-5') {
        return Promise.resolve({ full_name: 'system.ai.databricks-claude-sonnet-5-5' });
      }
      if (reqPath === '/api/2.1/unity-catalog/models/system.ai.nonexistent-999') {
        return Promise.reject(
          new Error("RESOURCE_DOES_NOT_EXIST: Routine or Model 'system.ai.nonexistent-999' does not exist.")
        );
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/system.ai.claude-opus-5-5') {
        return Promise.resolve({
          name: 'model-services/system.ai.claude-opus-5-5',
          config: {
            routing: {
              destinations: [{ pay_per_token_config: { model: 'models/system.ai.databricks-claude-opus-5-5' } }],
            },
          },
        });
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/system.ai.claude-sonnet-5-5') {
        return Promise.resolve({
          name: 'model-services/system.ai.claude-sonnet-5-5',
          config: {
            routing: {
              destinations: [{ pay_per_token_config: { model: 'models/system.ai.databricks-claude-sonnet-5-5' } }],
            },
          },
        });
      }
      if (reqPath === '/api/2.1/unity-catalog/model-services/system.ai.nonexistent-999') {
        return Promise.reject(new Error('404 RESOURCE_DOES_NOT_EXIST: model service does not exist'));
      }
      return Promise.resolve({});
    });
    const runSql: SqlRunner = vi.fn((stmt: string) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[makeSampleKitYaml()]]);
      if (stmt.includes('/coding-agent-config.json')) return Promise.resolve([[makeCodingAgentConfigJson()]]);
      return Promise.resolve([]);
    });

    // 1. Primary typed as v3 service name (exact 07:21Z failure: coding_opus + system.ai.claude-opus-5-5)
    let caughtPrimary: unknown;
    try {
      await prepareAddModelServiceDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap-kit',
        apiCall,
        runSql,
        changeId: 'chg-coding-opus',
        payload: {
          service_name: 'coding_opus',
          primary_model: 'system.ai.claude-opus-5-5',
        },
      });
    } catch (e) {
      caughtPrimary = e;
    }
    expect(caughtPrimary).toBeInstanceOf(DraftRefused);
    const primaryErr = caughtPrimary as DraftRefused;
    expect(primaryErr.status).toBe(400);
    expect(primaryErr.message).toBe(
      '`system.ai.claude-opus-5-5` is a Unity Gateway service, not a model; use `system.ai.databricks-claude-opus-5-5`.'
    );
    expect(primaryErr.suggestedModel).toEqual({
      field: 'primary',
      service: 'system.ai.claude-opus-5-5',
      destinationModel: 'system.ai.databricks-claude-opus-5-5',
    });

    // 2. Fallback typed as v3 service name while primary is a valid UC destination model
    let caughtFallback: unknown;
    try {
      await prepareAddModelServiceDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap-kit',
        apiCall,
        runSql,
        changeId: 'chg-coding-opus-fb',
        payload: {
          service_name: 'coding_opus',
          primary_model: 'system.ai.databricks-claude-opus-5-5',
          fallback_model: 'system.ai.claude-sonnet-5-5',
          acknowledged_fallback_compatibility: true,
        },
      });
    } catch (e) {
      caughtFallback = e;
    }
    expect(caughtFallback).toBeInstanceOf(DraftRefused);
    const fbErr = caughtFallback as DraftRefused;
    expect(fbErr.status).toBe(400);
    expect(fbErr.message).toBe(
      '`system.ai.claude-sonnet-5-5` is a Unity Gateway service, not a model; use `system.ai.databricks-claude-sonnet-5-5`.'
    );
    expect(fbErr.suggestedModel).toEqual({
      field: 'fallback',
      service: 'system.ai.claude-sonnet-5-5',
      destinationModel: 'system.ai.databricks-claude-sonnet-5-5',
    });

    // 3. Completely nonexistent model refuses without guessing
    const unknownRes = await verifySystemAiDestinationModelExistsObo(apiCall, 'system.ai.nonexistent-999', 'primary');
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) {
      expect(unknownRes.error).toContain("Destination primary model 'system.ai.nonexistent-999' does not exist");
      expect(unknownRes.suggestedDestinationModel).toBeUndefined();
    }

    // 4. Verified destination models pass preview cleanly
    const prepared = await prepareAddModelServiceDraft({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      apiCall,
      runSql,
      changeId: 'chg-coding-opus-ok',
      payload: {
        service_name: 'coding_opus',
        primary_model: 'system.ai.databricks-claude-opus-5-5',
        fallback_model: 'system.ai.databricks-claude-sonnet-5-5',
        acknowledged_fallback_compatibility: true,
      },
    });
    expect(prepared.payload.primary_model).toBe('system.ai.databricks-claude-opus-5-5');
    expect(prepared.payload.fallback_model).toBe('system.ai.databricks-claude-sonnet-5-5');
    // Default (unticked add_to_claude_models & add_to_codex_models): preview summary and warnings plainly mark eval-only.
    expect(prepared.summary).toContain("eval-only: not in developers' model picker");
    expect(prepared.warnings.some((w) => w.includes("eval-only: not in developers' model picker"))).toBe(true);

    // When explicitly adding to Claude Code model_services, eval-only notice is omitted.
    const offered = await prepareAddModelServiceDraft({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      apiCall,
      runSql,
      changeId: 'chg-coding-opus-offered',
      payload: {
        service_name: 'coding_opus',
        primary_model: 'system.ai.databricks-claude-opus-5-5',
        add_to_claude_models: true,
      },
    });
    expect(offered.summary).not.toContain("eval-only: not in developers' model picker");
    expect(offered.warnings.some((w) => w.includes("eval-only: not in developers' model picker"))).toBe(false);
  });
});
