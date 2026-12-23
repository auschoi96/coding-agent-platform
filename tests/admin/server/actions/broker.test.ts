import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import type { AppActionsEnv, KitEnv } from '@app/server/kit';
import { ALLOWED_APP_ACTIONS, MAX_EVAL_CANDIDATE_ARMS } from '@app/shared/action-types';
import {
  ALLOWED_ARM_SPEC_KEYS,
  CLAUDE_EXTRA_DROPIN_NAME_RE,
  MAX_DATASET_ARMS,
  REQUIRED_MODEL_PROVIDER_PREFIX,
  RESERVED_CLAUDE_DROPIN_NAMES,
  SHIPPED_REGISTRY_DATASET_SUITES,
  SHIPPED_SUITE_COUNTS,
  buildCalibrationArmsPreset,
  buildJobParameters,
  buildParamsSummary,
  buildTrialOnlyModelNotes,
  computeParamsSha256,
  lookupShippedSuiteTaskCount,
  queryDailySpendUsdObo,
  resolveSuiteTaskCount,
  validateClaudeDropinFilename,
  validateCommandArgvJson,
  validateCommandEnvAllowlist,
  validatePrepareRequest,
  validateSubagentsDirPath,
  validateSuitePath,
  yamlDeclaresNonEmptyDatasets,
} from '@app/server/actions/broker';
import { ActionConfirmStore } from '@app/server/actions/confirm';
import { ActionRefused } from '@app/server/actions/refusal';
import { registerActionRoutes } from '@app/server/actions/routes';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');
const JOBS_YML = path.join(REPO_ROOT, 'bundles/evals/resources/jobs.yml');
const BROKER_ARMS_FIXTURE = path.join(REPO_ROOT, 'tests/harbor/fixtures/broker-arms-cases.json');
const BROKER_SUITE_FIXTURE = path.join(REPO_ROOT, 'tests/harbor/fixtures/broker-suite-cases.json');
const REAL_CALIBRATED_YAML = path.join(REPO_ROOT, 'evals/harbor/suites/calibrated.yaml');
const REAL_SMOKE_YAML = path.join(REPO_ROOT, 'evals/harbor/suites/smoke.yaml');

const EVAL_APP_ID = '11111111-2222-3333-4444-555555555555';

const TEST_ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  kitFolder: '/Workspace/kit',
  target: 'dev',
  probeAppId: 'probe-1',
  evalAppId: EVAL_APP_ID,
  workspaceUrl: 'https://example.databricks.com',
  warehouse: 'wh-123',
  workspaceId: '123',
};

const ENABLED_ACTIONS_ENV = (): AppActionsEnv => ({
  allowEvalLaunchRaw: 'true',
  maxLaunchUsdRaw: '15',
  dailyUsdCapRaw: '30',
});

const DEFAULT_PRICES_YAML = [
  'claude-sonnet-5-5:',
  '  input: 4.2965',
  '  cache_read: 0.1190',
  '  output: 10.8822',
  '  kind: list',
  '  source: "Databricks list rate"',
  'gpt-6-1-sol:',
  '  input: 2.7432',
  '  cache_read: 0.1083',
  '  output: 12.1777',
  '  kind: list',
  '  source: "Databricks list rate"',
].join('\n');

function encodeJsonB64(obj: unknown) {
  return {
    content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'),
  };
}

function validLaunchBody(overrides: Record<string, unknown> = {}) {
  return {
    action_name: 'launch_eval_run',
    params: {
      job_key: 'cap_harbor_regression',
      suite: 'suites/calibrated.yaml',
      arms: [],
      attempts: 3,
      n_concurrent: 2,
      reason: 'Verify baseline',
      target_part: 'coding_default',
      ...overrides,
    },
  };
}

interface HarnessOptions {
  putStudioClaim?: (path: string, bytes: Buffer, opts?: { overwrite?: boolean }) => Promise<void>;
  suiteReceipts?: string[][];
  gateway?: ReturnType<typeof gatewayFixture>;
  env?: KitEnv & { warehouse: string; workspaceId?: string };
  actionsEnv?: () => AppActionsEnv;
  oboUser?: string;
  dailySpentUsd?: number | number[];
  dailySpentRawCell?: string | null;
  pricesYaml?: string | null;
  codingAgentConfigJson?: string | null;
  inputsDigest?: string | null;
  installRecordError?: Error;
  modelDestination?: string | null;
  modelDestinations?: Record<string, string>;
  activeRuns?: Array<Record<string, unknown>> | Array<Array<Record<string, unknown>>>;
  activeRunsError?: Error;
  selectError?: Error;
  insertError?: Error;
  postLaunchInsertError?: Error;
  runNowError?: Error;
  jobGetNameOverride?: string | string[];
  jobGetRunAsSpOverride?: string | string[];
  jobsListOverride?: Array<Record<string, unknown>>;
  isAccountGroupMemberRaw?: unknown;
  isAccountGroupMemberError?: Error;
  killSwitchJson?: string | null;
  killSwitchError?: Error;
  confirmStore?: ActionConfirmStore;
  now?: () => number;
  repoRoot?: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
  volumeDirs?: Record<string, Array<{ name: string; path?: string; is_directory?: boolean }>>;
  onRunNow?: () => Promise<void> | void;
}

type RouteHandler = (req: Request, res: Response) => unknown;

function createFakeApp() {
  const routes = new Map<string, RouteHandler>();
  const rawApp: unknown = {
    get: (p: string, handler: RouteHandler) => {
      routes.set(`GET ${p}`, handler);
    },
    post: (p: string, handler: RouteHandler) => {
      routes.set(`POST ${p}`, handler);
    },
  };
  return { app: rawApp as Application, routes };
}

async function invokeRoute(
  routes: Map<string, RouteHandler>,
  method: 'GET' | 'POST',
  p: string,
  body?: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json', 'x-cap-request': '1' }
): Promise<{ status: number; body: Record<string, unknown> }> {
  const handler = routes.get(`${method} ${p}`);
  if (!handler) throw new Error(`Route not registered: ${method} ${p}`);
  const normHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) normHeaders[k.toLowerCase()] = v;

  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const rawReq: unknown = {
    body,
    header: (name: string) => normHeaders[name.toLowerCase()],
    is: (type: string) => {
      const ct = normHeaders['content-type'] ?? '';
      return ct.toLowerCase().includes(type.toLowerCase());
    },
  };
  const rawRes: unknown = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(data: unknown) {
      jsonBody = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
      return this;
    },
  };
  await handler(rawReq as Request, rawRes as Response);
  return { status: statusCode, body: jsonBody };
}

function startHarness(opts: HarnessOptions = {}) {
  const { app, routes } = createFakeApp();

  const calls: {
    oboSql: Array<{ statement: string; params: Record<string, string>; insideAsUser: boolean }>;
    spApi: Array<{
      method: string;
      path: string;
      query?: Record<string, string>;
      payload?: unknown;
      insideAsUser: boolean;
    }>;
  } = { oboSql: [], spApi: [] };

  let insideAsUser = false;
  const asUser: AsUser = async (_req, fn) => {
    insideAsUser = true;
    try {
      return await fn();
    } finally {
      insideAsUser = false;
    }
  };

  let insertCount = 0;
  let spendSelectCount = 0;
  let activeRunsCount = 0;
  let jobGetCount = 0;

  const oboRunSql: SqlRunner = (statement, params = {}) => {
    calls.oboSql.push({ statement, params, insideAsUser });
    if (!insideAsUser) {
      return Promise.reject(new Error('SQL MUST run inside asUser (OBO)'));
    }
    if (/SELECT\s+current_user\(\)/i.test(statement)) {
      return Promise.resolve([[opts.oboUser ?? 'approver@example.com']]);
    }
    if (/SELECT\s+is_account_group_member\(:group\)/i.test(statement)) {
      if (opts.isAccountGroupMemberError) return Promise.reject(opts.isAccountGroupMemberError);
      if ('isAccountGroupMemberRaw' in opts) {
        if (opts.isAccountGroupMemberRaw === '__EMPTY__') return Promise.resolve([]);
        return Promise.resolve([[opts.isAccountGroupMemberRaw as string]]);
      }
      return Promise.resolve([['true']]);
    }
    if (opts.gateway && params.tbl === 'test_cat.cap_obs.change_approvals_v1') {
      const approved = params.env === 'dev' && opts.gateway.approved.has(params.digest);
      return Promise.resolve(approved ? [['1']] : []);
    }
    if (opts.gateway && statement.includes('read_files(')) {
      const path = statement.split("read_files('")[1]?.split("'")[0];
      if (path && opts.gateway.files.has(path)) return Promise.resolve([[opts.gateway.files.get(path)!]]);
    }
    if (/read_files\(/i.test(statement)) {
      if (statement.includes('prices.yaml')) {
        if (opts.pricesYaml === null) {
          return Promise.reject(Object.assign(new Error('PATH_NOT_FOUND'), { errorCode: 'PATH_NOT_FOUND' }));
        }
        return Promise.resolve([[opts.pricesYaml ?? DEFAULT_PRICES_YAML]]);
      }
      if (statement.includes('coding-agent-config.json')) {
        if (opts.codingAgentConfigJson === null || opts.codingAgentConfigJson === undefined) {
          return Promise.reject(Object.assign(new Error('PATH_NOT_FOUND'), { errorCode: 'PATH_NOT_FOUND' }));
        }
        return Promise.resolve([[opts.codingAgentConfigJson]]);
      }
      if (statement.includes('kill-switch.json')) {
        if (opts.killSwitchError) return Promise.reject(opts.killSwitchError);
        if (opts.killSwitchJson === null) {
          return Promise.reject(Object.assign(new Error('PATH_NOT_FOUND'), { errorCode: 'PATH_NOT_FOUND' }));
        }
        return Promise.resolve([[opts.killSwitchJson ?? JSON.stringify({ killed_model_services: [] })]]);
      }
      return Promise.reject(Object.assign(new Error('PATH_NOT_FOUND'), { errorCode: 'PATH_NOT_FOUND' }));
    }
    if (params.marker?.startsWith('studio_suite=')) {
      expect(statement).toContain('clicked_by = current_user()');
      expect(statement).toContain("array_contains(split(params_summary, ' '), :marker)");
      const receipts = opts.suiteReceipts ?? [];
      return Promise.resolve(receipts.map((row) => [...row, String(receipts.length)]));
    }
    if (/FROM\s+IDENTIFIER\(:tbl\)/i.test(statement)) {
      if (opts.selectError) return Promise.reject(opts.selectError);
      if ('dailySpentRawCell' in opts) {
        return Promise.resolve(opts.dailySpentRawCell === null ? [] : [[opts.dailySpentRawCell as string]]);
      }
      const spent = Array.isArray(opts.dailySpentUsd)
        ? (opts.dailySpentUsd[Math.min(spendSelectCount, opts.dailySpentUsd.length - 1)] ?? 0)
        : (opts.dailySpentUsd ?? 0);
      spendSelectCount += 1;
      return Promise.resolve([[String(spent)]]);
    }
    if (/INSERT\s+INTO\s+IDENTIFIER\(:tbl\)/i.test(statement)) {
      if (params.status === 'started') opts.gateway?.afterStarted?.();
      insertCount += 1;
      if (insertCount === 1 && opts.insertError) return Promise.reject(opts.insertError);
      if (insertCount === 2 && opts.postLaunchInsertError) return Promise.reject(opts.postLaunchInsertError);
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  };

  const oboApiCall: ApiCall = (_method, apiPath) => {
    if (!insideAsUser) {
      return Promise.reject(new Error('OBO API call MUST run inside asUser'));
    }
    if (apiPath === '/api/2.0/workspace/export') {
      if (opts.gateway) return Promise.resolve(encodeJsonB64(opts.gateway.record));
      if (opts.installRecordError) return Promise.reject(opts.installRecordError);
      return Promise.resolve(
        encodeJsonB64({
          release: 'a'.repeat(64),
          status: 'applied',
          inputs_digest: opts.inputsDigest === undefined ? 'b'.repeat(64) : opts.inputsDigest,
        })
      );
    }
    if (apiPath === '/api/ai-gateway/v2/coding-agent-configs' && opts.gateway) {
      if (opts.gateway.error) return Promise.reject(opts.gateway.error);
      return Promise.resolve({ coding_agent_configs: opts.gateway.live });
    }
    if (apiPath.startsWith('/api/2.0/fs/directories')) {
      const rawDir = decodeURIComponent(apiPath.slice('/api/2.0/fs/directories'.length));
      const dirMap = opts.volumeDirs ?? {};
      if (Object.prototype.hasOwnProperty.call(dirMap, rawDir)) {
        return Promise.resolve({
          contents: dirMap[rawDir].map((entry) => ({
            name: entry.name,
            path: entry.path ?? `${rawDir}/${entry.name}`,
            is_directory: Boolean(entry.is_directory),
          })),
        });
      }
      return Promise.reject(
        Object.assign(new Error(`Directory '${rawDir}' does not exist.`), {
          status: 404,
          errorCode: 'NOT_FOUND',
        })
      );
    }
    return Promise.reject(new Error(`Unexpected OBO path: ${apiPath}`));
  };

  const spApiCall: ApiCall = async (method, apiPath, query, payload) => {
    calls.spApi.push({ method, path: apiPath, query, payload, insideAsUser });
    if (insideAsUser) {
      throw new Error('SP API call MUST NOT run inside asUser');
    }
    if (opts.gateway) {
      const settings = { name: 'cap-deploy-dev', tags: { cap_kit: 'bootstrap', cap_env: 'dev' } };
      if (apiPath === '/api/2.2/jobs/list' && query?.name === settings.name) {
        return { jobs: [{ job_id: 33333, settings }] };
      }
      if (query?.job_id === '33333') {
        if (apiPath === '/api/2.2/jobs/get') {
          const parameters = ['--release', opts.gateway.release, '--env', 'dev'];
          return { job_id: 33333, settings: { ...settings, tasks: [{ python_wheel_task: { parameters } }] } };
        }
        if (apiPath === '/api/2.2/jobs/runs/list' && query.active_only === 'true') {
          return opts.gateway.active;
        }
        throw new Error('Unexpected deploy operation');
      }
    }
    if (apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
      if (opts.modelDestination === null) {
        throw Object.assign(new Error('RESOURCE_DOES_NOT_EXIST'), { errorCode: 'RESOURCE_DOES_NOT_EXIST' });
      }
      const fqn = decodeURIComponent(apiPath.slice('/api/2.1/unity-catalog/model-services/'.length));
      const dest =
        opts.modelDestinations?.[fqn] ??
        opts.modelDestination ??
        (apiPath.includes('coding_codex') ? 'models/gpt-6-1-sol' : 'models/claude-sonnet-5-5');
      return { config: { routing: { destinations: [{ name: dest }] } } };
    }
    if (apiPath === '/api/2.2/jobs/list') {
      if (opts.jobsListOverride) return { jobs: opts.jobsListOverride };
      const requestedName = query?.name ?? 'cap-harbor-regression';
      const jobId = requestedName === 'cap-harbor-codex' ? 22222 : 11111;
      return { jobs: [{ job_id: jobId, settings: { name: requestedName } }] };
    }
    if (apiPath === '/api/2.2/jobs/get') {
      const idx = jobGetCount++;
      const id = Number(query?.job_id ?? 11111);
      const args = ['--model', '{{job.parameters.model}}'];
      if (id === 22222) args.push('--agent-kwarg', 'reasoning_effort={{job.parameters.reasoning_effort}}');
      if (opts.gateway) args.push(...opts.gateway.extraArgs);
      const defaultName = id === 22222 ? 'cap-harbor-codex' : 'cap-harbor-regression';
      const nameOverride = Array.isArray(opts.jobGetNameOverride)
        ? opts.jobGetNameOverride[Math.min(idx, opts.jobGetNameOverride.length - 1)]
        : opts.jobGetNameOverride;
      const spOverride = Array.isArray(opts.jobGetRunAsSpOverride)
        ? opts.jobGetRunAsSpOverride[Math.min(idx, opts.jobGetRunAsSpOverride.length - 1)]
        : opts.jobGetRunAsSpOverride;
      return {
        job_id: id,
        settings: {
          name: nameOverride ?? defaultName,
          parameters: [
            {
              name: 'model',
              default:
                id === 22222
                  ? 'openai/test_cat.cap_gateway.coding_codex'
                  : 'anthropic/test_cat.cap_gateway.coding_default',
            },
            ...(id === 22222 ? [{ name: 'reasoning_effort', default: opts.gateway?.codexEffort ?? 'medium' }] : []),
          ],
          tasks: [{ task_key: 'harbor', python_wheel_task: { parameters: args } }],
          run_as: {
            service_principal_name: spOverride ?? EVAL_APP_ID,
          },
        },
      };
    }
    if (apiPath === '/api/2.2/jobs/runs/list') {
      if (opts.activeRunsError) throw opts.activeRunsError;
      const runs =
        Array.isArray(opts.activeRuns) && Array.isArray(opts.activeRuns[0])
          ? ((opts.activeRuns as Array<Array<Record<string, unknown>>>)[
              Math.min(activeRunsCount, opts.activeRuns.length - 1)
            ] ?? [])
          : ((opts.activeRuns as Array<Record<string, unknown>> | undefined) ?? []);
      activeRunsCount += 1;
      return { runs };
    }
    if (apiPath === '/api/2.2/jobs/run-now') {
      if (opts.onRunNow) await opts.onRunNow();
      if (opts.runNowError) throw opts.runNowError;
      return { run_id: 998877 };
    }
    throw new Error(`Unexpected SP path: ${apiPath}`);
  };

  registerActionRoutes(app, asUser, opts.env ?? TEST_ENV, {
    assertSuiteReady: (checks, digest) => {
      if (!opts.gateway || checks.suite !== OWN_SUITE || digest !== checks.reviewed || opts.gateway.quarantined)
        throw new ActionRefused('Suite quarantined or changed.', 409, 'Review it again.', 'GATEWAY_CONFIG_DRIFT');
      return Promise.resolve();
    },
    putStudioClaim: opts.putStudioClaim,
    actionsEnv: opts.actionsEnv ?? ENABLED_ACTIONS_ENV,
    oboRunSql,
    oboApiCall,
    spApiCall,
    confirmStore: opts.confirmStore ?? new ActionConfirmStore({ now: opts.now }),
    now: opts.now,
    repoRoot: opts.repoRoot,
    readSuiteBytes: opts.readSuiteBytes,
  });

  const request = (
    method: 'GET' | 'POST',
    p: string,
    body?: unknown,
    headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-CAP-Request': '1' }
  ) => invokeRoute(routes, method, p, body, headers);

  return { calls, request };
}

const OWN_SUITE = 'envs/dev/suites/my-work.yaml';
const PRIVATE_SETTING = 'private-setting-must-stay-server-side';
const SOL_SERVICE = 'test_cat.cap_gateway.coding_codex';
const ASTRA_SERVICE = 'test_cat.cap_gateway.coding_astra';
const ASTRA_MODEL = 'openai/' + ASTRA_SERVICE;
const ASTRA_DESTINATION = 'models/system.ai.databricks-gpt-6-3-astra';

function gatewayFixture(codexDefault = SOL_SERVICE) {
  const files = new Map<string, string>();
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const config = {
    default_agent: 'CODING_AGENT_CLAUDE_CODE',
    enabled_agents: [
      {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        config: {
          models: { model_services: ['test_cat.cap_gateway.coding_default'] },
          http_headers: { internal: PRIVATE_SETTING },
        },
      },
      {
        agent: 'CODING_AGENT_CODEX',
        config: {
          models: { model_services: [SOL_SERVICE, ASTRA_SERVICE] },
          default_models: { default_model: codexDefault },
        },
      },
    ],
    skills: { names: ['kit.tools.one-v1'] },
  };
  function tree(doc: unknown, suite = '') {
    const inputs = new Map([['config/dev/coding-agent-config.json', JSON.stringify(doc)]]);
    if (suite) inputs.set(`evals/harbor/${OWN_SUITE}`, suite);
    const manifest = [...inputs].map(([path, text]) => `100644 ${hash(text)} ${path}\n`).join('');
    const digest = hash(manifest);
    inputs.set('INPUTS', manifest);
    for (const [path, text] of inputs) files.set(`/Volumes/test_cat/cap_ops/inputs/dev/${digest}/${path}`, text);
    return digest;
  }
  const current = tree(config, 'tasks:\n  - path: tasks/my-repo/my-task\n');
  const historical = tree({
    skills: config.skills,
    enabled_agents: config.enabled_agents,
    default_agent: config.default_agent,
  });
  const release = 'a'.repeat(64);
  return {
    codexEffort: 'medium',
    extraArgs: [] as string[],
    config,
    current,
    historical,
    tree,
    files,
    approved: new Set([historical]),
    record: {
      status: 'finished',
      environment: 'dev',
      release,
      inputs_digest: current,
      admin_code_at: 'done' as string | null,
    },
    release,
    live: [{ ...config, name: 'singleton', retrieved_time: 'variable', spec_version: 4 }] as unknown[],
    error: null as Error | null,
    active: { runs: [] } as unknown,
    afterStarted: undefined as (() => void) | undefined,
    quarantined: false,
  };
}

describe('Benchmark launches with a reviewed Gateway snapshot', () => {
  const prepare = '/api/cc/actions/prepare';
  const confirm = '/api/cc/actions/confirm';
  const body = (digest: string, suite = OWN_SUITE) => validLaunchBody({ gateway_config_inputs: digest, suite });

  function guided(gateway: ReturnType<typeof gatewayFixture>, attempts = 1) {
    return {
      action_name: 'launch_eval_run',
      studio_suite: true,
      params: {
        job_key: 'cap_harbor_regression',
        suite: OWN_SUITE,
        arms: [],
        attempts,
        n_concurrent: 2,
        gateway_config_inputs: gateway.current,
      },
    };
  }

  function guidedCodex(gateway: ReturnType<typeof gatewayFixture>) {
    const request = guided(gateway);
    request.params.job_key = 'cap_harbor_codex';
    return request;
  }

  it('rechecks eligibility when the installed suite is unchanged but a reviewer quarantines a task', async () => {
    const gateway = gatewayFixture();
    const putStudioClaim = vi.fn(async () => {});
    const h = startHarness({ gateway, putStudioClaim });
    gateway.quarantined = true;
    expect((await h.request('POST', prepare, guided(gateway))).status).toBe(409);
    gateway.quarantined = false;
    const ready = await h.request('POST', prepare, guided(gateway));
    expect(ready.status).toBe(200);
    gateway.afterStarted = () => {
      gateway.quarantined = true;
    };
    const refused = await h.request('POST', confirm, {
      confirm_token: ready.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toHaveProperty('error', expect.stringMatching(/quarantined/));
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
    expect(putStudioClaim).not.toHaveBeenCalled();
  });

  it('prices, reserves, signs, shows and launches exactly the reviewed guided Astra setup', async () => {
    const gateway = gatewayFixture(ASTRA_SERVICE);
    const putStudioClaim = vi.fn(async () => {});
    const confirmStore = new ActionConfirmStore();
    const sign = vi.spyOn(confirmStore, 'sign');
    const h = startHarness({
      gateway,
      putStudioClaim,
      confirmStore,
      killSwitchJson: JSON.stringify({ killed_model_services: ['coding_codex'] }),
      modelDestinations: { [ASTRA_SERVICE]: ASTRA_DESTINATION },
      pricesYaml: [
        DEFAULT_PRICES_YAML,
        'gpt-6-3-astra:',
        '  input: 10',
        '  cache_read: 1',
        '  output: 20',
        '  kind: list',
        '  source: "Test fixture"',
      ].join('\n'),
    });
    const request = guidedCodex(gateway);
    const prep = await h.request('POST', prepare, request);
    expect(prep.status).toBe(200);
    const [signed] = sign.mock.calls[0];
    const params = {
      ...request.params,
      job_key: 'cap_harbor_codex' as const,
      model: ASTRA_MODEL,
      reasoning_effort: 'high' as const,
    };
    expect(signed.validated_params).toEqual(params);
    expect(signed.params_sha256).toBe(computeParamsSha256(params, 0.6));
    expect(signed.params_summary).toContain(`model=${ASTRA_MODEL} effort=high studio_suite=`);
    expect(prep.body.card).toHaveProperty(
      'spend_counting_note',
      expect.stringContaining(`${ASTRA_MODEL} with high reasoning effort`)
    );
    expect(prep.body.card).toMatchObject({
      estimated_cost_usd: 0.6,
      requires_unknown_cost_ack: false,
      params_summary: signed.params_summary,
      studio_suite_key: signed.studio_suite_key,
    });
    expect(JSON.stringify(prep.body)).not.toContain(PRIVATE_SETTING);
    expect(h.calls.spApi.some((c) => c.path.endsWith('/' + ASTRA_SERVICE))).toBe(true);
    expect(h.calls.spApi.some((c) => c.path.endsWith('/' + SOL_SERVICE))).toBe(false);
    expect(putStudioClaim).not.toHaveBeenCalled();
    const result = await h.request('POST', confirm, { confirm_token: prep.body.confirm_token });
    expect(result.status).toBe(200);
    expect(putStudioClaim).toHaveBeenCalledTimes(1);
    expect(h.calls.spApi.filter((c) => c.method === 'POST').map((c) => c.payload)).toEqual([
      {
        job_id: 22222,
        idempotency_token: signed.studio_suite_key,
        job_parameters: {
          suite: OWN_SUITE,
          attempts: '1',
          n_concurrent: '2',
          model: ASTRA_MODEL,
          reasoning_effort: 'high',
        },
      },
    ]);
    const rows = h.calls.oboSql.filter((c) => c.params.status);
    expect(rows.map((c) => c.params.status)).toEqual(['started', 'succeeded']);
    for (const { params } of rows) {
      expect(params.params_summary).toBe(signed.params_summary);
      expect(params.params_sha256).toBe(signed.params_sha256);
    }
  });

  it('keeps Sol implicit when it is the default or the Codex launch is outside guided Studio', async () => {
    for (const guidedSuite of [true, false]) {
      const gateway = gatewayFixture(guidedSuite ? SOL_SERVICE : ASTRA_SERVICE);
      const h = startHarness({ gateway, putStudioClaim: async () => {} });
      const request = guidedCodex(gateway);
      const prep = await h.request(
        'POST',
        prepare,
        guidedSuite ? request : { action_name: request.action_name, params: request.params }
      );
      expect(prep.status).toBe(200);
      expect((prep.body.card as { params_summary: string }).params_summary).not.toMatch(/model=|effort=/);
      const result = await h.request('POST', confirm, {
        confirm_token: prep.body.confirm_token,
        acknowledge_unknown_cost: true,
      });
      expect(result.status).toBe(200);
      const run = h.calls.spApi.find((c) => c.method === 'POST')?.payload as { job_parameters: Record<string, string> };
      expect(run.job_parameters).toEqual({ suite: OWN_SUITE, attempts: '1', n_concurrent: '2' });
    }
  });

  it('checks the Astra kill switch and requires acknowledgement when only Sol is priced', async () => {
    const gateway = gatewayFixture(ASTRA_SERVICE);
    const request = guidedCodex(gateway);
    const killed = startHarness({
      gateway,
      killSwitchJson: JSON.stringify({ killed_model_services: ['coding_astra'] }),
    });
    const blocked = await killed.request('POST', prepare, request);
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toContain(ASTRA_SERVICE + ' is switched off');
    expect(killed.calls.oboSql.some((c) => c.params.marker)).toBe(false);
    const h = startHarness({ gateway, modelDestinations: { [ASTRA_SERVICE]: ASTRA_DESTINATION } });
    const prep = await h.request('POST', prepare, request);
    expect(prep.body.card).toMatchObject({ estimated_cost_usd: null, requires_unknown_cost_ack: true });
    expect((await h.request('POST', confirm, { confirm_token: prep.body.confirm_token })).status).toBe(400);
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
  });

  it('keeps guided Astra fields closed to the browser on prepare and confirmation', async () => {
    const gateway = gatewayFixture(ASTRA_SERVICE);
    const request = guidedCodex(gateway);
    const h = startHarness({ gateway, modelDestination: ASTRA_DESTINATION });
    const overrides = [{ model: ASTRA_MODEL }, { reasoning_effort: 'high' }, { reasoning_effort: 'medium' }];
    for (const patch of overrides) {
      const res = await h.request('POST', prepare, { ...request, params: { ...request.params, ...patch } });
      expect(res.status).toBe(400);
    }
    expect(h.calls).toEqual({ oboSql: [], spApi: [] });
    const prep = await h.request('POST', prepare, request);
    expect(prep.status).toBe(200);
    for (const patch of overrides) {
      const res = await h.request('POST', confirm, {
        confirm_token: prep.body.confirm_token,
        acknowledge_unknown_cost: true,
        ...patch,
      });
      expect(res.status).toBe(400);
    }
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
  });

  it('requires the exact rederived settings even for internally signed parameters with a matching hash', async () => {
    const gateway = gatewayFixture(ASTRA_SERVICE);
    const confirmStore = new ActionConfirmStore();
    const sign = vi.spyOn(confirmStore, 'sign');
    const h = startHarness({ gateway, confirmStore, modelDestination: ASTRA_DESTINATION });
    const prep = await h.request('POST', prepare, guidedCodex(gateway));
    expect(prep.status).toBe(200);
    const [signed] = sign.mock.calls[0];
    const { model, reasoning_effort, ...original } = signed.validated_params!;
    for (const altered of [
      original,
      { ...original, model },
      { ...original, reasoning_effort },
      { ...original, model: 'openai/' + SOL_SERVICE, reasoning_effort },
      { ...original, model, reasoning_effort: 'medium' as const },
    ]) {
      const { confirmToken } = confirmStore.sign({
        ...signed,
        validated_params: altered,
        params_sha256: computeParamsSha256(altered, signed.estimated_cost_usd),
        params_summary: buildParamsSummary(altered, signed.estimated_cost_usd).summary,
      });
      const res = await h.request('POST', confirm, { confirm_token: confirmToken, acknowledge_unknown_cost: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('GATEWAY_CONFIG_DRIFT');
    }
    expect(h.calls.oboSql.filter((c) => c.params.marker)).toHaveLength(1);
    expect(h.calls.oboSql.some((c) => c.params.status)).toBe(false);
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
  });

  it.each(['config', 'job', 'abbreviated model', 'inline abbreviated model', 'abbreviated agent kwarg'] as const)(
    'refuses guided Astra %s drift before and after spend reservation',
    async (source) => {
      for (const afterAudit of [false, true]) {
        const gateway = gatewayFixture(ASTRA_SERVICE);
        const putStudioClaim = vi.fn(async () => {});
        const h = startHarness({ gateway, putStudioClaim, modelDestination: ASTRA_DESTINATION });
        const prep = await h.request('POST', prepare, guidedCodex(gateway));
        expect(prep.status).toBe(200);
        const drift = () => {
          if (source === 'config') gateway.live = gatewayFixture().live;
          else if (source === 'job') gateway.codexEffort = 'low';
          else if (source === 'abbreviated model') gateway.extraArgs.push('--mod', 'openai/' + SOL_SERVICE);
          else if (source === 'inline abbreviated model') gateway.extraArgs.push('--mo=openai/' + SOL_SERVICE);
          else gateway.extraArgs.push('--agent-kw=reasoning_effort=low');
        };
        if (afterAudit) gateway.afterStarted = drift;
        else drift();
        const res = await h.request('POST', confirm, {
          confirm_token: prep.body.confirm_token,
          acknowledge_unknown_cost: true,
        });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('GATEWAY_CONFIG_DRIFT');
        expect(h.calls.oboSql.filter((c) => c.params.status).map((c) => c.params.status)).toEqual(
          afterAudit ? ['started', 'refused'] : []
        );
        expect(putStudioClaim).not.toHaveBeenCalled();
        expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
      }
    }
  );

  it('reserves one paid launch across two tabs with independent signers and a shared create-only claim', async () => {
    const gateway = gatewayFixture();
    const claims = new Set<string>();
    const putStudioClaim = vi.fn((path: string) => {
      if (claims.has(path)) return Promise.reject(new Error('Already reserved'));
      claims.add(path);
      return Promise.resolve();
    });
    const tabs = [startHarness({ gateway, putStudioClaim }), startHarness({ gateway, putStudioClaim })];
    const cards = await Promise.all(tabs.map((tab) => tab.request('POST', prepare, guided(gateway))));
    const key = (cards[0].body.card as Record<string, unknown>).studio_suite_key;
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(cards[1].body.card).toMatchObject({ studio_suite_key: key, previous_suite_run_id: null });
    expect(cards[1].body.confirm_token).not.toBe(cards[0].body.confirm_token);
    const results = await Promise.all(
      tabs.map((tab, i) =>
        tab.request('POST', confirm, {
          confirm_token: cards[i].body.confirm_token,
          acknowledge_unknown_cost: true,
        })
      )
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 503]);
    expect(putStudioClaim).toHaveBeenCalledTimes(2);
    expect(putStudioClaim).toHaveBeenCalledWith(
      '/Volumes/test_cat/cap_evals/upload_inbox/_studio_launch-' + String(key) + '.json',
      expect.any(Buffer),
      { overwrite: false }
    );
    const launches = tabs.flatMap((tab) => tab.calls.spApi.filter((call) => call.method === 'POST'));
    expect(launches.map((call) => call.payload)).toEqual([
      {
        job_id: 11111,
        idempotency_token: key,
        job_parameters: { suite: OWN_SUITE, attempts: '1', n_concurrent: '2' },
      },
    ]);
    const audits = tabs.map((tab) => tab.calls.oboSql.filter((c) => c.params.status).map((c) => c.params));
    const [start, success] = audits[results.findIndex((r) => r.status === 200)];
    const [other, refused] = audits[results.findIndex((r) => r.status === 503)];
    expect(start.status).toBe('started');
    expect(success).toMatchObject({ action_id: start.action_id, status: 'succeeded' });
    expect(other.status).toBe('started');
    expect(refused).toMatchObject({ action_id: other.action_id, status: 'refused', result_run_id: '' });
    expect(refused.params_summary).toBe(start.params_summary);

    // The losing tab can finish last. Its refusal cannot clear the winning tab's pending launch.
    const suiteReceipts = [refused, other, start].map((row) => [row.action_id, row.status, row.result_run_id]);
    const next = startHarness({ gateway, putStudioClaim, suiteReceipts });
    const review = () => next.request('POST', prepare, guided(gateway));
    expect((await review()).status).toBe(409);
    suiteReceipts.splice(1, 0, [success.action_id, success.status, success.result_run_id]);
    const reviewed = await review();
    expect(reviewed.body.card).toMatchObject({ previous_suite_run_id: success.result_run_id });
    expect((reviewed.body.card as { studio_suite_key: string }).studio_suite_key).not.toBe(key);
    expect(putStudioClaim).toHaveBeenCalledTimes(2);
  });

  it('leaves the guided suite unclaimed when the Gateway changes after the audit insert', async () => {
    const gateway = gatewayFixture();
    const putStudioClaim = vi.fn(async () => {});
    const h = startHarness({ gateway, putStudioClaim });
    const card = await h.request('POST', prepare, guided(gateway));
    gateway.afterStarted = () => {
      gateway.active = { runs: [{ run_id: 123 }] };
    };
    const result = await h.request('POST', confirm, {
      confirm_token: card.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(result.status).toBe(409);
    expect(putStudioClaim).not.toHaveBeenCalled();
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
  });

  it('holds ambiguous submissions across fresh reviews and rotates only after a resolved receipt', async () => {
    const gateway = gatewayFixture();
    const suiteReceipts: string[][] = [];
    const putStudioClaim = vi.fn(async () => {});
    const h = startHarness({ gateway, putStudioClaim, suiteReceipts, runNowError: new Error('timeout') });
    const review = () => h.request('POST', prepare, guided(gateway));
    const first = await review();
    const stale = await review();
    const lost = await h.request('POST', confirm, {
      confirm_token: first.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(lost.body.error).toContain('outcome is unknown');
    const started = h.calls.oboSql.find((c) => c.params.status === 'started')!.params;
    const id = started.action_id;
    expect(started.params_summary).toContain('studio_suite=');
    suiteReceipts.push([id, 'started', '']);
    expect((await review()).status).toBe(409);
    suiteReceipts.unshift([id, 'failed', '']);
    expect((await review()).status).toBe(409);
    suiteReceipts[0] = [id, 'succeeded', '12345'];
    const retry = await review();
    expect(retry.body.card).toMatchObject({
      previous_suite_run_id: '12345',
      studio_suite_key: expect.not.stringMatching(
        (first.body.card as { studio_suite_key: string }).studio_suite_key
      ) as unknown,
    });
    expect(
      (await h.request('POST', confirm, { confirm_token: stale.body.confirm_token, acknowledge_unknown_cost: true }))
        .status
    ).toBe(409);
    expect(putStudioClaim).toHaveBeenCalledTimes(1);
  });

  it('requires a signed guided review and cost consent before reserving an intentional rerun', async () => {
    const gateway = gatewayFixture();
    const putStudioClaim = vi.fn(async () => {});
    const suiteReceipts = [
      ['old', 'succeeded', '9876'],
      ['old', 'started', ''],
    ];
    const h = startHarness({ gateway, putStudioClaim, suiteReceipts, pricesYaml: null });
    const review = () => h.request('POST', prepare, guided(gateway));
    const first = await review();
    expect(first.body.card).toMatchObject({ requires_unknown_cost_ack: true, previous_suite_run_id: '9876' });
    expect((await h.request('POST', confirm, { confirm_token: first.body.confirm_token })).status).toBe(400);
    const next = await review();
    const altered = await h.request('POST', confirm, {
      confirm_token: next.body.confirm_token,
      acknowledge_unknown_cost: true,
      studio_suite_key: 'a'.repeat(64),
    });
    expect(altered.status).toBe(400);
    expect(putStudioClaim).not.toHaveBeenCalled();
    const approved = await review();
    const result = await h.request('POST', confirm, {
      confirm_token: approved.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(result.status).toBe(200);
    expect(putStudioClaim).toHaveBeenCalledTimes(1);
    expect(h.calls.spApi.find((call) => call.method === 'POST')?.payload).toMatchObject({
      idempotency_token: (first.body.card as { studio_suite_key: string }).studio_suite_key,
    });
  });

  it('keeps guided reservations exclusive to current Gateway suite reviews', async () => {
    const gateway = gatewayFixture();
    const h = startHarness({ gateway });
    const request = guided(gateway);
    for (const invalid of [
      { ...request, studio_suite: 'true' },
      { ...request, studio_once: true },
      { ...request, params: { ...request.params, gateway_config_inputs: undefined } },
      { ...request, params: { ...request.params, gateway_config_inputs: gateway.historical } },
      { ...request, params: { ...request.params, suite: 'suites/smoke.yaml' } },
    ])
      expect((await h.request('POST', prepare, invalid)).status).toBe(400);
    expect(h.calls.spApi.some((call) => call.method === 'POST')).toBe(false);
  });

  it('scopes guided keys to the caller, workload, setup and installed release', async () => {
    const gateway = gatewayFixture();
    async function key(opts: HarnessOptions = {}, request = guided(gateway)) {
      const h = startHarness({ gateway, ...opts });
      const response = await h.request('POST', prepare, request);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body.card as { studio_suite_key: string }).studio_suite_key;
    }
    const first = await key();
    expect(await key()).toBe(first);
    expect(await key({ oboUser: 'other@example.com' })).not.toBe(first);
    expect(await key({}, guided(gateway, 2))).not.toBe(first);
    const codex = guided(gateway);
    codex.params.job_key = 'cap_harbor_codex';
    expect(await key({}, codex)).not.toBe(first);
    gateway.release = gateway.record.release = 'b'.repeat(64);
    expect(await key()).not.toBe(first);
  });

  it.each(['current', 'historical'] as const)(
    'binds %s to the installed tree and sends only Job parameters',
    async (which) => {
      const gateway = gatewayFixture();
      const h = startHarness({ gateway });
      const reviewed = gateway[which];
      const suite = which === 'current' ? 'suites/smoke.yaml' : OWN_SUITE;
      const prep = await h.request('POST', prepare, body(reviewed, suite));
      expect(prep.status, JSON.stringify(prep.body)).toBe(200);
      expect(prep.body.card).toMatchObject({
        gateway_config_inputs: reviewed,
        installed_inputs_digest: gateway.current,
      });
      expect((prep.body.card as Record<string, unknown>).params_summary).toContain(`gateway_config_inputs=${reviewed}`);
      const token = String(prep.body.confirm_token);
      const signed = Buffer.from(token.split('.')[0], 'base64url').toString('utf8');
      expect(JSON.parse(signed)).toMatchObject({
        gateway_binding: { installed_inputs_digest: gateway.current, installed_release: gateway.release },
        validated_params: { gateway_config_inputs: reviewed },
      });
      expect(signed).not.toContain(PRIVATE_SETTING);
      expect(JSON.stringify(prep.body)).not.toContain(PRIVATE_SETTING);
      const conf = await h.request('POST', confirm, { confirm_token: token });
      expect(conf.status, JSON.stringify(conf.body)).toBe(200);
      const audit = h.calls.oboSql.filter((c) => /INSERT INTO/.test(c.statement));
      expect(audit.map((c) => c.params.status)).toEqual(['started', 'succeeded']);
      for (const row of audit) expect(row.params.params_summary).toContain(`gateway_config_inputs=${reviewed}`);
      const approvals = h.calls.oboSql.filter((c) => c.params.tbl?.endsWith('change_approvals_v1'));
      expect(approvals).toHaveLength(which === 'historical' ? 2 : 0);
      for (const query of approvals) {
        expect(query.statement).toContain('env = :env AND (tree_inputs = :digest OR base_inputs = :digest)');
        expect(query.params).toMatchObject({ env: 'dev', digest: reviewed });
      }
      expect(h.calls.spApi.filter((call) => call.method === 'POST').map((call) => call.payload)).toEqual([
        { job_id: 11111, job_parameters: { suite, attempts: '3', n_concurrent: '2' } },
      ]);
      expect(JSON.stringify(h.calls)).not.toContain(PRIVATE_SETTING);
    }
  );

  it('rejects malformed digests, overrides, groups and every study field before any workspace call', async () => {
    const h = startHarness();
    const digest = 'f'.repeat(64);
    for (const params of [
      ...[null, 1, '', '0'.repeat(63), digest.toUpperCase(), digest + ' '].map((gateway_config_inputs) => ({
        gateway_config_inputs,
      })),
      { arms: [{ name: 'candidate' }] },
      { suites: [{ suite: 'suites/smoke.yaml', role: 'value' }] },
      ...[
        'model',
        'skills',
        'mcp_servers',
        'reasoning_effort',
        'variant',
        'subagents_dir',
        'pre_registered_claim',
        'calibration_mode',
        'study_id',
        'study_revision',
        'study_lock_digest',
        'study_suite_digest',
        'value_card_digest',
        'study_run_kind',
        'installed_inputs_digest',
        'shipped_components',
      ].map((key) => ({ [key]: 'none' })),
    ]) {
      const result = await h.request('POST', prepare, validLaunchBody({ gateway_config_inputs: digest, ...params }));
      expect(result.status).toBe(400);
    }
    expect(h.calls).toEqual({ oboSql: [], spApi: [] });
    const validated = validatePrepareRequest(body(digest)).params;
    expect(computeParamsSha256(validated, 1)).not.toBe(
      computeParamsSha256({ ...validated, gateway_config_inputs: 'a'.repeat(64) }, 1)
    );
  });

  const driftCases: [string, (g: ReturnType<typeof gatewayFixture>) => void][] = [
    ['no approval in this environment', (g) => g.approved.clear()],
    ['install incomplete', (g) => (g.record.status = 'started')],
    ['pending app upgrade', (g) => (g.record.admin_code_at = null)],
    ['wrong environment', (g) => (g.record.environment = 'prod')],
    ['pending release', (g) => (g.release = 'b'.repeat(64))],
    ['active deployment', (g) => (g.active = { runs: [{ run_id: 42 }] })],
    ['unverifiable deploy state', (g) => (g.active = null)],
    ['missing live config', (g) => (g.live = [])],
    ['ambiguous live config', (g) => g.live.push(g.config)],
    [
      'changed nested setting',
      (g) => (g.live = [{ ...g.config, enabled_agents: [{ agent: g.config.default_agent }] }]),
    ],
    ['new managed field', (g) => (g.live = [{ ...g.config, smart_defaults: { budget_id: 'different' } }])],
    ['unreadable Gateway', (g) => (g.error = new Error(`PERMISSION_DENIED ${PRIVATE_SETTING}`))],
    [
      'missing suite',
      (g) => g.files.delete(`/Volumes/test_cat/cap_ops/inputs/dev/${g.current}/evals/harbor/${OWN_SUITE}`),
    ],
    ['corrupt manifest', (g) => g.files.set(`/Volumes/test_cat/cap_ops/inputs/dev/${g.current}/INPUTS`, 'invalid')],
    [
      'changed historical file',
      (g) =>
        g.files.set(`/Volumes/test_cat/cap_ops/inputs/dev/${g.historical}/config/dev/coding-agent-config.json`, '{}'),
    ],
  ];
  it.each(driftCases)('blocks %s both before review and on confirmation', async (_, mutate) => {
    for (const atConfirm of [false, true]) {
      const gateway = gatewayFixture();
      const h = startHarness({ gateway });
      const request = body(gateway.historical);
      if (!atConfirm) mutate(gateway);
      let result = await h.request('POST', prepare, request);
      if (atConfirm) {
        expect(result.status).toBe(200);
        mutate(gateway);
        result = await h.request('POST', confirm, { confirm_token: result.body.confirm_token });
      }
      expect(result.status).toBe(gateway.error ? 403 : 409);
      expect(JSON.stringify(result.body)).not.toContain(PRIVATE_SETTING);
      expect(h.calls.oboSql.some((c) => c.params.status === 'started')).toBe(false);
      expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
    }
  });

  it('requires the reviewed content and installed suite, and pins even an otherwise equivalent replacement tree', async () => {
    const gateway = gatewayFixture();
    const h = startHarness({ gateway });
    const different = gateway.tree({ ...gateway.config, skills: { names: ['another'] } });
    gateway.approved.add(different);
    expect((await h.request('POST', prepare, body(different))).status).toBe(409);
    for (const suite of ['envs/prod/suites/my-work.yaml', 'envs/dev/suites/removed.yaml', 'suites/missing.yaml']) {
      expect((await h.request('POST', prepare, body(gateway.current, suite))).status).toBe(409);
    }
    const prep = await h.request('POST', prepare, body(gateway.historical, 'suites/smoke.yaml'));
    expect(prep.status).toBe(200);
    gateway.record.inputs_digest = gateway.tree(gateway.config, 'tasks: []');
    const result = await h.request('POST', confirm, { confirm_token: prep.body.confirm_token });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('GATEWAY_CONFIG_DRIFT');
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
  });

  it('requires a bound confirmation and refuses client edits even with a valid token', async () => {
    const gateway = gatewayFixture();
    const store = new ActionConfirmStore();
    const h = startHarness({ gateway, confirmStore: store });
    const prep = await h.request('POST', prepare, body(gateway.current));
    const confirm_token = String(prep.body.confirm_token);
    const altered = await h.request('POST', confirm, { confirm_token, gateway_config_inputs: gateway.historical });
    expect(altered.status).toBe(400);
    const params = validatePrepareRequest(body(gateway.current)).params;
    const missingBinding = store.sign({
      action_name: 'launch_eval_run',
      job_key: params.job_key,
      job_id: '11111',
      target_resource: 'cap_harbor_regression:11111',
      clicked_by: 'approver@example.com',
      estimated_cost_usd: 1,
      validated_params: params,
      params_summary: buildParamsSummary(params, 1).summary,
      params_sha256: computeParamsSha256(params, 1),
    });
    expect((await h.request('POST', confirm, { confirm_token: missingBinding.confirmToken })).status).toBe(400);
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
  });

  it('rechecks shipped suite bytes and refuses a changed release even with identical inputs', async () => {
    for (const changeRelease of [true, false]) {
      const gateway = gatewayFixture();
      let bytes = fs.readFileSync(REAL_SMOKE_YAML, 'utf8');
      const h = startHarness({ gateway, readSuiteBytes: () => bytes });
      const prep = await h.request('POST', prepare, body(gateway.current, 'suites/smoke.yaml'));
      expect(prep.status).toBe(200);
      if (changeRelease) gateway.release = gateway.record.release = 'e'.repeat(64);
      else bytes += '\n';
      const result = await h.request('POST', confirm, { confirm_token: prep.body.confirm_token });
      expect(result.status).toBe(409);
      expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
    }
  });

  it('records a refused launch if a deploy starts after the audit insert', async () => {
    const gateway = gatewayFixture();
    const h = startHarness({ gateway });
    const prep = await h.request(
      'POST',
      prepare,
      validLaunchBody({ job_key: 'cap_harbor_codex', gateway_config_inputs: gateway.current })
    );
    expect(prep.status).toBe(200);
    gateway.afterStarted = () => {
      gateway.active = { runs: [{ run_id: 123 }] };
    };
    const result = await h.request('POST', confirm, { confirm_token: prep.body.confirm_token });
    expect(result.status).toBe(409);
    const audit = h.calls.oboSql.filter((c) => c.params.status).map((c) => c.params);
    expect(audit.map((row) => row.status)).toEqual(['started', 'refused']);
    expect(audit[1].error_code).toBe('GATEWAY_CONFIG_DRIFT');
    expect(h.calls.spApi.some((c) => c.method === 'POST')).toBe(false);
  });
});

describe('App Actions Broker (launch_eval_run)', () => {
  it('fresh install, no data: allow_eval_launch=false reports disabled cleanly and refuses launch with zero jobs/run-now calls', async () => {
    const h = startHarness({
      actionsEnv: () => ({
        allowEvalLaunchRaw: 'false',
        maxLaunchUsdRaw: '15',
        dailyUsdCapRaw: '30',
      }),
      dailySpentUsd: 0,
    });

    const status = await h.request('GET', '/api/cc/actions/status', undefined, {});
    expect(status.status).toBe(200);
    expect(status.body).toEqual({
      allowEvalLaunch: false,
      maxLaunchUsd: 15,
      dailyUsdCap: 30,
      dailySpentUsd: 0,
      dailyRemainingUsd: 30,
      auditTableReady: true,
      problem: expect.stringContaining('bundles.admin.allow_eval_launch') as unknown,
    });

    const prep = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(prep.status).toBe(403);
    expect(String(prep.body.error)).toContain('bundles.admin.allow_eval_launch');

    const conf = await h.request('POST', '/api/cc/actions/confirm', { confirm_token: 'fake.sig' });
    expect(conf.status).toBe(403);
    expect(h.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
  });

  it('computes server-side cost from OBO prices.yaml, completes prepare -> confirm happy path, and emits valid jobs.yml params', async () => {
    const h = startHarness({ dailySpentUsd: 5 });

    const prep = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ attempts: 5 }));
    expect(prep.status).toBe(200);
    const card = prep.body.card as Record<string, unknown>;
    expect(card.target_resource).toBe('cap_harbor_regression:11111');
    // 10 tasks * 5 attempts * 1 arm * ((7500*4.2965 + 118700*0.119 + 3800*10.8822)/1e6) = $4.39
    expect(card.estimated_cost_usd).toBe(4.39);
    expect(String(card.cost_basis_note)).toContain('docs/evidence/m15-calibration.md');
    expect(card.spend_counting_note).toBe("today's spend counts every launch started");

    const conf = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(200);
    expect(conf.body.run_id).toBe('998877');
    expect(conf.body.estimated_cost_usd).toBe(4.39);

    const inserts = h.calls.oboSql.filter((c) => /INSERT\s+INTO/i.test(c.statement));
    expect(inserts).toHaveLength(2);
    expect(inserts[0].params.status).toBe('started');
    expect(inserts[0].params.estimated_cost_usd).toBe('4.39');
    expect(inserts[1].params.status).toBe('succeeded');

    const runNow = h.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNow).toHaveLength(1);
    expect(runNow[0].payload).toEqual({
      job_id: 11111,
      job_parameters: {
        suite: 'suites/calibrated.yaml',
        attempts: '5',
        n_concurrent: '2',
      },
    });
  });

  it('refuses fail-closed for kill flag values other than exact "true", invalid spend caps, and per-launch cap exceeded', async () => {
    for (const badFlag of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
      const h = startHarness({
        actionsEnv: () => ({
          allowEvalLaunchRaw: badFlag,
          maxLaunchUsdRaw: '15',
          dailyUsdCapRaw: '30',
        }),
      });
      const res = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(res.status).toBe(403);
      expect(String(res.body.error)).toContain('bundles.admin.allow_eval_launch');
    }

    for (const badCap of [undefined, '', '0', '-5', '1001', 'NaN', 'Infinity', 'abc']) {
      const h = startHarness({
        actionsEnv: () => ({
          allowEvalLaunchRaw: 'true',
          maxLaunchUsdRaw: badCap,
          dailyUsdCapRaw: '30',
        }),
      });
      const res = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(res.status).toBe(503);
      expect(String(res.body.error)).toContain('CAP_MAX_LAUNCH_USD');
    }

    for (const badDaily of [undefined, '0', '1000.01', 'bad']) {
      const h = startHarness({
        actionsEnv: () => ({
          allowEvalLaunchRaw: 'true',
          maxLaunchUsdRaw: '15',
          dailyUsdCapRaw: badDaily,
        }),
      });
      const res = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(res.status).toBe(503);
      expect(String(res.body.error)).toContain('CAP_EVAL_DAILY_USD_CAP');
    }

    // Server-computed cost ($4.39 for 10 tasks * 5 attempts) exceeds maxLaunchUsdRaw = '2' -> 403
    const hOverLaunch = startHarness({
      actionsEnv: () => ({
        allowEvalLaunchRaw: 'true',
        maxLaunchUsdRaw: '2',
        dailyUsdCapRaw: '30',
      }),
    });
    const overLaunch = await hOverLaunch.request('POST', '/api/cc/actions/prepare', validLaunchBody({ attempts: 5 }));
    expect(overLaunch.status).toBe(403);
    expect(String(overLaunch.body.error)).toContain('per-launch cap');
  });

  it('BLOCKING #1: rejects client-supplied estimated_cost_usd as an unknown parameter (400)', async () => {
    const h = startHarness();
    const res = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ estimated_cost_usd: 0.01 }));
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain('estimated_cost_usd');
  });

  it('BLOCKING #2 + U2: unknown cost counts as max_launch_usd against BOTH caps and requires strict boolean === true ack', async () => {
    // pricesYaml: null -> server computes estimated_cost_usd = null (unknown, never $0)
    // dailySpentUsd = 20, maxLaunchUsd = 15, dailyUsdCap = 30 -> 20 + 15 = 35 > 30 -> 403!
    const hOver = startHarness({ pricesYaml: null, dailySpentUsd: 20 });
    const overRes = await hOver.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(overRes.status).toBe(403);
    expect(String(overRes.body.error)).toContain('counted as $15.00');

    // dailySpentUsd = 10, maxLaunchUsd = 15, dailyUsdCap = 30 -> 10 + 15 = 25 <= 30 -> prepare 200
    const hOk = startHarness({ pricesYaml: null, dailySpentUsd: 10 });
    const prepNull = await hOk.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(prepNull.status).toBe(200);
    const card = prepNull.body.card as Record<string, unknown>;
    expect(card.estimated_cost_usd).toBeNull();
    expect(card.requires_unknown_cost_ack).toBe(true);
    expect(card.unknown_cost_warning).toBe(
      "Cost unknown: counted as $15. With the daily cap that allows 2 launches per 24 hours; a launch that fails to start still counts (refusals before the 'started' row are free); the real cost can be higher."
    );

    // Mutant U2: truthy non-boolean values ("true", 1, {}) must all be rejected!
    for (const badAck of [undefined, false, 'true', 1, {}]) {
      const h2 = startHarness({ pricesYaml: null, dailySpentUsd: 10 });
      const p2 = await h2.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      const conf = await h2.request('POST', '/api/cc/actions/confirm', {
        confirm_token: p2.body.confirm_token,
        ...(badAck !== undefined ? { acknowledge_unknown_cost: badAck } : {}),
      });
      expect(conf.status).toBe(400);
    }

    // Strict boolean true succeeds and stores NULL (empty param) in estimated_cost_usd
    const confAck = await hOk.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepNull.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(confAck.status).toBe(200);
    expect(confAck.body.estimated_cost_usd).toBeNull();
    const inserts = hOk.calls.oboSql.filter((c) => /INSERT\s+INTO/i.test(c.statement));
    expect(inserts[0].params.estimated_cost_usd).toBe('');
  });

  it('BLOCKING #3: validates suite under suites/, validates cap_harbor/arms.py schema, and matches bundles/evals/resources/jobs.yml + shared fixture', async () => {
    const h = startHarness();

    const badPayloads: Array<Record<string, unknown>> = [
      { action_name: 'run_arbitrary', params: validLaunchBody().params }, // P4
      { action_name: 'launch_eval_run', url: 'https://evil.invalid', params: validLaunchBody().params },
      { action_name: 'launch_eval_run', method: 'DELETE', params: validLaunchBody().params },
      validLaunchBody({ job_id: '99999' }),
      validLaunchBody({ job_parameters: { foo: 'bar' } }),
      validLaunchBody({ job_key: 'cap_harbor_on_change' }),
      validLaunchBody({ suite: 'evals/suites/calibrated.yaml' }), // must be suites/..., not evals/suites/
      validLaunchBody({ suite: '../secret.yaml' }),
      validLaunchBody({ suite: '/abs/suites/a.yaml' }),
      validLaunchBody({ suite: 'suites\\a.yaml' }),
      validLaunchBody({ suite: 'suites/a\u200B.yaml' }),
      validLaunchBody({
        arms: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }],
      }),
      validLaunchBody({ arms: [{ name: 'a' }, { name: 'a' }] }),
      validLaunchBody({ arms: [{ name: 'current' }] }),
      validLaunchBody({ arms: [{ name: 'BadName' }] }),
      validLaunchBody({ arms: [{ name: 'v2', variant: 'no-policy-tier' }] }),
      validLaunchBody({ arms: [{ name: 'v2', unknown_key: 'x' }] }),
      validLaunchBody({
        job_key: 'cap_harbor_codex',
        model: 'anthropic/test_cat.cap_gateway.coding_codex',
      }), // MP7: Codex top-level model must use openai/
      validLaunchBody({
        job_key: 'cap_harbor_codex',
        arms: [{ name: 'v2', model: 'anthropic/test_cat.cap_gateway.coding_codex' }],
      }), // MP7: Codex candidate arm model must use openai/
      validLaunchBody({ reasoning_effort: 'medium' }), // regression has no reasoning_effort
      validLaunchBody({ attempts: 0 }),
      validLaunchBody({ attempts: 6 }),
      validLaunchBody({ n_concurrent: 0 }),
      validLaunchBody({ n_concurrent: 5 }),
    ];

    for (const payload of badPayloads) {
      const res = await h.request('POST', '/api/cc/actions/prepare', payload);
      expect(res.status).toBe(400);
    }

    // Verify shared cross-language fixture matches buildJobParameters byte-for-byte
    const fixture = JSON.parse(fs.readFileSync(BROKER_ARMS_FIXTURE, 'utf8')) as {
      cases: Array<{
        id: string;
        params: Parameters<typeof buildJobParameters>[0];
        expected_arms_json: string;
      }>;
    };
    for (const c of fixture.cases) {
      const built = buildJobParameters(c.params);
      expect(built.arms ?? '').toBe(c.expected_arms_json);
    }

    // Verify EVERY key emitted by buildJobParameters exists in bundles/evals/resources/jobs.yml
    const jobsYmlText = fs.readFileSync(JOBS_YML, 'utf8');
    const extractJobParamNames = (jobKey: string): Set<string> => {
      const idx = jobsYmlText.indexOf(`    ${jobKey}:`);
      expect(idx).toBeGreaterThan(-1);
      const nextIdx = jobsYmlText.indexOf('\n    cap_', idx + 10);
      const block = nextIdx === -1 ? jobsYmlText.slice(idx) : jobsYmlText.slice(idx, nextIdx);
      expect(block).toMatch(/- name: shipped_components\s+default: config/);
      expect(block).toMatch(/- --shipped-components\s+- "\{\{job\.parameters\.shipped_components\}\}"/);
      expect(block).toMatch(/- --variant\s+- "\{\{job\.parameters\.variant\}\}"/);
      const pIdx = block.indexOf('      parameters:');
      const eIdx = block.indexOf('      environments:');
      const pBlock = block.slice(pIdx, eIdx);
      const names = new Set<string>();
      for (const m of pBlock.matchAll(/^\s+-\s+name:\s*([a-z_]+)/gm)) {
        names.add(m[1]);
      }
      return names;
    };

    const regAllowed = extractJobParamNames('cap_harbor_regression');
    const codexAllowed = extractJobParamNames('cap_harbor_codex');
    for (const allowed of [regAllowed, codexAllowed]) {
      expect(allowed.has('shipped_components')).toBe(true);
      expect(allowed.has('variant')).toBe(true);
    }

    const regParams = buildJobParameters({
      job_key: 'cap_harbor_regression',
      suite: 'suites/calibrated.yaml',
      arms: [{ name: 'v2', skills: 'skills/release-notes/v2' }],
      attempts: 3,
      n_concurrent: 2,
      model: 'anthropic/test_cat.cap_gateway.coding_default',
      skills: 'skills/a/v1',
      mcp_servers: 'test_cat.tools.sql',
      variant: 'skill:a@v1',
    });
    for (const k of Object.keys(regParams)) {
      expect(regAllowed.has(k)).toBe(true);
    }
    expect(regParams.arms).toBe('[{"name":"v2","skills":"skills/release-notes/v2"}]');

    const codexParams = buildJobParameters({
      job_key: 'cap_harbor_codex',
      suite: 'suites/calibrated.yaml',
      arms: [
        {
          name: 'codex-example',
          model: 'openai/test_cat.cap_gateway.coding_codex_next',
          skills: 'skills/example-skill/v2',
        },
      ],
      attempts: 3,
      n_concurrent: 2,
      model: 'openai/test_cat.cap_gateway.coding_codex',
      reasoning_effort: 'high',
      skills: 'skills/a/v1',
      mcp_servers: 'test_cat.tools.sql',
      variant: 'model:codex',
    });
    expect(codexParams.arms).toBe(
      '[{"name":"codex-example","model":"openai/test_cat.cap_gateway.coding_codex_next","skills":"skills/example-skill/v2"}]'
    );
    expect(codexParams.model).toBe('openai/test_cat.cap_gateway.coding_codex');
    for (const k of Object.keys(codexParams)) {
      expect(codexAllowed.has(k)).toBe(true);
    }

    // Prepare + confirm endpoints accept multi-arm Codex launches with openai/ model prefix and candidate skills
    const hCodex = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '200', dailyUsdCapRaw: '500' }),
      codingAgentConfigJson: JSON.stringify({
        default_agent: 'CODING_AGENT_CODEX',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CODEX',
            config: {
              models: {
                model_services: ['test_cat.cap_gateway.coding_codex', 'test_cat.cap_gateway.coding_codex_next'],
              },
              default_models: {
                default_model: 'test_cat.cap_gateway.coding_codex',
              },
            },
          },
        ],
      }),
    });
    const codexPrepare = await hCodex.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        job_key: 'cap_harbor_codex',
        suite: '../kit-tests/suites/cap-kit.yaml',
        attempts: 1,
        model: 'openai/test_cat.cap_gateway.coding_codex',
        arms: [
          {
            name: 'codex-example',
            skills: 'skills/example-skill/v2',
          },
          {
            name: 'codex-next',
            model: 'openai/test_cat.cap_gateway.coding_codex_next',
            skills: 'skills/example-skill/v2',
          },
        ],
      })
    );
    expect(codexPrepare.status).toBe(200);
    const codexConfirm = await hCodex.request('POST', '/api/cc/actions/confirm', {
      confirm_token: codexPrepare.body.confirm_token,
    });
    expect(codexConfirm.status).toBe(200);
    const runNowCall = hCodex.calls.spApi.find((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNowCall).toBeDefined();
    const runNowPayload = runNowCall?.payload as { job_id: number; job_parameters: Record<string, string> };
    expect(runNowPayload.job_id).toBe(22222);
    expect(runNowPayload.job_parameters.model).toBe('openai/test_cat.cap_gateway.coding_codex');
    expect(JSON.parse(runNowPayload.job_parameters.arms)).toEqual([
      { name: 'codex-example', skills: 'skills/example-skill/v2' },
      {
        name: 'codex-next',
        model: 'openai/test_cat.cap_gateway.coding_codex_next',
        skills: 'skills/example-skill/v2',
      },
    ]);
  });

  it('SHOULD-FIX #4 (TOCTOU): global in-process confirm lock (409 across all jobs) and refuses post-started daily-cap or active-run races without calling run-now', async () => {
    // 1. Global in-process mutex rejects concurrent confirm across DIFFERENT jobs (regression + codex) with 409
    let releaseRunNow!: () => void;
    const runNowGate = new Promise<void>((resolve) => {
      releaseRunNow = resolve;
    });
    const hLock = startHarness({
      onRunNow: () => runNowGate,
    });
    const p1 = await hLock.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    const p2 = await hLock.request('POST', '/api/cc/actions/prepare', validLaunchBody({ job_key: 'cap_harbor_codex' }));
    const c1Promise = hLock.request('POST', '/api/cc/actions/confirm', { confirm_token: p1.body.confirm_token });
    // Wait a microtask so c1 enters confirmInFlight and pauses inside run-now
    await new Promise((r) => setTimeout(r, 10));
    const c2 = await hLock.request('POST', '/api/cc/actions/confirm', { confirm_token: p2.body.confirm_token });
    expect(c2.status).toBe(409);
    releaseRunNow();
    const c1 = await c1Promise;
    expect(c1.status).toBe(200);

    // 2. Post-'started' daily-cap race -> writes 'refused' with DAILY_CAP_RACE and NEVER calls run-now
    // prepare sees $0, confirm pre-insert sees $0, confirm post-insert sees $35 > $30 cap
    const hCapRace = startHarness({ dailySpentUsd: [0, 0, 35] });
    const pCap = await hCapRace.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pCap.status).toBe(200);
    const cCap = await hCapRace.request('POST', '/api/cc/actions/confirm', { confirm_token: pCap.body.confirm_token });
    expect(cCap.status).toBe(403);
    expect(hCapRace.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
    const capInserts = hCapRace.calls.oboSql.filter((c) => /INSERT\s+INTO/i.test(c.statement));
    expect(capInserts).toHaveLength(2);
    expect(capInserts[1].params.status).toBe('refused');
    expect(capInserts[1].params.error_code).toBe('DAILY_CAP_RACE');

    // 3. Post-'started' active-run race -> writes 'refused' with ACTIVE_RUN_RACE and NEVER calls run-now
    const hRunRace = startHarness({
      activeRuns: [[], [], [{ run_id: 777, state: { life_cycle_state: 'RUNNING' } }]],
    });
    const pRun = await hRunRace.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pRun.status).toBe(200);
    const cRun = await hRunRace.request('POST', '/api/cc/actions/confirm', { confirm_token: pRun.body.confirm_token });
    expect(cRun.status).toBe(409);
    expect(hRunRace.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
    const runInserts = hRunRace.calls.oboSql.filter((c) => /INSERT\s+INTO/i.test(c.statement));
    expect(runInserts).toHaveLength(2);
    expect(runInserts[1].params.status).toBe('refused');
    expect(runInserts[1].params.error_code).toBe('ACTIVE_RUN_RACE');
  });

  it('SHOULD-FIX #5 + J1: verifies jobs/get settings.name and run_as SP identity; refuses mismatch with 0 run-now calls', async () => {
    const hWrongName = startHarness({ jobGetNameOverride: 'cap-harbor-codex' });
    const res = await hWrongName.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toContain('Job identity mismatch');
    expect(hWrongName.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);

    const hHumanRunAs = startHarness({ jobGetRunAsSpOverride: 'human@example.com' });
    const resHuman = await hHumanRunAs.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(resHuman.status).toBe(409);
    expect(String(resHuman.body.error)).toContain('service_principal_name');
  });

  it('SHOULD-FIX #6 + V12: refuses fail-closed (503) when workspaceId is missing or empty on both prepare and confirm', async () => {
    for (const badWsId of [undefined, '']) {
      const store = new ActionConfirmStore();
      const hGood = startHarness({ confirmStore: store });
      const prepGood = await hGood.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(prepGood.status).toBe(200);

      const hMissingWs = startHarness({
        env: { ...TEST_ENV, workspaceId: badWsId },
        confirmStore: store,
      });
      const resPrep = await hMissingWs.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(resPrep.status).toBe(503);
      expect(String(resPrep.body.error)).toContain("The approver check couldn't run");
      expect(String(resPrep.body.nextAction)).toContain('CAP_WORKSPACE_ID');
      expect(String(resPrep.body.nextAction)).not.toContain('DATABRICKS_WORKSPACE_ID');

      const resConf = await hMissingWs.request('POST', '/api/cc/actions/confirm', {
        confirm_token: prepGood.body.confirm_token,
      });
      expect(resConf.status).toBe(503);
      expect(String(resConf.body.error)).toContain("The approver check couldn't run");
    }
  });

  it('SHOULD-FIX #7: params_summary excludes free-text reason/target_part and error_code uses fixed enum only', async () => {
    const { summary } = buildParamsSummary(
      {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        arms: [],
        attempts: 3,
        n_concurrent: 2,
        reason: 'SECRET_FREE_TEXT_REASON',
        target_part: 'SECRET_TARGET_PART',
      },
      2.63
    );
    expect(summary).not.toContain('SECRET_FREE_TEXT_REASON');
    expect(summary).not.toContain('SECRET_TARGET_PART');
    expect(summary).toContain('job=cap_harbor_regression');
    expect(summary).toContain('est_cost=$2.63');

    const hErr = startHarness({ runNowError: new Error('raw internal stack trace secret') });
    const prep = await hErr.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    const conf = await hErr.request('POST', '/api/cc/actions/confirm', { confirm_token: prep.body.confirm_token });
    expect(conf.status).toBe(502);
    const inserts = hErr.calls.oboSql.filter((c) => /INSERT\s+INTO/i.test(c.statement));
    expect(inserts[1].params.status).toBe('failed');
    expect(inserts[1].params.error_code).toBe('RUN_NOW_FAILED');
    expect(inserts[1].params.error_code).not.toContain('stack trace');
  });

  it('pins S3, S4, S5: fail-closed on daily-spend query error/empty/negative, and SQL uses SUM(COALESCE(..., :max_launch_usd)) on started rows only', async () => {
    // S3: SQL error -> refused (502), never 0
    const hSqlErr = startHarness({ selectError: new Error('warehouse offline') });
    const rErr = await hSqlErr.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(rErr.status).toBe(502);

    // S3: Empty SQL result -> refused (502), never 0
    const hEmpty = startHarness({ dailySpentRawCell: null });
    const rEmpty = await hEmpty.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(rEmpty.status).toBe(502);

    // S4: Negative sum -> refused (502)
    const hNeg = startHarness({ dailySpentUsd: -1 });
    const rNeg = await hNeg.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(rNeg.status).toBe(502);

    // S5: SQL uses SUM(GREATEST(COALESCE(estimated_cost_usd, CAST(:max_launch_usd AS DOUBLE)), 0)) and status = 'started', never MAX
    const spy = vi.fn((_sql: string, _params?: Record<string, string>) => Promise.resolve([['12.5']]));
    const spent = await queryDailySpendUsdObo(spy, 'test_cat.cap_obs.app_actions_v1', 15);
    expect(spent).toBe(12.5);
    const [sql, params] = spy.mock.calls[0];
    expect(sql).toContain('SUM(GREATEST(COALESCE(estimated_cost_usd, CAST(:max_launch_usd AS DOUBLE)), 0))');
    expect(sql).not.toContain('MAX(');
    expect(sql).toContain("status = 'started'");
    expect(sql).not.toContain("status = 'failed'");
    expect(params?.tbl).toBe('test_cat.cap_obs.app_actions_v1');
    expect(params?.max_launch_usd).toBe('15');
  });

  it('pins A2, O2, T3: active-run at confirm (409), spend re-check at confirm (403), and expired confirm token (410)', async () => {
    // A2: prepare sees 0 active runs; confirm sees active run -> 409, 0 run-now calls
    const hA2 = startHarness({ activeRuns: [[], [{ run_id: 888, state: { life_cycle_state: 'RUNNING' } }]] });
    const pA2 = await hA2.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pA2.status).toBe(200);
    const cA2 = await hA2.request('POST', '/api/cc/actions/confirm', { confirm_token: pA2.body.confirm_token });
    expect(cA2.status).toBe(409);
    expect(hA2.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);

    // O2: prepare sees $0 spent; confirm sees $28 spent (+ $2.63 > $30 cap) -> 403, 0 run-now calls
    const hO2 = startHarness({ dailySpentUsd: [0, 28] });
    const pO2 = await hO2.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pO2.status).toBe(200);
    const cO2 = await hO2.request('POST', '/api/cc/actions/confirm', { confirm_token: pO2.body.confirm_token });
    expect(cO2.status).toBe(403);
    expect(hO2.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);

    // T3: expired confirm token -> 410
    let nowMs = 1_700_000_000_000;
    const hT3 = startHarness({ now: () => nowMs });
    const pT3 = await hT3.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pT3.status).toBe(200);
    nowMs += 11 * 60 * 1000;
    const cT3 = await hT3.request('POST', '/api/cc/actions/confirm', { confirm_token: pT3.body.confirm_token });
    expect(cT3.status).toBe(410);
  });

  it('enforces CSRF header, single-use replay protection, user binding, and audit-before-launch', async () => {
    let currentUser = 'alice@example.com';
    const { app, routes } = createFakeApp();
    const store = new ActionConfirmStore();
    registerActionRoutes(app, async (_req, fn) => fn(), TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      confirmStore: store,
      oboRunSql: (sql) => {
        if (/current_user/i.test(sql)) return Promise.resolve([[currentUser]]);
        if (/is_account_group_member/i.test(sql)) return Promise.resolve([['true']]);
        if (/read_files\(/i.test(sql) && sql.includes('kill-switch.json')) {
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        }
        if (/FROM/i.test(sql)) return Promise.resolve([['0']]);
        return Promise.resolve([]);
      },
      oboApiCall: (_m, apiPath) => {
        if (apiPath.includes('workspace/export')) {
          return Promise.resolve(
            encodeJsonB64({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) })
          );
        }
        return Promise.resolve({});
      },
      spApiCall: (_m, apiPath) => {
        if (apiPath.includes('jobs/list')) {
          return Promise.resolve({ jobs: [{ job_id: 11111, settings: { name: 'cap-harbor-regression' } }] });
        }
        if (apiPath.includes('jobs/get')) {
          return Promise.resolve({
            job_id: 11111,
            settings: {
              name: 'cap-harbor-regression',
              run_as: { service_principal_name: EVAL_APP_ID },
            },
          });
        }
        if (apiPath.includes('runs/list')) return Promise.resolve({ runs: [] });
        if (apiPath.includes('run-now')) return Promise.resolve({ run_id: 42 });
        return Promise.resolve({ Resources: [] });
      },
    });

    const noCsrf = await invokeRoute(routes, 'POST', '/api/cc/actions/prepare', validLaunchBody(), {
      'Content-Type': 'application/json',
    });
    expect(noCsrf.status).toBe(400);

    const prepRes = await invokeRoute(routes, 'POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(prepRes.status).toBe(200);
    const token = prepRes.body.confirm_token as string;

    currentUser = 'bob@example.com';
    const bobRes = await invokeRoute(routes, 'POST', '/api/cc/actions/confirm', {
      confirm_token: token,
      acknowledge_unknown_cost: true,
    });
    expect(bobRes.status).toBe(403);

    currentUser = 'alice@example.com';
    const okRes = await invokeRoute(routes, 'POST', '/api/cc/actions/confirm', {
      confirm_token: token,
      acknowledge_unknown_cost: true,
    });
    expect(okRes.status).toBe(200);

    const replayRes = await invokeRoute(routes, 'POST', '/api/cc/actions/confirm', {
      confirm_token: token,
      acknowledge_unknown_cost: true,
    });
    expect(replayRes.status).toBe(409);

    // Audit insert failure refuses launch with ZERO run-now calls
    const missingTableErr = Object.assign(new Error('TABLE_OR_VIEW_NOT_FOUND: app_actions_v1'), {
      errorCode: 'TABLE_OR_VIEW_NOT_FOUND',
    });
    const hMissing = startHarness({ insertError: missingTableErr });
    const prep1 = await hMissing.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    const conf1 = await hMissing.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prep1.body.confirm_token,
    });
    expect(conf1.status).toBe(503);
    expect(hMissing.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
  });

  it('FIX 1: OBO is_account_group_member check (false -> 403, NULL/SQL error -> 503, SP UUID -> 403, exact :group bound)', async () => {
    // 1. Non-member (false) -> 403 with plain "not a member of the approvers group" message
    const hNonMember = startHarness({ isAccountGroupMemberRaw: 'false' });
    const nonMemberRes = await hNonMember.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(nonMemberRes.status).toBe(403);
    expect(nonMemberRes.body.error).toBe('You are not a member of the approvers group for this environment.');

    // Boolean false also refused cleanly
    const hBoolFalse = startHarness({ isAccountGroupMemberRaw: false });
    expect((await hBoolFalse.request('POST', '/api/cc/actions/prepare', validLaunchBody())).status).toBe(403);

    // 2. NULL -> 503 with "The approver check couldn't run" (never "not a member")
    const hNull = startHarness({ isAccountGroupMemberRaw: null });
    const nullRes = await hNull.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(nullRes.status).toBe(503);
    expect(String(nullRes.body.error)).toContain("The approver check couldn't run");
    expect(String(nullRes.body.error)).not.toContain('not a member');

    // Empty rows -> 503
    const hEmpty = startHarness({ isAccountGroupMemberRaw: '__EMPTY__' });
    const emptyRes = await hEmpty.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(emptyRes.status).toBe(503);
    expect(String(emptyRes.body.error)).toContain("The approver check couldn't run");

    // 3. SQL error -> 503 with "The approver check couldn't run (<reason>)"
    const hSqlErr = startHarness({ isAccountGroupMemberError: new Error('warehouse unavailable') });
    const sqlErrRes = await hSqlErr.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(sqlErrRes.status).toBe(503);
    expect(String(sqlErrRes.body.error)).toBe("The approver check couldn't run (warehouse unavailable).");

    // 4. SP application-id UUID from current_user() -> 403 human-only refusal
    const hSpUuid = startHarness({ oboUser: '11111111-2222-3333-4444-555555555555' });
    const spUuidRes = await hSpUuid.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(spUuidRes.status).toBe(403);
    expect(String(spUuidRes.body.error)).toContain('Service principals cannot launch evals');

    // 5. Exact bound :group parameter = cap-approvers-<workspaceId>-<target> and zero SCIM calls
    const hOk = startHarness({
      env: { ...TEST_ENV, workspaceId: '7474655965767547', target: 'prod' },
    });
    const okRes = await hOk.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(okRes.status).toBe(200);
    const groupCheck = hOk.calls.oboSql.find((c) => /is_account_group_member/i.test(c.statement));
    expect(groupCheck).toBeDefined();
    expect(groupCheck?.insideAsUser).toBe(true);
    expect(groupCheck?.params).toEqual({ group: 'cap-approvers-7474655965767547-prod' });
    expect(hOk.calls.spApi.filter((c) => c.path.includes('/scim/'))).toHaveLength(0);

    // 6. Request cannot influence :group parameter (forbidden/unknown fields rejected, :group comes only from KitEnv)
    const badReq = await hOk.request('POST', '/api/cc/actions/prepare', {
      ...validLaunchBody(),
      group: 'cap-approvers-evil-prod',
    });
    expect(badReq.status).toBe(400);
  });

  it('FIX 2: normalizes real UC model destinations (system.ai.databricks-*) via lookupPrice for current and candidate arms', async () => {
    const hReg = startHarness({ modelDestination: 'system.ai.databricks-claude-sonnet-5-5' });
    const prepReg = await hReg.request('POST', '/api/cc/actions/prepare', validLaunchBody({ attempts: 5 }));
    expect(prepReg.status).toBe(200);
    const cardReg = prepReg.body.card as Record<string, unknown>;
    expect(cardReg.estimated_cost_usd).toBe(4.39);
    expect(cardReg.requires_unknown_cost_ack).toBe(false);

    const hCodex = startHarness({ modelDestination: 'models/system.ai.databricks-gpt-6-1-sol' });
    const prepCodex = await hCodex.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ job_key: 'cap_harbor_codex', attempts: 5 })
    );
    expect(prepCodex.status).toBe(200);
    const cardCodex = prepCodex.body.card as Record<string, unknown>;
    // C3: Codex 10 tasks * 5 attempts * ((40000*2.7432 + 106500*0.1083 + 4500*12.1777)/1e6) = $8.80
    expect(cardCodex.estimated_cost_usd).toBe(8.8);
  });

  it('FIX 5: validateSuitePath matches broker-suite-cases.json and lookupShippedSuiteTaskCount pins real calibrated/smoke counts', () => {
    const suiteCases = JSON.parse(fs.readFileSync(BROKER_SUITE_FIXTURE, 'utf8')) as {
      cases: Array<{ id: string; suite: string; valid: boolean }>;
    };
    for (const c of suiteCases.cases) {
      if (c.valid) {
        expect(validateSuitePath(c.suite)).toBe(c.suite);
      } else {
        expect(() => validateSuitePath(c.suite)).toThrow();
      }
    }

    expect(lookupShippedSuiteTaskCount('suites/calibrated.yaml', fs.readFileSync(REAL_CALIBRATED_YAML))).toBe(10);
    expect(lookupShippedSuiteTaskCount('suites/smoke.yaml', fs.readFileSync(REAL_SMOKE_YAML))).toBe(1);
    expect(lookupShippedSuiteTaskCount('suites/calibrated.yaml', null)).toBeNull();
    expect(lookupShippedSuiteTaskCount('suites/calibrated.yaml', undefined)).toBeNull();
  });

  it('FIX 6 + J1 + J5: enforces exact evalAppId pin, rejects duplicate jobs/list (409), and catches confirm-time jobs/get mutation', async () => {
    // Unset evalAppId -> 409
    const hNoAppId = startHarness({ env: { ...TEST_ENV, evalAppId: '' } });
    expect((await hNoAppId.request('POST', '/api/cc/actions/prepare', validLaunchBody())).status).toBe(409);

    // J1: two same-name jobs from jobs/list -> 409
    const hDupJobs = startHarness({
      jobsListOverride: [
        { job_id: 11111, settings: { name: 'cap-harbor-regression' } },
        { job_id: 11112, settings: { name: 'cap-harbor-regression' } },
      ],
    });
    expect((await hDupJobs.request('POST', '/api/cc/actions/prepare', validLaunchBody())).status).toBe(409);

    // J5: jobs/get mutates run_as between prepare and confirm -> 409, 0 run-now calls
    const hMutateSp = startHarness({ jobGetRunAsSpOverride: [EVAL_APP_ID, '99999999-9999-9999-9999-999999999999'] });
    const pSp = await hMutateSp.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pSp.status).toBe(200);
    const cSp = await hMutateSp.request('POST', '/api/cc/actions/confirm', { confirm_token: pSp.body.confirm_token });
    expect(cSp.status).toBe(409);
    expect(hMutateSp.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);

    // J5: jobs/get mutates name between prepare and confirm -> 409, 0 run-now calls
    const hMutateName = startHarness({ jobGetNameOverride: ['cap-harbor-regression', 'cap-harbor-codex'] });
    const pName = await hMutateName.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pName.status).toBe(200);
    const cName = await hMutateName.request('POST', '/api/cc/actions/confirm', {
      confirm_token: pName.body.confirm_token,
    });
    expect(cName.status).toBe(409);
    expect(hMutateName.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
  });

  it('FIX 8: kills C7 (2-arm candidate cost), P1 (..), A3 (arm regex), G2/G3 (status & confirm caps), and P4 (unknown action)', async () => {
    // C7: 2-arm regression includes candidate arm cost (2 * $4.39 = $8.78)
    const hTwoArm = startHarness();
    const prepTwo = await hTwoArm.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ attempts: 5, arms: [{ name: 'v2', skills: 'skills/a/v2' }] })
    );
    expect(prepTwo.status).toBe(200);
    expect((prepTwo.body.card as Record<string, unknown>).estimated_cost_usd).toBe(8.77);

    // P1 (..), A3 (v1 arm regex), P4 (second unknown action) -> 400
    for (const bad of [
      validLaunchBody({ suite: 'suites/../secret.yaml' }),
      validLaunchBody({ arms: [{ name: '1abc' }] }),
      validLaunchBody({ arms: [{ name: 'a_b' }] }),
      { action_name: 'delete_eval_run', params: validLaunchBody().params },
    ]) {
      expect((await hTwoArm.request('POST', '/api/cc/actions/prepare', bad)).status).toBe(400);
    }

    // G2: getStatus surfaces invalid cap problem
    const hBadCap = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '0', dailyUsdCapRaw: '30' }),
    });
    const st = await hBadCap.request('GET', '/api/cc/actions/status', undefined, {});
    expect(st.status).toBe(200);
    expect(st.body.maxLaunchUsd).toBeNull();
    expect(String(st.body.problem)).toContain('CAP_MAX_LAUNCH_USD');

    // G3: allowEvalLaunchRaw flipped to false before confirm -> 403
    let allow = 'true';
    const hToggle = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: allow, maxLaunchUsdRaw: '15', dailyUsdCapRaw: '30' }),
    });
    const pToggle = await hToggle.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pToggle.status).toBe(200);
    allow = 'false';
    const cToggle = await hToggle.request('POST', '/api/cc/actions/confirm', {
      confirm_token: pToggle.body.confirm_token,
    });
    expect(cToggle.status).toBe(403);
  });

  it('v4 + v6: pins all 12 shipped repo suites end-to-end and kills P4, G1b, L1b, N2, and G7 survivors', async () => {
    // 1. Every real shipped suite YAML file under evals/harbor/suites and evals/kit-tests/suites resolves to exact count
    const expectedRealCounts: Record<string, number> = {
      'evals/harbor/suites/calibrated.yaml': 10,
      'evals/harbor/suites/smoke.yaml': 1,
      'evals/kit-tests/suites/ablation.yaml': 2,
      'evals/kit-tests/suites/cap-kit.yaml': 15,
      'evals/kit-tests/suites/components/mcp-sql.yaml': 2,
      'evals/kit-tests/suites/components/release-notes.yaml': 3,
      'evals/kit-tests/suites/customer-features.yaml': 5,
      'evals/kit-tests/suites/customer.yaml': 21,
      'evals/kit-tests/suites/regression.yaml': 4,
      'evals/kit-tests/suites/spikes/simulated-user.yaml': 1,
      'evals/kit-tests/suites/validation/canary.yaml': 3,
      'evals/kit-tests/suites/validation/planted.yaml': 1,
    };
    const walkSuiteYamls = (rootDir: string, prefix: string): string[] => {
      if (!fs.existsSync(rootDir)) return [];
      const found: string[] = [];
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        const rel = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
          found.push(...walkSuiteYamls(path.join(rootDir, entry.name), rel));
        } else if (
          entry.name.endsWith('.yaml') &&
          !entry.name.endsWith('.profile.yaml') &&
          entry.name !== 'prices.yaml'
        ) {
          found.push(rel);
        }
      }
      return found;
    };
    const discoveredSuites = [
      ...walkSuiteYamls(path.join(REPO_ROOT, 'evals/harbor/suites'), 'evals/harbor/suites'),
      ...walkSuiteYamls(path.join(REPO_ROOT, 'evals/kit-tests/suites'), 'evals/kit-tests/suites'),
    ];
    expect(discoveredSuites.sort()).toEqual(Object.keys(expectedRealCounts).sort());
    expect(Object.keys(SHIPPED_SUITE_COUNTS).sort()).toEqual(Object.keys(expectedRealCounts).sort());

    const hSuites = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '100' }),
    });
    const perTrialSonnet = (7_500 * 4.2965 + 118_700 * 0.119 + 3_800 * 10.8822) / 1_000_000;
    for (const rel of discoveredSuites) {
      const suiteParam = path.posix.relative('evals/harbor', rel);
      const rawBytes = fs.readFileSync(path.join(REPO_ROOT, rel));
      expect(lookupShippedSuiteTaskCount(suiteParam, rawBytes)).toBe(expectedRealCounts[rel]);

      const prepSuite = await hSuites.request(
        'POST',
        '/api/cc/actions/prepare',
        validLaunchBody({ suite: suiteParam, attempts: 1 })
      );
      expect(prepSuite.status).toBe(200);
      const cardSuite = prepSuite.body.card as Record<string, unknown>;
      const expectedUsd = Math.round(perTrialSonnet * expectedRealCounts[rel] * 100) / 100;
      expect(cardSuite.estimated_cost_usd).toBe(expectedUsd);
      expect(cardSuite.requires_unknown_cost_ack).toBe(false);
    }

    // 6. P4: ALLOWED_APP_ACTIONS exact enum
    expect(ALLOWED_APP_ACTIONS).toEqual(['launch_eval_run', 'launch_known_answer']);

    // 7. G1b: approver revoked between prepare and confirm -> 403 and 0 run-now calls
    let isMember = 'true';
    const { app: g1bApp, routes: g1bRoutes } = createFakeApp();
    registerActionRoutes(g1bApp, async (_req, fn) => fn(), TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      confirmStore: new ActionConfirmStore(),
      oboRunSql: (sql) => {
        if (/current_user/i.test(sql)) return Promise.resolve([['approver@example.com']]);
        if (/is_account_group_member/i.test(sql)) return Promise.resolve([[isMember]]);
        if (/read_files\(/i.test(sql) && sql.includes('kill-switch.json')) {
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        }
        if (/FROM/i.test(sql)) return Promise.resolve([['0']]);
        return Promise.resolve([]);
      },
      oboApiCall: (_m, apiPath) => {
        if (apiPath.includes('workspace/export')) {
          return Promise.resolve(
            encodeJsonB64({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) })
          );
        }
        return Promise.resolve({});
      },
      spApiCall: (_m, apiPath) => {
        if (apiPath.includes('jobs/list')) {
          return Promise.resolve({ jobs: [{ job_id: 11111, settings: { name: 'cap-harbor-regression' } }] });
        }
        if (apiPath.includes('jobs/get')) {
          return Promise.resolve({
            job_id: 11111,
            settings: { name: 'cap-harbor-regression', run_as: { service_principal_name: EVAL_APP_ID } },
          });
        }
        if (apiPath.includes('runs/list')) return Promise.resolve({ runs: [] });
        if (apiPath.includes('run-now')) throw new Error('run-now must NOT be called when G1b revokes approver');
        return Promise.resolve({});
      },
    });
    const pG1b = await invokeRoute(g1bRoutes, 'POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(pG1b.status).toBe(200);
    isMember = 'false';
    const cG1b = await invokeRoute(g1bRoutes, 'POST', '/api/cc/actions/confirm', {
      confirm_token: pG1b.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(cG1b.status).toBe(403);
    expect(String(cG1b.body.error)).toContain('not a member of the approvers group');

    // 8. L1b: lock released after failed confirm so a subsequent valid confirm succeeds
    let shouldFailRunNow = true;
    const { app: l1bApp, routes: l1bRoutes } = createFakeApp();
    registerActionRoutes(l1bApp, async (_req, fn) => fn(), TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      confirmStore: new ActionConfirmStore(),
      oboRunSql: (sql) => {
        if (/current_user/i.test(sql)) return Promise.resolve([['approver@example.com']]);
        if (/is_account_group_member/i.test(sql)) return Promise.resolve([['true']]);
        if (/read_files\(/i.test(sql) && sql.includes('kill-switch.json')) {
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        }
        if (/FROM/i.test(sql)) return Promise.resolve([['0']]);
        return Promise.resolve([]);
      },
      oboApiCall: (_m, apiPath) => {
        if (apiPath.includes('workspace/export')) {
          return Promise.resolve(
            encodeJsonB64({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) })
          );
        }
        return Promise.resolve({});
      },
      spApiCall: (_m, apiPath) => {
        if (apiPath.includes('jobs/list')) {
          return Promise.resolve({ jobs: [{ job_id: 11111, settings: { name: 'cap-harbor-regression' } }] });
        }
        if (apiPath.includes('jobs/get')) {
          return Promise.resolve({
            job_id: 11111,
            settings: { name: 'cap-harbor-regression', run_as: { service_principal_name: EVAL_APP_ID } },
          });
        }
        if (apiPath.includes('runs/list')) return Promise.resolve({ runs: [] });
        if (apiPath.includes('run-now')) {
          if (shouldFailRunNow) return Promise.reject(new Error('transient jobs/run-now error'));
          return Promise.resolve({ run_id: 555666 });
        }
        return Promise.resolve({});
      },
    });
    const pL1b1 = await invokeRoute(l1bRoutes, 'POST', '/api/cc/actions/prepare', validLaunchBody());
    const pL1b2 = await invokeRoute(l1bRoutes, 'POST', '/api/cc/actions/prepare', validLaunchBody());
    const cL1b1 = await invokeRoute(l1bRoutes, 'POST', '/api/cc/actions/confirm', {
      confirm_token: pL1b1.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(cL1b1.status).toBe(502);
    shouldFailRunNow = false;
    const cL1b2 = await invokeRoute(l1bRoutes, 'POST', '/api/cc/actions/confirm', {
      confirm_token: pL1b2.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(cL1b2.status).toBe(200);
    expect(cL1b2.body.run_id).toBe('555666');

    // 9. N2: candidate arm with system.ai.databricks-<m> destination uses lookupPrice normalization (exact > 0, not unknown)
    const { app: n2App, routes: n2Routes } = createFakeApp();
    registerActionRoutes(n2App, async (_req, fn) => fn(), TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      confirmStore: new ActionConfirmStore(),
      oboRunSql: (sql) => {
        if (/current_user/i.test(sql)) return Promise.resolve([['approver@example.com']]);
        if (/is_account_group_member/i.test(sql)) return Promise.resolve([['true']]);
        if (/read_files\(/i.test(sql) && sql.includes('prices.yaml')) return Promise.resolve([[DEFAULT_PRICES_YAML]]);
        if (/read_files\(/i.test(sql) && sql.includes('kill-switch.json')) {
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        }
        if (/read_files\(/i.test(sql) && sql.includes('coding-agent-config.json')) {
          return Promise.resolve([
            [
              JSON.stringify({
                default_agent: 'CODING_AGENT_CLAUDE_CODE',
                enabled_agents: [
                  {
                    agent: 'CODING_AGENT_CLAUDE_CODE',
                    config: {
                      models: {
                        model_services: ['test_cat.cap_gateway.coding_default', 'test_cat.cap_gateway.coding_codex'],
                      },
                    },
                  },
                ],
              }),
            ],
          ]);
        }
        if (/FROM/i.test(sql)) return Promise.resolve([['0']]);
        return Promise.resolve([]);
      },
      oboApiCall: (_m, apiPath) => {
        if (apiPath.includes('workspace/export')) {
          return Promise.resolve(
            encodeJsonB64({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) })
          );
        }
        return Promise.resolve({});
      },
      spApiCall: (_m, apiPath) => {
        if (apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
          const dest = apiPath.includes('coding_codex')
            ? 'system.ai.databricks-gpt-6-1-sol'
            : 'models/claude-sonnet-5-5';
          return Promise.resolve({ config: { routing: { destinations: [{ name: dest }] } } });
        }
        if (apiPath.includes('jobs/list')) {
          return Promise.resolve({ jobs: [{ job_id: 11111, settings: { name: 'cap-harbor-regression' } }] });
        }
        if (apiPath.includes('jobs/get')) {
          return Promise.resolve({
            job_id: 11111,
            settings: { name: 'cap-harbor-regression', run_as: { service_principal_name: EVAL_APP_ID } },
          });
        }
        if (apiPath.includes('runs/list')) return Promise.resolve({ runs: [] });
        return Promise.resolve({});
      },
    });
    const prepN2 = await invokeRoute(
      n2Routes,
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        attempts: 5,
        arms: [{ name: 'codex', model: 'anthropic/test_cat.cap_gateway.coding_codex' }],
      })
    );
    expect(prepN2.status).toBe(200);
    const cardN2 = prepN2.body.card as Record<string, unknown>;
    expect(cardN2.requires_unknown_cost_ack).toBe(false);
    // current ($4.3851) + candidate system.ai.databricks-gpt-6-1-sol ($3.9852) = $8.37
    expect(cardN2.estimated_cost_usd).toBe(8.37);

    // 10. G7: non-boolean results from is_account_group_member return 503 "couldn't run", NOT 403
    for (const nonBool of ['maybe', 123, {}]) {
      const hG7 = startHarness({ isAccountGroupMemberRaw: nonBool });
      const resG7 = await hG7.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(resG7.status).toBe(503);
      expect(String(resG7.body.error)).toContain("The approver check couldn't run");
    }
  });

  it('v6: content-hash lookup returns null ($25 + unshipped-suite card copy) for 1-byte edits, own-work suites, missing files, and v5-probe block.yaml/quote.yaml', async () => {
    const caps25 = () => ({
      allowEvalLaunchRaw: 'true',
      maxLaunchUsdRaw: '25',
      dailyUsdCapRaw: '30',
    });
    const expectedUnshippedWarning =
      "Cost unknown (this suite isn't one the release ships): counted as $25. With the daily cap that allows 1 launch per 24 hours; a launch that fails to start still counts (refusals before the 'started' row are free); the real cost can be higher.";

    // 1. 1-byte edit to EVERY shipped suite returns null
    for (const rel of Object.keys(SHIPPED_SUITE_COUNTS)) {
      const suiteParam = path.posix.relative('evals/harbor', rel);
      const orig = fs.readFileSync(path.join(REPO_ROOT, rel));
      expect(lookupShippedSuiteTaskCount(suiteParam, orig)).toBe(SHIPPED_SUITE_COUNTS[rel].taskCount);

      const appended = Buffer.concat([orig, Buffer.from('\n', 'utf8')]);
      expect(lookupShippedSuiteTaskCount(suiteParam, appended)).toBeNull();

      const flipped = Buffer.from(orig);
      flipped[0] ^= 0x01;
      expect(lookupShippedSuiteTaskCount(suiteParam, flipped)).toBeNull();

      const truncated = orig.subarray(0, orig.length - 1);
      expect(lookupShippedSuiteTaskCount(suiteParam, truncated)).toBeNull();
    }

    // 2. Cross-path swap & non-shortest path return null even when bytes match another shipped suite
    const calibratedBytes = fs.readFileSync(REAL_CALIBRATED_YAML);
    expect(lookupShippedSuiteTaskCount('suites/smoke.yaml', calibratedBytes)).toBeNull();
    expect(lookupShippedSuiteTaskCount('./suites/calibrated.yaml', calibratedBytes)).toBeNull();
    expect(lookupShippedSuiteTaskCount('envs/dev/suites/copied.yaml', calibratedBytes)).toBeNull();

    // 3. Own-work suite -> null, counted as $25, exact unshipped-suite card copy
    const hOwn = startHarness({ actionsEnv: caps25, dailySpentUsd: 0 });
    const prepOwn = await hOwn.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ suite: 'envs/dev/suites/own-work.yaml' })
    );
    expect(prepOwn.status).toBe(200);
    const cardOwn = prepOwn.body.card as Record<string, unknown>;
    expect(cardOwn.estimated_cost_usd).toBeNull();
    expect(cardOwn.requires_unknown_cost_ack).toBe(true);
    expect(cardOwn.unknown_cost_warning).toBe(expectedUnshippedWarning);

    // Own-work suite counts as $25 against $30 daily cap (10 + 25 = 35 > 30 -> 403)
    const hOwnCap = startHarness({ actionsEnv: caps25, dailySpentUsd: 10 });
    const overOwn = await hOwnCap.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ suite: 'envs/dev/suites/own-work.yaml' })
    );
    expect(overOwn.status).toBe(403);
    expect(String(overOwn.body.error)).toContain('counted as $25.00');

    // 4. Reviewer's v5-probe attack files (block.yaml with |2 block scalar, quote.yaml with multiline "..." scalar) -> null
    const blockYaml = [
      'datasets:',
      '  - name: terminal-bench',
      '    version: "2.0"',
      '    override_cpus: |2',
      '      task_names:',
      '        - regex-log',
      '',
    ].join('\n');
    const quoteYaml = [
      'datasets:',
      '  - name: terminal-bench',
      '    version: "2.0"',
      '    override_cpus: "1',
      '    task_names:',
      '      - regex-log',
      '    n_concurrent_trials: 2"',
      '',
    ].join('\n');

    expect(lookupShippedSuiteTaskCount('suites/calibrated.yaml', blockYaml)).toBeNull();
    expect(lookupShippedSuiteTaskCount('suites/calibrated.yaml', quoteYaml)).toBeNull();
    expect(lookupShippedSuiteTaskCount('envs/dev/suites/block.yaml', blockYaml)).toBeNull();
    expect(lookupShippedSuiteTaskCount('envs/dev/suites/quote.yaml', quoteYaml)).toBeNull();

    // 5. End-to-end prepare against a temporary repoRoot: 1-byte edit, missing file, unreadable file, block.yaml, quote.yaml -> null + $25 copy
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-v6-'));
    try {
      // 5a. Missing file in repoRoot -> null
      const hMissing = startHarness({ actionsEnv: caps25, repoRoot: tmpRoot });
      const prepMissing = await hMissing.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(prepMissing.status).toBe(200);
      expect((prepMissing.body.card as Record<string, unknown>).estimated_cost_usd).toBeNull();
      expect((prepMissing.body.card as Record<string, unknown>).unknown_cost_warning).toBe(expectedUnshippedWarning);

      // 5b. 1-byte edit to suites/calibrated.yaml on disk -> null
      const tmpCalibrated = path.join(tmpRoot, 'evals/harbor/suites/calibrated.yaml');
      fs.mkdirSync(path.dirname(tmpCalibrated), { recursive: true });
      fs.writeFileSync(tmpCalibrated, Buffer.concat([calibratedBytes, Buffer.from(' ', 'utf8')]));
      const hEdited = startHarness({ actionsEnv: caps25, repoRoot: tmpRoot });
      const prepEdited = await hEdited.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(prepEdited.status).toBe(200);
      expect((prepEdited.body.card as Record<string, unknown>).estimated_cost_usd).toBeNull();
      expect((prepEdited.body.card as Record<string, unknown>).unknown_cost_warning).toBe(expectedUnshippedWarning);

      // 5c. block.yaml & quote.yaml on disk at suites/calibrated.yaml -> null
      for (const attackContent of [blockYaml, quoteYaml]) {
        fs.writeFileSync(tmpCalibrated, attackContent, 'utf8');
        const hAttack = startHarness({ actionsEnv: caps25, repoRoot: tmpRoot });
        const prepAttack = await hAttack.request('POST', '/api/cc/actions/prepare', validLaunchBody());
        expect(prepAttack.status).toBe(200);
        expect((prepAttack.body.card as Record<string, unknown>).estimated_cost_usd).toBeNull();
        expect((prepAttack.body.card as Record<string, unknown>).unknown_cost_warning).toBe(expectedUnshippedWarning);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 5d. Unreadable file (readSuiteBytes throws) -> null
    const hUnreadable = startHarness({
      actionsEnv: caps25,
      readSuiteBytes: () => {
        throw new Error('EACCES: permission denied');
      },
    });
    const prepUnreadable = await hUnreadable.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(prepUnreadable.status).toBe(200);
    expect((prepUnreadable.body.card as Record<string, unknown>).estimated_cost_usd).toBeNull();
    expect((prepUnreadable.body.card as Record<string, unknown>).unknown_cost_warning).toBe(expectedUnshippedWarning);

    // 6. Packaged release container (repoRoot: null) resolves shipped suite to exact count and own-work suite to null
    const hPackaged = startHarness({ actionsEnv: caps25, repoRoot: null });
    const prepPkgShipped = await hPackaged.request('POST', '/api/cc/actions/prepare', validLaunchBody({ attempts: 5 }));
    expect(prepPkgShipped.status).toBe(200);
    expect((prepPkgShipped.body.card as Record<string, unknown>).estimated_cost_usd).toBe(4.39);

    const prepPkgOwn = await hPackaged.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ suite: 'envs/dev/suites/own.yaml' })
    );
    expect(prepPkgOwn.status).toBe(200);
    expect((prepPkgOwn.body.card as Record<string, unknown>).estimated_cost_usd).toBeNull();
    expect((prepPkgOwn.body.card as Record<string, unknown>).unknown_cost_warning).toBe(expectedUnshippedWarning);
  });

  it('resolveSuiteTaskCount without a checkout prices only standard release suites by path', async () => {
    for (const [shippedPath, entry] of Object.entries(SHIPPED_SUITE_COUNTS)) {
      const harborRel = path.posix.relative('evals/harbor', shippedPath);
      const expected = shippedPath.startsWith('evals/kit-tests/') ? null : entry.taskCount;
      await expect(resolveSuiteTaskCount(harborRel, { repoRoot: null })).resolves.toBe(expected);
    }
    for (const otherPath of [
      'envs/prod/suites/custom.yaml',
      'suites/nonexistent.yaml',
      'suites/../suites/calibrated.yaml',
      '../evals/harbor/suites/calibrated.yaml',
      '/evals/harbor/suites/calibrated.yaml',
      'evals/harbor/suites/calibrated.yaml',
      'calibrated.yaml',
    ]) {
      await expect(resolveSuiteTaskCount(otherPath, { repoRoot: null })).resolves.toBeNull();
    }
  });

  it('buildParamsSummary names both current params.model and effective candidate arm_model for skill and model candidates', () => {
    const skillRun = buildParamsSummary(
      {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        model: 'anthropic/my_cat.cap_gateway.coding_opus',
        arms: [{ name: 'cand-release-notes', skills: 'skills/release-notes/v2' }],
        attempts: 5,
        n_concurrent: 4,
      },
      12.2
    );
    expect(skillRun.summary).toContain('model=anthropic/my_cat.cap_gateway.coding_opus');
    expect(skillRun.summary).toContain('arm_model=anthropic/my_cat.cap_gateway.coding_opus');
    expect(skillRun.summary).toContain('arm_skills=skills/release-notes/v2');

    const modelSwap = buildParamsSummary(
      {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        model: 'anthropic/my_cat.cap_gateway.coding_opus',
        arms: [{ name: 'cand-sonnet-next', model: 'anthropic/my_cat.cap_gateway.coding_sonnet_next' }],
        attempts: 5,
        n_concurrent: 4,
      },
      9.5
    );
    expect(modelSwap.summary).toContain('model=anthropic/my_cat.cap_gateway.coding_opus');
    expect(modelSwap.summary).toContain('arm_model=anthropic/my_cat.cap_gateway.coding_sonnet_next');
  });

  it('Q-3: refuses an unlisted current-arm model (400), accepts an offered model (200), and fails closed (409) when coding-agent-config.json is unreadable', async () => {
    const appliedCfg = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: {
              model_services: ['test_cat.cap_gateway.coding_default', 'test_cat.cap_gateway.coding_opus'],
            },
            default_models: {
              default_model: 'test_cat.cap_gateway.coding_opus',
            },
          },
        },
      ],
    });

    // 1. Offered current-arm model succeeds (200)
    const okHarness = startHarness({ codingAgentConfigJson: appliedCfg });
    const okRes = await okHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ model: 'anthropic/test_cat.cap_gateway.coding_opus' })
    );
    expect(okRes.status).toBe(200);
    expect(typeof okRes.body.confirm_token).toBe('string');

    // 2. Installed but unlisted current-arm model is refused (400) because it would silently run coding_default
    const unlistedHarness = startHarness({ codingAgentConfigJson: appliedCfg });
    const unlistedRes = await unlistedHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ model: 'anthropic/test_cat.cap_gateway.coding_fast' })
    );
    expect(unlistedRes.status).toBe(400);
    expect(String(unlistedRes.body.error)).toContain('not offered by CODING_AGENT_CLAUDE_CODE');
    expect(String(unlistedRes.body.error)).toContain('coding-agent-config.json');
    expect(String(unlistedRes.body.nextAction)).toContain('test_cat.cap_gateway.coding_opus');

    // 3. Missing applied coding-agent-config.json fails closed (409) when explicit model is passed
    const missingCfgHarness = startHarness({ codingAgentConfigJson: null });
    const missingRes = await missingCfgHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ model: 'anthropic/test_cat.cap_gateway.coding_opus' })
    );
    expect(missingRes.status).toBe(409);
    expect(String(missingRes.body.error)).toContain('coding-agent-config.json could not be read');

    // 4. N3: Missing or unreadable install record inputs digest fails closed (409)
    const missingDigestHarness = startHarness({ codingAgentConfigJson: appliedCfg, inputsDigest: null });
    const missingDigestRes = await missingDigestHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ model: 'anthropic/test_cat.cap_gateway.coding_opus' })
    );
    expect(missingDigestRes.status).toBe(409);
    expect(String(missingDigestRes.body.error)).toContain('install record inputs digest unavailable');

    const unreadableRecHarness = startHarness({
      codingAgentConfigJson: appliedCfg,
      installRecordError: Object.assign(new Error('PERMISSION_DENIED'), { errorCode: 'PERMISSION_DENIED' }),
    });
    const unreadableRecRes = await unreadableRecHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ model: 'anthropic/test_cat.cap_gateway.coding_opus' })
    );
    expect(unreadableRecRes.status).toBe(409);
    expect(String(unreadableRecRes.body.error)).toContain('install record inputs digest unavailable');

    // 5. Candidate arm model (18:36Z / E11): listed candidate is accepted (200) with no trial-only note;
    //    unlisted installed candidate is ALSO accepted (200) and carries the exact trial-only confirm-card notice.
    const candOkHarness = startHarness({ codingAgentConfigJson: appliedCfg });
    const candOkRes = await candOkHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'cand-opus', model: 'anthropic/test_cat.cap_gateway.coding_opus' }],
      })
    );
    expect(candOkRes.status).toBe(200);
    expect((candOkRes.body.card as Record<string, unknown>).trial_only_model_notes).toBeUndefined();

    const candUnlistedHarness = startHarness({ codingAgentConfigJson: appliedCfg });
    const candUnlistedRes = await candUnlistedHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'cand-fast', model: 'anthropic/test_cat.cap_gateway.coding_fast' }],
      })
    );
    expect(candUnlistedRes.status).toBe(200);
    expect((candUnlistedRes.body.card as Record<string, unknown>).trial_only_model_notes).toEqual([
      "test_cat.cap_gateway.coding_fast isn't on Claude Code's model list. This run lists it for the eval trials only; developers won't see it until a change set adds it.",
    ]);

    // Unreadable applied coding-agent-config.json fails closed (409) for a candidate arm too (0 run-now calls)
    const candNoCfgHarness = startHarness({ codingAgentConfigJson: null });
    const candNoCfgRes = await candNoCfgHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'cand-fast', model: 'anthropic/test_cat.cap_gateway.coding_fast' }],
      })
    );
    expect(candNoCfgRes.status).toBe(409);
    expect(String(candNoCfgRes.body.error)).toContain('coding-agent-config.json could not be read');
    expect(candNoCfgHarness.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);

    // C2: candidate listed by short name (not FQN) in applied coding-agent-config.json gets NO trial-only note
    const shortNameCfg = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: {
              model_services: ['coding_default', 'coding_fast'],
            },
          },
        },
      ],
    });
    const candShortHarness = startHarness({ codingAgentConfigJson: shortNameCfg });
    const candShortRes = await candShortHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'cand-fast', model: 'anthropic/test_cat.cap_gateway.coding_fast' }],
      })
    );
    expect(candShortRes.status).toBe(200);
    expect((candShortRes.body.card as Record<string, unknown>).trial_only_model_notes).toBeUndefined();

    // C2 + C4: buildTrialOnlyModelNotes matches short name OR fqn, and deduplicates two arms on one unlisted model
    expect(
      buildTrialOnlyModelNotes(
        [{ fqn: 'test_cat.cap_gateway.coding_fast', short: 'coding_fast' }],
        ['coding_fast'],
        'Claude Code'
      )
    ).toEqual([]);
    expect(
      buildTrialOnlyModelNotes(
        [
          { fqn: 'test_cat.cap_gateway.coding_unlisted', short: 'coding_unlisted' },
          { fqn: 'test_cat.cap_gateway.coding_unlisted', short: 'coding_unlisted' },
        ],
        ['test_cat.cap_gateway.coding_default'],
        'Claude Code'
      )
    ).toEqual([
      "test_cat.cap_gateway.coding_unlisted isn't on Claude Code's model list. This run lists it for the eval trials only; developers won't see it until a change set adds it.",
    ]);

    // 6. Drafted-only candidate model service (404 from UC model-services) is refused (400) with 0 run-now calls
    const draftedOnlyApp = createFakeApp();
    let draftedRunNowCalls = 0;
    registerActionRoutes(draftedOnlyApp.app, async (_req, fn) => fn(), TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      confirmStore: new ActionConfirmStore(),
      oboRunSql: (sql) => {
        if (/current_user/i.test(sql)) return Promise.resolve([['approver@example.com']]);
        if (/is_account_group_member/i.test(sql)) return Promise.resolve([['true']]);
        if (/read_files\(/i.test(sql) && sql.includes('kill-switch.json')) {
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        }
        if (/read_files\(/i.test(sql) && sql.includes('coding-agent-config.json')) {
          return Promise.resolve([[appliedCfg]]);
        }
        if (/FROM/i.test(sql)) return Promise.resolve([['0']]);
        return Promise.resolve([]);
      },
      oboApiCall: (_m, apiPath) => {
        if (apiPath.includes('workspace/export')) {
          return Promise.resolve(
            encodeJsonB64({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) })
          );
        }
        return Promise.resolve({});
      },
      spApiCall: (_m, apiPath) => {
        if (apiPath.includes('run-now')) draftedRunNowCalls += 1;
        if (apiPath.includes('/api/2.1/unity-catalog/model-services/test_cat.cap_gateway.coding_drafted')) {
          return Promise.reject(Object.assign(new Error('RESOURCE_DOES_NOT_EXIST'), { statusCode: 404 }));
        }
        if (apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
          return Promise.resolve({
            config: { routing: { destinations: [{ name: 'models/claude-sonnet-5-5' }] } },
          });
        }
        return Promise.resolve({});
      },
    });
    const draftedRes = await invokeRoute(
      draftedOnlyApp.routes,
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'cand-drafted', model: 'anthropic/test_cat.cap_gateway.coding_drafted' }],
      })
    );
    expect(draftedRes.status).toBe(400);
    expect(String(draftedRes.body.error)).toBe(
      "test_cat.cap_gateway.coding_drafted doesn't exist until the change set that creates it is applied. Apply it (it doesn't add the model to developers' lists), then measure it."
    );
    expect(draftedRunNowCalls).toBe(0);

    // 7. Killed service in kill-switch.json (18:55Z): applied-but-killed candidate or current arm is refused (400)
    //    with 0 run-now calls; unreadable/invalid kill-switch.json fails closed (409).
    const killedCandHarness = startHarness({
      codingAgentConfigJson: appliedCfg,
      killSwitchJson: JSON.stringify({ killed_model_services: ['coding_fast'] }),
    });
    const killedCandRes = await killedCandHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'cand-killed', model: 'anthropic/test_cat.cap_gateway.coding_fast' }],
      })
    );
    expect(killedCandRes.status).toBe(400);
    expect(String(killedCandRes.body.error)).toBe(
      "test_cat.cap_gateway.coding_fast is switched off by the kill switch, so eval trials can't call it. Restore it first (a change set that removes it from the kill switch, then apply), then measure it."
    );
    expect(killedCandHarness.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);

    const killedCurrentHarness = startHarness({
      codingAgentConfigJson: appliedCfg,
      killSwitchJson: JSON.stringify({ killed_model_services: ['test_cat.cap_gateway.coding_opus'] }),
    });
    const killedCurrentRes = await killedCurrentHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ model: 'anthropic/test_cat.cap_gateway.coding_opus' })
    );
    expect(killedCurrentRes.status).toBe(400);
    expect(String(killedCurrentRes.body.error)).toBe(
      "test_cat.cap_gateway.coding_opus is switched off by the kill switch, so eval trials can't call it. Restore it first (a change set that removes it from the kill switch, then apply), then measure it."
    );
    expect(killedCurrentHarness.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);

    const missingKsHarness = startHarness({
      codingAgentConfigJson: appliedCfg,
      killSwitchJson: null,
    });
    const missingKsRes = await missingKsHarness.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'cand-fast', model: 'anthropic/test_cat.cap_gateway.coding_fast' }],
      })
    );
    expect(missingKsRes.status).toBe(409);
    expect(String(missingKsRes.body.error)).toContain('kill-switch.json could not be read');
    expect(missingKsHarness.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);

    // 8. 19:26Z: effective default model (coding_default) killed -> refused (400) even with no model or skills-only candidate
    const killedDefaultNoModel = startHarness({
      killSwitchJson: JSON.stringify({ killed_model_services: ['coding_default'] }),
    });
    const killedDefaultNoModelRes = await killedDefaultNoModel.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody()
    );
    expect(killedDefaultNoModelRes.status).toBe(400);
    expect(String(killedDefaultNoModelRes.body.error)).toBe(
      "test_cat.cap_gateway.coding_default is switched off by the kill switch, so eval trials can't call it. Restore it first (a change set that removes it from the kill switch, then apply), then measure it."
    );
    expect(killedDefaultNoModel.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);

    const killedDefaultSkillsOnly = startHarness({
      killSwitchJson: JSON.stringify({ killed_model_services: ['coding_default'] }),
    });
    const killedDefaultSkillsOnlyRes = await killedDefaultSkillsOnly.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ arms: [{ name: 'cand-skill', skills: 'skills/release-notes/v2' }] })
    );
    expect(killedDefaultSkillsOnlyRes.status).toBe(400);
    expect(String(killedDefaultSkillsOnlyRes.body.error)).toContain(
      'coding_default is switched off by the kill switch'
    );
    expect(killedDefaultSkillsOnly.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);

    // 9. 19:26Z: fail-closed on invalid JSON (409), bad shapes (409), and PERMISSION_DENIED (403) reading kill-switch.json
    const invalidJsonKs = startHarness({ killSwitchJson: '{not valid json' });
    const invalidJsonKsRes = await invalidJsonKs.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(invalidJsonKsRes.status).toBe(409);
    expect(String(invalidJsonKsRes.body.error)).toContain('kill-switch.json is invalid JSON');
    expect(invalidJsonKs.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);

    for (const badShape of [JSON.stringify({ killed: [] }), JSON.stringify({ killed_model_services: 'x' })]) {
      const badShapeKs = startHarness({ killSwitchJson: badShape });
      const badShapeRes = await badShapeKs.request('POST', '/api/cc/actions/prepare', validLaunchBody());
      expect(badShapeRes.status).toBe(409);
      expect(String(badShapeRes.body.error)).toContain('missing a valid killed_model_services array');
      expect(badShapeKs.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);
    }

    const deniedKs = startHarness({
      killSwitchError: Object.assign(new Error('PERMISSION_DENIED'), { errorCode: 'PERMISSION_DENIED' }),
    });
    const deniedKsRes = await deniedKs.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(deniedKsRes.status).toBe(403);
    expect(String(deniedKsRes.body.error)).toContain('Permission denied reading applied kill-switch.json');
    expect(deniedKs.calls.spApi.filter((c) => c.path.includes('run-now'))).toHaveLength(0);
  });

  it('multi-arm (next5): matches arms.py MAX_CANDIDATES=3, accepts 2-3 candidates, sums per-arm costs (fail-closed on any unpriced arm), and refuses 4th or duplicate', async () => {
    // 1. Constant parity with evals/harbor/cap_harbor/arms.py
    const armsPyPath = path.join(REPO_ROOT, 'evals/harbor/cap_harbor/arms.py');
    const armsPy = fs.readFileSync(armsPyPath, 'utf8');
    const match = armsPy.match(/^MAX_CANDIDATES\s*=\s*(\d+)/m);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(MAX_EVAL_CANDIDATE_ARMS);
    expect(MAX_EVAL_CANDIDATE_ARMS).toBe(3);

    // 2. 1-arm baseline cost vs 2-arm, 3-arm, 4-arm cost scaling on a local-task suite (registry-dataset suites cap at MAX_DATASET_ARMS=2)
    const localMultiSuite = '../kit-tests/suites/cap-kit.yaml';
    const hSingle = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
    });
    const prep1 = await hSingle.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ suite: localMultiSuite, attempts: 1, arms: [] })
    );
    expect(prep1.status).toBe(200);
    const cost1 = (prep1.body.card as Record<string, unknown>).estimated_cost_usd as number;
    expect(cost1).toBeGreaterThan(0);

    const appliedMultiCfg = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: {
              model_services: [
                'test_cat.cap_gateway.coding_default',
                'test_cat.cap_gateway.coding_alt',
                'test_cat.cap_gateway.coding_mystery',
              ],
            },
            default_models: {
              default_model: 'test_cat.cap_gateway.coding_default',
            },
          },
        },
      ],
    });

    // 3 candidate arms (4 arms total: current + cand-1 + cand-2 + cand-3) accepted & costs summed across all 4 arms
    const hFour = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      codingAgentConfigJson: appliedMultiCfg,
    });
    const threeArms = [
      { name: 'cand-1', skills: 'skills/struct-lint/v1' },
      { name: 'cand-2', skills: 'skills/struct-lint/v2' },
      { name: 'cand-3', model: 'anthropic/test_cat.cap_gateway.coding_alt' },
    ];
    const prep4 = await hFour.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ suite: localMultiSuite, attempts: 1, arms: threeArms })
    );
    expect(prep4.status).toBe(200);
    const card4 = prep4.body.card as Record<string, unknown>;
    const cost4 = card4.estimated_cost_usd as number;
    expect(cost4).toBeCloseTo(cost1 * 4, 1);
    expect(card4.arms).toEqual(threeArms);

    const conf4 = await hFour.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prep4.body.confirm_token,
    });
    expect(conf4.status).toBe(200);
    const runNow4 = hFour.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNow4).toHaveLength(1);
    const jobParams4 = (runNow4[0].payload as { job_parameters: Record<string, string> }).job_parameters;
    expect(JSON.parse(jobParams4.arms)).toEqual(threeArms);

    // 3. Summary names all candidate arms cleanly
    const summary4 = buildParamsSummary(
      {
        job_key: 'cap_harbor_regression',
        suite: localMultiSuite,
        arms: threeArms,
        attempts: 1,
        n_concurrent: 2,
        model: 'anthropic/test_cat.cap_gateway.coding_default',
      },
      cost4
    );
    expect(summary4.summary).toContain('arms=current,cand-1,cand-2,cand-3');
    expect(summary4.summary).toContain('arm[cand-3]_model=anthropic/test_cat.cap_gateway.coding_alt');

    // 4. Fail-closed to unknown (null, never $0) when current + cand-1 ARE priced, but extra candidate arm is unpriced
    const hUnpricedExtra = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      codingAgentConfigJson: appliedMultiCfg,
      pricesYaml: [
        'claude-sonnet-5-5:',
        '  input: 4.2965',
        '  cache_read: 0.1190',
        '  output: 10.8822',
        '  kind: list',
        '  source: "Databricks list rate"',
      ].join('\n'),
      modelDestinations: {
        'test_cat.cap_gateway.coding_default': 'models/claude-sonnet-5-5',
        'test_cat.cap_gateway.coding_mystery': 'models/system.ai.databricks-unpriced-mystery-9',
      },
    });
    const prepUnpriced = await hUnpricedExtra.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: localMultiSuite,
        attempts: 1,
        arms: [
          { name: 'cand-1', skills: 'skills/struct-lint/v1' },
          { name: 'cand-unpriced', model: 'anthropic/test_cat.cap_gateway.coding_mystery' },
        ],
      })
    );
    expect(prepUnpriced.status).toBe(200);
    const cardUnpriced = prepUnpriced.body.card as Record<string, unknown>;
    expect(cardUnpriced.estimated_cost_usd).toBeNull();
    expect(cardUnpriced.requires_unknown_cost_ack).toBe(true);

    // 5. 4 candidate arms refused (400) and duplicate candidate name refused (400)
    const tooManyRes = await hFour.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: localMultiSuite,
        attempts: 1,
        arms: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }],
      })
    );
    expect(tooManyRes.status).toBe(400);
    expect(String(tooManyRes.body.error)).toContain('to 3 candidate arms');

    const dupRes = await hFour.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: localMultiSuite,
        attempts: 1,
        arms: [{ name: 'cand-dup' }, { name: 'cand-dup' }],
      })
    );
    expect(dupRes.status).toBe(400);
    expect(String(dupRes.body.error)).toContain('Duplicate candidate arm name');

    // 6. Multi-part candidate arm (model + skills + mcp_servers together) is accepted (200) and forwarded cleanly
    const multiArm = {
      name: 'opus-example-docs',
      model: 'anthropic/test_cat.cap_gateway.coding_alt',
      skills: 'skills/baseline-lint/v1,skills/example/v2',
      mcp_servers: 'test_cat.mcp_tools.uc_readonly,test_cat.mcp_tools.docs',
    };
    const multiRes = await hFour.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        attempts: 1,
        model: 'anthropic/test_cat.cap_gateway.coding_default',
        skills: 'skills/baseline-lint/v1',
        mcp_servers: 'test_cat.mcp_tools.uc_readonly',
        variant: 'base-stack',
        arms: [multiArm],
      })
    );
    expect(multiRes.status).toBe(200);
    expect((multiRes.body.card as Record<string, unknown>).arms).toEqual([multiArm]);

    // 7. Identical-to-current arm ("this arm changes nothing") and two identical candidate arms are refused (400)
    const noopRes = await hFour.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        attempts: 1,
        model: 'anthropic/test_cat.cap_gateway.coding_default',
        skills: 'skills/baseline-lint/v1',
        variant: 'base-stack',
        arms: [
          {
            name: 'noop-arm',
            model: 'anthropic/test_cat.cap_gateway.coding_default',
            skills: 'skills/baseline-lint/v1',
          },
        ],
      })
    );
    expect(noopRes.status).toBe(400);
    expect(String(noopRes.body.error)).toContain('this arm changes nothing');

    const identicalTwoRes = await hFour.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: localMultiSuite,
        attempts: 1,
        model: 'anthropic/test_cat.cap_gateway.coding_default',
        arms: [
          { name: 'arm-first', skills: 'skills/baseline-lint/v1,skills/example/v2' },
          { name: 'arm-second', skills: 'skills/example/v2,skills/baseline-lint/v1' },
        ],
      })
    );
    expect(identicalTwoRes.status).toBe(400);
    expect(String(identicalTwoRes.body.error)).toContain('have the same setup');
  });

  it('S1-2: reads install.json strictly via caller OBO apiCall inside asUser (succeeds when SP gets 403 on workspace/export)', async () => {
    const { app, routes } = createFakeApp();
    let insideAsUser = false;
    const asUser: AsUser = async (_req, fn) => {
      insideAsUser = true;
      try {
        return await fn();
      } finally {
        insideAsUser = false;
      }
    };

    const spWorkspaceExportCalls: string[] = [];
    const oboWorkspaceExportCalls: Array<{ path: string; insideAsUser: boolean }> = [];

    const oboRunSql: SqlRunner = (statement) => {
      if (!insideAsUser) return Promise.reject(new Error('OBO SQL MUST run inside asUser'));
      if (statement.includes('SELECT current_user()')) return Promise.resolve([['approver@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
      if (statement.includes('kill-switch.json')) {
        return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
      }
      if (statement.includes('coding-agent-config.json')) {
        return Promise.resolve([
          [
            JSON.stringify({
              enabled_agents: [
                {
                  agent: 'CODING_AGENT_CLAUDE_CODE',
                  config: { models: { model_services: ['test_cat.cap_gateway.coding_default'] } },
                },
              ],
            }),
          ],
        ]);
      }
      if (statement.includes('prices.yaml')) {
        return Promise.resolve([[DEFAULT_PRICES_YAML]]);
      }
      if (statement.includes('own-work.yaml')) {
        return Promise.resolve([['tasks:\n  - path: tasks/custom/task-1\n  - path: tasks/custom/task-2\n']]);
      }
      if (statement.includes('own-work.profile.yaml')) {
        return Promise.resolve([['suite_role: value\nmargin: 0.10\nmargin_rationale: Acceptable drop\n']]);
      }
      if (statement.includes('SUM(')) return Promise.resolve([['0']]);
      if (statement.includes('INSERT INTO')) return Promise.resolve([]);
      return Promise.resolve([]);
    };

    const oboApiCall: ApiCall = (_method, apiPath, query) => {
      if (apiPath === '/api/2.0/workspace/export') {
        oboWorkspaceExportCalls.push({ path: String(query?.path ?? ''), insideAsUser });
        if (!insideAsUser) return Promise.reject(new Error('OBO workspace/export MUST run inside asUser'));
        return Promise.resolve(
          encodeJsonB64({
            release: 'a'.repeat(64),
            status: 'applied',
            inputs_digest: 'b'.repeat(64),
          })
        );
      }
      return Promise.reject(new Error(`Unexpected OBO API path: ${apiPath}`));
    };

    const spApiCall: ApiCall = (_method, apiPath, query) => {
      if (insideAsUser) return Promise.reject(new Error('SP API call MUST NOT run inside asUser'));
      if (apiPath === '/api/2.0/workspace/export') {
        spWorkspaceExportCalls.push(String(query?.path ?? ''));
        return Promise.reject(
          Object.assign(new Error('PERMISSION_DENIED: User does not have CAN_READ on kit_folder'), {
            statusCode: 403,
            errorCode: 'PERMISSION_DENIED',
          })
        );
      }
      if (apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
        return Promise.resolve({ config: { routing: { destinations: [{ name: 'models/claude-sonnet-5-5' }] } } });
      }
      if (apiPath === '/api/2.2/jobs/list') {
        return Promise.resolve({
          jobs: [{ job_id: 11111, settings: { name: query?.name ?? 'cap-harbor-regression' } }],
        });
      }
      if (apiPath === '/api/2.2/jobs/get') {
        return Promise.resolve({
          job_id: 11111,
          settings: {
            name: 'cap-harbor-regression',
            run_as: { service_principal_name: EVAL_APP_ID },
          },
        });
      }
      if (apiPath === '/api/2.2/jobs/runs/list') return Promise.resolve({ runs: [] });
      if (apiPath === '/api/2.2/jobs/run-now') return Promise.resolve({ run_id: 998877 });
      return Promise.reject(new Error(`Unexpected SP API path: ${apiPath}`));
    };

    registerActionRoutes(app, asUser, TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      oboRunSql,
      oboApiCall,
      spApiCall,
      confirmStore: new ActionConfirmStore(),
    });

    const headers = { 'Content-Type': 'application/json', 'X-CAP-Request': '1' };
    const prepRes = await invokeRoute(
      routes,
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: 'envs/dev/suites/own-work.yaml',
        pre_registered_claim: 'safe',
        attempts: 1,
      }),
      headers
    );
    expect(prepRes.status).toBe(200);
    expect(spWorkspaceExportCalls).toHaveLength(0);
    expect(oboWorkspaceExportCalls.length).toBeGreaterThanOrEqual(1);
    expect(oboWorkspaceExportCalls.every((c) => c.insideAsUser)).toBe(true);
    const card = prepRes.body.card as Record<string, unknown>;
    expect(typeof card.estimated_cost_usd).toBe('number');

    const confRes = await invokeRoute(
      routes,
      'POST',
      '/api/cc/actions/confirm',
      { confirm_token: prepRes.body.confirm_token },
      headers
    );
    expect(confRes.status).toBe(200);
    expect(spWorkspaceExportCalls).toHaveLength(0);
  });

  it('S2-2: refuses > MAX_DATASET_ARMS (2 total = current + 1 candidate) on registry-dataset suites before confirm/spend', () => {
    const twoCandidates = [
      { name: 'cand-a', model: 'anthropic/test_cat.cap_gateway.coding_opus' },
      { name: 'cand-b', model: 'anthropic/test_cat.cap_gateway.coding_fast' },
    ];

    // Single-suite registry-dataset suite with 2 candidates (3 total arms) must be refused 400.
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          suite: 'suites/calibrated.yaml',
          arms: twoCandidates,
        }),
        'test_cat'
      )
    ).toThrow(/registry-dataset|at most 2 arms/i);

    // Measurement group containing a registry-dataset suite (even as guard) with 2 candidates must also be refused 400.
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          suite: '../kit-tests/suites/cap-kit.yaml',
          suites: [
            { suite: '../kit-tests/suites/cap-kit.yaml', role: 'value' },
            { suite: 'suites/calibrated.yaml', role: 'guard' },
          ],
          arms: twoCandidates,
        }),
        'test_cat'
      )
    ).toThrow(/registry-dataset|at most 2 arms/i);

    // 1 candidate (2 total arms) on suites/calibrated.yaml remains allowed.
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          suite: 'suites/calibrated.yaml',
          arms: [twoCandidates[0]],
        }),
        'test_cat'
      )
    ).not.toThrow();

    // 2 candidates (3 total arms) on a local-task suite remains allowed.
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          suite: '../kit-tests/suites/cap-kit.yaml',
          arms: twoCandidates,
        }),
        'test_cat'
      )
    ).not.toThrow();
  });

  it('S2-2 pinned-sync: TS MAX_DATASET_ARMS and SHIPPED_REGISTRY_DATASET_SUITES match harbor_job.py and real shipped suite YAMLs', () => {
    const harborJobPy = fs.readFileSync(path.join(REPO_ROOT, 'evals/harbor/harbor_job.py'), 'utf8');
    const match = /^MAX_DATASET_ARMS\s*=\s*(\d+)\s*$/m.exec(harborJobPy);
    expect(match).not.toBeNull();
    const pythonMaxDatasetArms = Number(match![1]);
    expect(MAX_DATASET_ARMS).toBe(pythonMaxDatasetArms);

    // Every shipped suite in SHIPPED_SUITE_COUNTS is checked on disk: those declaring a top-level
    // non-empty `datasets:` key must match SHIPPED_REGISTRY_DATASET_SUITES verbatim.
    const discoveredDatasetSuites = Object.keys(SHIPPED_SUITE_COUNTS)
      .filter((relPath) => {
        const raw = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
        return yamlDeclaresNonEmptyDatasets(raw);
      })
      .sort();
    expect([...SHIPPED_REGISTRY_DATASET_SUITES].sort()).toEqual(discoveredDatasetSuites);
  });

  it('S2-2: refuses > MAX_DATASET_ARMS on an own-work suite whose OBO YAML declares datasets:', async () => {
    const { app, routes } = createFakeApp();
    const asUser: AsUser = (_req, fn) => fn();
    const oboRunSql: SqlRunner = (statement) => {
      if (statement.includes('SELECT current_user()')) return Promise.resolve([['approver@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
      if (statement.includes('kill-switch.json')) {
        return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
      }
      if (statement.includes('coding-agent-config.json')) {
        return Promise.resolve([
          [
            JSON.stringify({
              enabled_agents: [
                {
                  agent: 'CODING_AGENT_CLAUDE_CODE',
                  config: {
                    models: {
                      model_services: [
                        'test_cat.cap_gateway.coding_default',
                        'test_cat.cap_gateway.coding_opus',
                        'test_cat.cap_gateway.coding_fast',
                      ],
                    },
                  },
                },
              ],
            }),
          ],
        ]);
      }
      if (statement.includes('own-dataset.yaml')) {
        return Promise.resolve([
          ['datasets:\n  - name: terminal-bench\n    version: "2.0"\n    task_names:\n      - task-a\n'],
        ]);
      }
      return Promise.resolve([]);
    };
    const oboApiCall: ApiCall = (_method, apiPath) => {
      if (apiPath === '/api/2.0/workspace/export') {
        return Promise.resolve({
          content: Buffer.from(
            JSON.stringify({
              environment: 'dev',
              release: 'a'.repeat(64),
              status: 'finished',
              inputs_digest: 'b'.repeat(64),
            }),
            'utf8'
          ).toString('base64'),
        });
      }
      return Promise.reject(new Error(`Unexpected OBO call ${apiPath}`));
    };
    const spApiCall: ApiCall = () => Promise.reject(new Error('SP must not be called before dataset arms guard'));

    registerActionRoutes(app, asUser, TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      oboRunSql,
      oboApiCall,
      spApiCall,
      confirmStore: new ActionConfirmStore(),
    });

    const headers = { 'Content-Type': 'application/json', 'X-CAP-Request': '1' };
    const prepRes = await invokeRoute(
      routes,
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: 'envs/dev/suites/own-dataset.yaml',
        arms: [
          { name: 'cand-a', model: 'anthropic/test_cat.cap_gateway.coding_opus' },
          { name: 'cand-b', model: 'anthropic/test_cat.cap_gateway.coding_fast' },
        ],
      }),
      headers
    );
    expect(prepRes.status).toBe(400);
    expect(String(prepRes.body.error)).toMatch(/Registry-dataset suite.*at most 2 arms/i);
  });

  it('S2-1: forwards pre_registered_claim to jobs/run-now job_parameters on single-suite launches (without suites)', async () => {
    // 1. Direct unit check on buildJobParameters: forwards pre_registered_claim when set, omits when unset.
    const withClaim = buildJobParameters({
      job_key: 'cap_harbor_regression',
      suite: 'envs/dev/suites/own-work.yaml',
      pre_registered_claim: 'safe',
      arms: [],
      attempts: 1,
      n_concurrent: 2,
    });
    expect(withClaim.pre_registered_claim).toBe('safe');

    const withoutClaim = buildJobParameters({
      job_key: 'cap_harbor_regression',
      suite: 'envs/dev/suites/own-work.yaml',
      arms: [],
      attempts: 1,
      n_concurrent: 2,
    });
    expect('pre_registered_claim' in withoutClaim).toBe(false);

    // 2. End-to-end prepare -> confirm single-suite launch (suites omitted) forwards pre_registered_claim to jobs/run-now.
    const h = startHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      readSuiteBytes: (relPath) => {
        if (relPath === 'evals/harbor/envs/dev/suites/own-work.yaml') {
          return 'tasks:\n  - path: tasks/custom/t-1\n';
        }
        if (relPath === 'evals/harbor/envs/dev/suites/own-work.profile.yaml') {
          return 'suite_role: value\nmargin: 0.10\nmargin_rationale: Acceptable 10pt tolerance\n';
        }
        return null;
      },
    });

    const prepRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: 'envs/dev/suites/own-work.yaml',
        pre_registered_claim: 'safe',
        attempts: 1,
      })
    );
    expect(prepRes.status).toBe(200);
    const confRes = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepRes.body.confirm_token,
    });
    expect(confRes.status).toBe(200);

    const runNowCalls = h.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNowCalls).toHaveLength(1);
    const jobParams = (runNowCalls[0].payload as { job_parameters: Record<string, string> }).job_parameters;
    expect(jobParams.pre_registered_claim).toBe('safe');
  });

  it('S2-2 YAML fail-closed & Python parity: matches plain_yaml.problems + yaml.safe_load on all (a)-(e) shapes and never fails open', () => {
    const cases: Array<{ id: string; yaml: string; expectedTs: boolean; expectPlainYamlOk?: boolean }> = [
      // (a) Column-0 block sequence items under datasets:, including trailing comments & blank lines
      {
        id: 'col0-block-seq',
        yaml: 'datasets:\n- name: terminal-bench\n  version: "2.0"\n',
        expectedTs: true,
      },
      {
        id: 'col0-block-seq-trailing-comment',
        yaml: 'datasets: # registry dataset\n# another comment\n\n- name: terminal-bench\n',
        expectedTs: true,
      },
      // (b) Quoted keys ("datasets": and 'datasets':)
      {
        id: 'double-quoted-key-indented',
        yaml: '"datasets":\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'double-quoted-key-col0',
        yaml: '"datasets" :\n- name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'single-quoted-key-inline',
        yaml: "'datasets': [{name: terminal-bench}]\n",
        expectedTs: true,
      },
      {
        id: 'single-quoted-key-col0',
        yaml: "'datasets': # comment\n- name: terminal-bench\n",
        expectedTs: true,
      },
      // (c) Top-level flow mapping {datasets: [...]}
      {
        id: 'flow-mapping-unquoted',
        yaml: '{datasets: [{name: terminal-bench}]}\n',
        expectedTs: true,
      },
      {
        id: 'flow-mapping-quoted',
        yaml: '{"datasets": [{"name": "terminal-bench"}]}\n',
        expectedTs: true,
      },
      {
        id: 'flow-mapping-doc-marker',
        yaml: '--- {datasets: [{name: terminal-bench}]}\n',
        expectedTs: true,
      },
      {
        id: 'flow-mapping-multiline',
        yaml: '{\n  tasks: [],\n  datasets: [{name: terminal-bench}]\n}\n',
        expectedTs: true,
      },
      // (d) BOM stripping and multiple top-level occurrences (empty first, non-empty second)
      {
        id: 'bom-prefixed-col0',
        yaml: '\uFEFFdatasets:\n- name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'bom-prefixed-flow',
        yaml: '\uFEFF{datasets: [{name: terminal-bench}]}\n',
        expectedTs: true,
      },
      {
        id: 'duplicate-key-empty-then-nonempty',
        yaml: 'datasets: []\ntasks:\n  - path: tasks/a\ndatasets:\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'duplicate-key-null-then-col0',
        yaml: 'datasets:\ntasks:\n  - path: tasks/a\n"datasets":\n- name: terminal-bench\n',
        expectedTs: true,
      },
      // (e) Exotic / ambiguous fail-closed shapes
      {
        id: 'quoted-hash-string-value',
        yaml: 'datasets: "#not-a-comment"\n',
        expectedTs: true,
      },
      {
        id: 'explicit-mapping-key',
        yaml: '? datasets\n: [terminal-bench]\n',
        expectedTs: true,
      },
      {
        id: 'escaped-double-quoted-key',
        yaml: '"\\x64atasets": [terminal-bench]\n',
        expectedTs: true,
        expectPlainYamlOk: false,
      },
      // Clean negative cases (local-task suites — must return false)
      {
        id: 'local-tasks-only',
        yaml: 'tasks:\n  - path: tasks/custom/t1\n  - path: tasks/custom/t2\n',
        expectedTs: false,
      },
      {
        id: 'empty-datasets-list',
        yaml: 'datasets: [] # none\ntasks:\n  - path: tasks/custom/t1\n',
        expectedTs: false,
      },
      {
        id: 'null-datasets-then-tasks',
        yaml: 'datasets:\ntasks:\n  - path: tasks/custom/t1\n',
        expectedTs: false,
      },
      {
        id: 'comment-mentioning-datasets',
        yaml: '# datasets: not active\ntasks:\n  - path: tasks/custom/t1\n',
        expectedTs: false,
      },
      {
        id: 'nested-datasets-key-not-top-level',
        yaml: 'metadata:\n  datasets: something\ntasks:\n  - path: tasks/custom/t1\n',
        expectedTs: false,
      },
      {
        id: 'flow-mapping-tasks-only',
        yaml: '{tasks: [{path: tasks/custom/t1}]}\n',
        expectedTs: true,
      },
      {
        id: 'empty-file',
        yaml: '# just a comment\n\n',
        expectedTs: false,
      },
      // Verifier's 3 indented-root shapes (fail closed)
      {
        id: 'indented-root-datasets',
        yaml: '  datasets:\n    - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'indented-root-flow',
        yaml: '  {datasets: [{name: terminal-bench}]}\n',
        expectedTs: true,
      },
      {
        id: 'indented-root-quoted-key',
        yaml: "  'datasets':\n    - name: terminal-bench\n",
        expectedTs: true,
      },
      // Fuzz list of 24 mixed YAML shapes (canonical block vs non-canonical fail-closed)
      {
        id: 'fuzz-leading-tab-datasets',
        yaml: '\tdatasets:\n\t  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-leading-tab-tasks',
        yaml: 'tasks:\n\t- path: tasks/custom/t1\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-indented-root-tasks',
        yaml: '  tasks:\n    - path: tasks/custom/t1\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-indented-root-double-quoted',
        yaml: '  "datasets": [{name: terminal-bench}]\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-flow-root-empty',
        yaml: '{}\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-flow-root-seq',
        yaml: '- tasks\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-merge-key-col0',
        yaml: 'base: &b\n  datasets:\n    - name: terminal-bench\n<<: *b\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-top-level-anchor-value',
        yaml: 'tasks: &t\n  - path: tasks/a\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-top-level-alias-value',
        yaml: 'tasks: *t\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-top-level-tag',
        yaml: 'tasks: !!seq []\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-top-level-anchor-key',
        yaml: '&k datasets:\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-yaml-directive',
        yaml: '%YAML 1.2\n---\ndatasets:\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-inline-doc-start-datasets',
        yaml: '--- datasets: [{name: terminal-bench}]\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-unicode-escape-key',
        yaml: '"data\\u0073ets":\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-explicit-complex-key-block',
        yaml: '?\n  datasets\n:\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-multi-doc-second-has-datasets',
        yaml: 'tasks:\n  - path: tasks/a\n---\ndatasets:\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-unclosed-quote-value',
        yaml: 'note: "unterminated\ndatasets:\n  - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-flow-list-on-tasks-key',
        yaml: 'tasks: [{path: tasks/custom/t1}]\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-indented-after-scalar',
        yaml: 'tasks: []\n  datasets:\n    - name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-col0-seq-after-doc-marker-no-key',
        yaml: '---\n- name: terminal-bench\n',
        expectedTs: true,
      },
      {
        id: 'fuzz-canonical-col0-seq-under-tasks',
        yaml: '---\ntasks:\n- path: tasks/custom/t1\n- path: tasks/custom/t2\n...\n',
        expectedTs: false,
      },
      {
        id: 'fuzz-canonical-quoted-tasks-key',
        yaml: '"tasks":\n  - path: tasks/custom/t1\n\'environment\':\n  force_build: true\n',
        expectedTs: false,
      },
      {
        id: 'fuzz-canonical-bom-doc-marker-local',
        yaml: '\uFEFF---\n# clean local suite\ntasks:\n  - path: tasks/custom/t1\nenvironment:\n  force_build: true\n',
        expectedTs: false,
      },
      {
        id: 'fuzz-canonical-empty-datasets-and-block-scalar',
        yaml: 'description: |\n  datasets: not top-level\ndatasets: [] # none\ntasks:\n  - path: tasks/custom/t1\n',
        expectedTs: false,
      },
    ];

    // 1. Direct TS assertions on every shape.
    for (const c of cases) {
      expect(yamlDeclaresNonEmptyDatasets(c.yaml), `TS case ${c.id}`).toBe(c.expectedTs);
    }

    // 2. Live Python parity check via seam lookup (CAP_HARBOR_PYTHON -> ~/.cap-dev/.venv-evals-v026/bin/python -> python3):
    //    fails loudly naming CAP_HARBOR_PYTHON if yaml or cap_harbor.plain_yaml cannot be imported.
    const resolveHarborPython = (): string => {
      const override = process.env.CAP_HARBOR_PYTHON?.trim();
      const venvPy = path.join(os.homedir(), '.cap-dev', '.venv-evals-v026', 'bin', 'python');
      const candidates = override ? [override] : [...(fs.existsSync(venvPy) ? [venvPy] : []), 'python3'];
      const errors: string[] = [];
      for (const bin of candidates) {
        try {
          execFileSync(
            bin,
            [
              '-I',
              '-c',
              `import sys, yaml; sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'evals/harbor'))}); from cap_harbor import plain_yaml`,
            ],
            { stdio: 'pipe' }
          );
          return bin;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${JSON.stringify(bin)}: ${msg}`);
        }
      }
      throw new Error(
        `PyYAML (yaml) and cap_harbor.plain_yaml are required to run the S2-2 parity test (tried ${candidates.map((c) => JSON.stringify(c)).join(', ')}; set CAP_HARBOR_PYTHON to a Python with PyYAML installed): ${errors.join(' | ')}`
      );
    };

    const pyBin = resolveHarborPython();
    const pyScript = [
      'import json, sys, yaml',
      `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'evals/harbor'))})`,
      'from cap_harbor import plain_yaml',
      'payload = json.loads(sys.stdin.read())',
      'out = []',
      'for item in payload:',
      '    raw = item["yaml"]',
      '    probs = plain_yaml.problems(raw)',
      '    try:',
      '        doc = yaml.safe_load(raw)',
      '        py_has_datasets = bool((doc or {}).get("datasets")) if isinstance(doc, dict) else False',
      '        py_err = None',
      '    except Exception as exc:',
      '        py_has_datasets = False',
      '        py_err = f"{type(exc).__name__}: {exc}"',
      '    out.append({"id": item["id"], "problems": probs, "py_has_datasets": py_has_datasets, "py_err": py_err})',
      'print(json.dumps(out))',
    ].join('\n');

    const pyStdout = execFileSync(pyBin, ['-I', '-c', pyScript], {
      input: JSON.stringify(cases.map(({ id, yaml }) => ({ id, yaml }))),
      encoding: 'utf8',
    });
    const pyResults = JSON.parse(pyStdout) as Array<{
      id: string;
      problems: string[];
      py_has_datasets: boolean;
      py_err: string | null;
    }>;
    expect(pyResults).toHaveLength(cases.length);

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      const py = pyResults[i];
      const tsResult = yamlDeclaresNonEmptyDatasets(c.yaml);
      // Core invariant: TS must NEVER say false where Python's dataset_source says true.
      if (py.py_has_datasets) {
        expect(tsResult, `Fail-open violation on ${c.id}: Python=true (problems=${JSON.stringify(py.problems)})`).toBe(
          true
        );
      }
      // For clean canonical local-task suites (expectedTs=false), Python must parse cleanly and agree false.
      if (!c.expectedTs) {
        expect(py.py_err, `Python parse error on negative case ${c.id}`).toBeNull();
        expect(py.py_has_datasets, `Python disagreed on negative case ${c.id}`).toBe(false);
      }
    }
  });

  it('S2-2 allowlist refusal message: non-canonical custom suite YAML returns actionable 400 on > 2 arms', async () => {
    const { app, routes } = createFakeApp();
    const asUser: AsUser = (_req, fn) => fn();
    const oboRunSql: SqlRunner = (statement) => {
      if (statement.includes('SELECT current_user()')) return Promise.resolve([['approver@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
      if (statement.includes('kill-switch.json')) {
        return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
      }
      if (statement.includes('coding-agent-config.json')) {
        return Promise.resolve([
          [
            JSON.stringify({
              enabled_agents: [
                {
                  agent: 'CODING_AGENT_CLAUDE_CODE',
                  config: {
                    models: {
                      model_services: [
                        'test_cat.cap_gateway.coding_default',
                        'test_cat.cap_gateway.coding_opus',
                        'test_cat.cap_gateway.coding_fast',
                      ],
                    },
                  },
                },
              ],
            }),
          ],
        ]);
      }
      if (statement.includes('indented-custom.yaml')) {
        return Promise.resolve([['  datasets:\n    - name: terminal-bench\n']]);
      }
      return Promise.resolve([]);
    };
    const oboApiCall: ApiCall = (_method, apiPath) => {
      if (apiPath === '/api/2.0/workspace/export') {
        return Promise.resolve({
          content: Buffer.from(
            JSON.stringify({
              environment: 'dev',
              release: 'a'.repeat(64),
              status: 'finished',
              inputs_digest: 'b'.repeat(64),
            }),
            'utf8'
          ).toString('base64'),
        });
      }
      return Promise.reject(new Error(`Unexpected OBO call ${apiPath}`));
    };
    const spApiCall: ApiCall = () => Promise.reject(new Error('SP must not be called before dataset arms guard'));

    registerActionRoutes(app, asUser, TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      oboRunSql,
      oboApiCall,
      spApiCall,
      confirmStore: new ActionConfirmStore(),
    });

    const headers = { 'Content-Type': 'application/json', 'X-CAP-Request': '1' };
    const prepRes = await invokeRoute(
      routes,
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        suite: 'envs/dev/suites/indented-custom.yaml',
        arms: [
          { name: 'cand-a', model: 'anthropic/test_cat.cap_gateway.coding_opus' },
          { name: 'cand-b', model: 'anthropic/test_cat.cap_gateway.coding_fast' },
        ],
      }),
      headers
    );
    expect(prepRes.status).toBe(400);
    expect(String(prepRes.body.error)).toContain(
      "this suite's YAML isn't in the simple block form the app can check, so launches are limited to 2 arms. Rewrite it in block style at column 0, or use 2 arms or fewer."
    );
  });

  it('S2-3: refuses top-level skills/mcp_servers without variant and refuses openai/ models on cap_harbor_regression', () => {
    // 1. Top-level skills without variant must be refused 400 (mirrors harbor_job.py:1566).
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          skills: 'skills/example/v1',
        }),
        'test_cat'
      )
    ).toThrow(/variant/i);

    // 2. Top-level mcp_servers without variant must be refused 400 (mirrors harbor_job.py:1566).
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          mcp_servers: 'test_cat.mcp_tools.docs',
        }),
        'test_cat'
      )
    ).toThrow(/variant/i);

    // 3. Top-level skills/mcp_servers WITH variant remains allowed.
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          skills: 'skills/example/v1',
          mcp_servers: 'test_cat.mcp_tools.docs',
          variant: 'skill:example@v1',
        }),
        'test_cat'
      )
    ).not.toThrow();

    // 4. Candidate-arm skills without top-level variant remains allowed (arms.py synthesizes arm variant).
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          arms: [{ name: 'cand-skill', skills: 'skills/example/v2' }],
        }),
        'test_cat'
      )
    ).not.toThrow();

    // 5. cap_harbor_regression refuses openai/ top-level model.
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          job_key: 'cap_harbor_regression',
          model: 'openai/test_cat.cap_gateway.coding_codex',
        }),
        'test_cat'
      )
    ).toThrow(/anthropic\//i);

    // 6. cap_harbor_regression refuses openai/ candidate arm model.
    expect(() =>
      validatePrepareRequest(
        validLaunchBody({
          job_key: 'cap_harbor_regression',
          arms: [{ name: 'bad-provider', model: 'openai/test_cat.cap_gateway.coding_codex' }],
        }),
        'test_cat'
      )
    ).toThrow(/anthropic\//i);
  });

  it('forwards governed instructions on Claude known-bad and rejects them on aa-null and Codex', async () => {
    const instructions_file = '/Volumes/test_cat/cap_evals/study_config/instructions/known-bad/CLAUDE.md';
    const arms = buildCalibrationArmsPreset({ knownBad: { instructions_file } });
    const body = validLaunchBody({ suite: 'suites/smoke.yaml', calibration_mode: true, arms });
    const h = startHarness({ volumeDirs: { [path.posix.dirname(instructions_file)]: [{ name: 'CLAUDE.md' }] } });
    const prep = await h.request('POST', '/api/cc/actions/prepare', body);
    expect(prep.status).toBe(200);
    const confirmed = await h.request('POST', '/api/cc/actions/confirm', { confirm_token: prep.body.confirm_token });
    expect(confirmed.status).toBe(200);
    const run = h.calls.spApi.find((call) => call.path === '/api/2.2/jobs/run-now');
    const params = (run?.payload as { job_parameters: Record<string, string> }).job_parameters;
    expect(JSON.parse(params.arms)).toEqual([
      { name: 'aa-null', variant: 'cal:aa-null' },
      { name: 'known-bad', variant: 'cal:known-bad', instructions_file },
    ]);
    expect(() =>
      validatePrepareRequest({ ...body, params: { ...body.params, job_key: 'cap_harbor_codex' } }, 'test_cat', 'dev')
    ).toThrow(/instructions_file/);
    expect(() =>
      validatePrepareRequest(
        { ...body, params: { ...body.params, arms: [{ ...arms[0], instructions_file }, arms[1]] } },
        'test_cat',
        'dev'
      )
    ).toThrow(/aa-null arm must not override/);
  });

  it('includes the component policy in the confirmation digest independently of the server variant', () => {
    const { params } = validatePrepareRequest(validLaunchBody({ study_id: 'study-1', shipped_components: 'none' }));
    expect(params.variant).toBe('study:explicit-components');
    expect(computeParamsSha256(params, null)).not.toBe(
      computeParamsSha256({ ...params, shipped_components: undefined }, null)
    );
  });

  it('S2-3 pinned-sync: top-level skills/mcp variant guard and model provider prefixes match harbor_job.py and jobs.yml', () => {
    // 1. Pin the top-level (skills or mcp) -> variant requirement against evals/harbor/harbor_job.py.
    const harborJobPy = fs.readFileSync(path.join(REPO_ROOT, 'evals/harbor/harbor_job.py'), 'utf8');
    expect(harborJobPy).toMatch(/^\s*if\s+\(skills\s+or\s+mcp\)\s+and\s+not\s+a\.variant\s*:/m);

    // 2. Pin REQUIRED_MODEL_PROVIDER_PREFIX against bundles/evals/resources/jobs.yml model defaults.
    const jobsYml = fs.readFileSync(JOBS_YML, 'utf8');
    const extractJobDefaultModel = (jobKey: string): string | null => {
      const idx = jobsYml.indexOf(`    ${jobKey}:`);
      if (idx < 0) return null;
      const slice = jobsYml.slice(idx, idx + 4000);
      const m = /- name:\s*model\s*\n\s*default:\s*([^\s#]+)/.exec(slice);
      return m ? m[1].trim() : null;
    };

    const regDefault = extractJobDefaultModel('cap_harbor_regression');
    const codexDefault = extractJobDefaultModel('cap_harbor_codex');
    expect(regDefault).not.toBeNull();
    expect(codexDefault).not.toBeNull();
    expect(regDefault!.startsWith(REQUIRED_MODEL_PROVIDER_PREFIX.cap_harbor_regression)).toBe(true);
    expect(codexDefault!.startsWith(REQUIRED_MODEL_PROVIDER_PREFIX.cap_harbor_codex)).toBe(true);
  });

  it('P3-3 subagents_dir: accepts allowlisted overlay dirs on Claude Code, surfaces in card/summary/params, and lists via GET /api/cc/actions/subagents-dirs', async () => {
    const appliedDigest = 'b'.repeat(64);
    const appliedSubDir = `/Volumes/test_cat/cap_ops/inputs/dev/${appliedDigest}/evals/harbor/envs/dev/subagents/factory-v1`;
    const studySubDir = '/Volumes/test_cat/cap_evals/study_config/subagents/factory-study';

    const h = startHarness({
      inputsDigest: appliedDigest,
      volumeDirs: {
        [`/Volumes/test_cat/cap_ops/inputs/dev/${appliedDigest}/evals/harbor/envs/dev/subagents`]: [
          { name: 'factory-v1', is_directory: true },
          { name: 'empty-dir', is_directory: true },
          { name: 'BadUpper', is_directory: true },
        ],
        [appliedSubDir]: [{ name: 'implementer.md' }, { name: 'reviewer.md' }],
        [`/Volumes/test_cat/cap_ops/inputs/dev/${appliedDigest}/evals/harbor/envs/dev/subagents/empty-dir`]: [],
        '/Volumes/test_cat/cap_evals/study_config/subagents': [{ name: 'factory-study', is_directory: true }],
        [studySubDir]: [{ name: 'planner.md' }],
      },
    });

    // 1. Governed overlay discovery lists only valid non-empty lowercase .md directories.
    const listRes = await h.request('GET', '/api/cc/actions/subagents-dirs');
    expect(listRes.status).toBe(200);
    expect(listRes.body.dirs).toEqual([
      {
        path: studySubDir,
        slug: 'factory-study',
        source: 'study_config',
        files: ['planner.md'],
      },
      {
        path: appliedSubDir,
        slug: 'factory-v1',
        source: 'applied_inputs',
        files: ['implementer.md', 'reviewer.md'],
      },
    ]);

    // 2. Candidate arm with ONLY subagents_dir is distinct from current, prepares cleanly, surfaces in card & summary, and launches with exact arms JSON.
    const prepRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        job_key: 'cap_harbor_regression',
        arms: [{ name: 'f0-cc', subagents_dir: appliedSubDir }],
      })
    );
    expect(prepRes.status).toBe(200);
    const card = prepRes.body.card as {
      arms: Array<{ name: string; subagents_dir?: string }>;
      params_summary: string;
    };
    expect(card.arms).toEqual([{ name: 'f0-cc', subagents_dir: appliedSubDir }]);
    expect(card.params_summary).toContain(`arm_subagents_dir=${appliedSubDir}`);

    const confRes = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepRes.body.confirm_token,
    });
    expect(confRes.status).toBe(200);
    const runNowCall = h.calls.spApi.find((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNowCall).toBeDefined();
    const jobParams = (runNowCall!.payload as { job_parameters: Record<string, string> }).job_parameters;
    expect(JSON.parse(jobParams.arms)).toEqual([{ name: 'f0-cc', subagents_dir: appliedSubDir }]);

    // 3. Top-level subagents_dir (with variant) passes through to job_parameters.subagents_dir.
    const topPrep = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        job_key: 'cap_harbor_regression',
        subagents_dir: studySubDir,
        variant: 'subagents:factory-study',
        arms: [],
      })
    );
    expect(topPrep.status).toBe(200);
    expect((topPrep.body.card as { subagents_dir?: string }).subagents_dir).toBe(studySubDir);
    const builtTop = buildJobParameters(
      validatePrepareRequest(
        validLaunchBody({
          job_key: 'cap_harbor_regression',
          subagents_dir: studySubDir,
          variant: 'subagents:factory-study',
          arms: [],
        }),
        'test_cat',
        'dev'
      ).params
    );
    expect(builtTop.subagents_dir).toBe(studySubDir);
  });

  it('P3-3 subagents_dir: returns HTTP 400 before confirm for cap_harbor_codex, arbitrary paths, stale digest, missing/empty/invalid dirs, and TOCTOU deletion', async () => {
    const appliedDigest = 'b'.repeat(64);
    const validStudyDir = '/Volumes/test_cat/cap_evals/study_config/subagents/factory-ok';
    const missingStudyDir = '/Volumes/test_cat/cap_evals/study_config/subagents/does-not-exist';
    const emptyStudyDir = '/Volumes/test_cat/cap_evals/study_config/subagents/empty-bundle';
    const invalidEntryDir = '/Volumes/test_cat/cap_evals/study_config/subagents/bad-entry';
    const staleAppliedDir = `/Volumes/test_cat/cap_ops/inputs/dev/${'c'.repeat(64)}/evals/harbor/envs/dev/subagents/stale`;

    const volumeDirs: Record<string, Array<{ name: string; path?: string; is_directory?: boolean }>> = {
      [validStudyDir]: [{ name: 'implementer.md' }],
      [emptyStudyDir]: [],
      [invalidEntryDir]: [{ name: 'UpperCase.md' }],
    };

    const h = startHarness({
      inputsDigest: appliedDigest,
      volumeDirs,
    });

    // 1. cap_harbor_codex refuses subagents_dir (candidate arm AND top-level) with HTTP 400 before confirm.
    const codexArmRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        job_key: 'cap_harbor_codex',
        arms: [{ name: 'bad-codex', subagents_dir: validStudyDir }],
      })
    );
    expect(codexArmRes.status).toBe(400);
    expect(String(codexArmRes.body.error)).toMatch(/Claude Code|cap_harbor_regression/i);

    const codexTopRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        job_key: 'cap_harbor_codex',
        subagents_dir: validStudyDir,
        variant: 'subagents:bad',
      })
    );
    expect(codexTopRes.status).toBe(400);
    expect(String(codexTopRes.body.error)).toMatch(/Claude Code|cap_harbor_regression/i);

    // 2. Arbitrary, relative, traversal, unapplied staging/changes, cross-catalog, and cross-env paths -> HTTP 400.
    const badPaths = [
      '/etc/passwd',
      '/tmp/subagents',
      '/Workspace/Shared/subagents',
      'subagents/factory-ok',
      '/Volumes/other_cat/cap_evals/study_config/subagents/factory-ok',
      `/Volumes/test_cat/cap_ops/inputs/prod/${appliedDigest}/evals/harbor/envs/prod/subagents/wrong-env`,
      `/Volumes/test_cat/cap_ops/inputs/dev/${appliedDigest}/evals/harbor/envs/prod/subagents/mismatch-env`,
      '/Volumes/test_cat/cap_ops/changes/chg-1/subagents/unapproved',
      '/Volumes/test_cat/cap_evals/upload_inbox/_staging/subagents',
      '/Volumes/test_cat/cap_evals/benchmark_sessions/subagents',
      '/Volumes/test_cat/cap_evals/study_config/subagents/../scrub_denylist.txt',
      '/Volumes/test_cat/cap_evals/study_config/subagents/nested/extra',
      '/Volumes/test_cat/cap_evals/study_config/subagents/UpperCase',
      '/Volumes/test_cat/cap_evals/study_config/subagents/factory-ok/',
      ' /Volumes/test_cat/cap_evals/study_config/subagents/factory-ok',
    ];
    for (const badPath of badPaths) {
      expect(() => validateSubagentsDirPath(badPath, 'test_cat', 'dev', 'subagents_dir'), badPath).toThrow();
      const res = await h.request(
        'POST',
        '/api/cc/actions/prepare',
        validLaunchBody({
          arms: [{ name: 'bad-path', subagents_dir: badPath }],
        })
      );
      expect(res.status, `expected 400 for ${badPath}`).toBe(400);
    }

    // 3. Top-level subagents_dir without variant -> HTTP 400.
    const noVarRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        subagents_dir: validStudyDir,
      })
    );
    expect(noVarRes.status).toBe(400);
    expect(String(noVarRes.body.error)).toMatch(/variant/i);

    // 4. Missing dir -> HTTP 400 before confirm.
    const missingRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'missing-sub', subagents_dir: missingStudyDir }],
      })
    );
    expect(missingRes.status).toBe(400);
    expect(String(missingRes.body.error)).toMatch(/does not exist/i);

    // 5. Empty dir and invalid entry dir -> HTTP 400 before confirm.
    const emptyRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'empty-sub', subagents_dir: emptyStudyDir }],
      })
    );
    expect(emptyRes.status).toBe(400);
    expect(String(emptyRes.body.error)).toMatch(/empty/i);

    const invalidEntryRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'bad-entry', subagents_dir: invalidEntryDir }],
      })
    );
    expect(invalidEntryRes.status).toBe(400);
    expect(String(invalidEntryRes.body.error)).toMatch(/invalid entry/i);

    // 6. Stale applied inputs digest -> HTTP 400 before confirm.
    const staleRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'stale-sub', subagents_dir: staleAppliedDir }],
      })
    );
    expect(staleRes.status).toBe(400);
    expect(String(staleRes.body.error)).toMatch(/applied inputs digest/i);

    // 7. TOCTOU: dir exists at prepare, deleted before confirm -> HTTP 400 at confirm with ZERO audit inserts and ZERO jobs/run-now calls.
    const prepOk = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [{ name: 'toctou-sub', subagents_dir: validStudyDir }],
      })
    );
    expect(prepOk.status).toBe(200);
    delete volumeDirs[validStudyDir];
    const confMissing = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepOk.body.confirm_token,
    });
    expect(confMissing.status).toBe(400);
    expect(String(confMissing.body.error)).toMatch(/does not exist/i);
    expect(h.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
    expect(h.calls.oboSql.filter((s) => /INSERT\s+INTO/i.test(s.statement))).toHaveLength(0);
  });

  it('P3-3 parity: broker ALLOWED_ARM_SPEC_KEYS and serialized subagents_dir match live cap_harbor.arms.parse and jobs.yml via CAP_HARBOR_PYTHON', () => {
    const resolveHarborPython = (): string => {
      const override = process.env.CAP_HARBOR_PYTHON?.trim();
      const venvPy = path.join(os.homedir(), '.cap-dev', '.venv-evals-v026', 'bin', 'python');
      const candidates = override ? [override] : [...(fs.existsSync(venvPy) ? [venvPy] : []), 'python3'];
      const errors: string[] = [];
      for (const bin of candidates) {
        try {
          execFileSync(
            bin,
            [
              '-I',
              '-c',
              `import sys; sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'evals/harbor'))}); import harbor_job; from cap_harbor import arms`,
            ],
            { stdio: 'pipe' }
          );
          return bin;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${JSON.stringify(bin)}: ${msg}`);
        }
      }
      throw new Error(
        `cap_harbor.arms and harbor_job are required to run the P3-3 parity test (tried ${candidates.map((c) => JSON.stringify(c)).join(', ')}; set CAP_HARBOR_PYTHON to a Python with evals/harbor dependencies installed): ${errors.join(' | ')}`
      );
    };

    const pyBin = resolveHarborPython();
    const subDir = '/Volumes/test_cat/cap_evals/study_config/subagents/factory-v1';
    const topSubDir = '/Volumes/test_cat/cap_evals/study_config/subagents/base-v1';

    const validatedMulti = validatePrepareRequest(
      validLaunchBody({
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        subagents_dir: topSubDir,
        variant: 'subagents:base-v1',
        arms: [
          { name: 'f0-cc', subagents_dir: subDir },
          { name: 'opus-sub', model: 'anthropic/test_cat.cap_gateway.coding_opus', subagents_dir: subDir },
        ],
      }),
      'test_cat',
      'dev'
    );
    const jobParams = buildJobParameters(validatedMulti.params);

    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'evals/harbor'))})`,
      'import harbor_job',
      'from cap_harbor import arms',
      'def parse(payload):',
      '    parsed = arms.parse(',
      '        payload["arms"],',
      '        run_id="job-303",',
      '        model="anthropic/test_cat.cap_gateway.coding_default",',
      '        skills=[],',
      '        mcp_servers=[],',
      '        variant=payload.get("variant", ""),',
      '        agent="claude-code",',
      '        n_concurrent=2,',
      '        variant_pattern=harbor_job.VARIANT,',
      '        subagents_dir=payload.get("subagents_dir", ""),',
      '    )',
      '    return {',
      '        "keys": sorted(arms.KEYS),',
      '        "arms": [{"name": a.name, "variant": a.variant, "subagents_dir": a.subagents_dir} for a in parsed],',
      '        "mcp_servers": [a.mcp_servers for a in parsed],',
      '        "pins": [{k: getattr(a,k) for k in ("runtime_image","sdk_package","mcp_tools") if getattr(a,k)} for a in parsed],',
      '    }',
      'print(json.dumps([parse(p) for p in json.load(sys.stdin)]))',
    ].join('\n');

    const controlled = validatePrepareRequest(
      validLaunchBody({
        study_id: 'test-mcp',
        shipped_components: 'none',
        arms: [{ name: 'with-mcp', mcp_servers: 'test_cat.tools.sql' }],
      })
    );
    const setups = [
      { runtime_image: 'test_cat.cap_images.sample-sdk@sha256:' + 'a'.repeat(64), sdk_package: 'sample-sdk==1.2.3' },
      { mcp_tools: 'ontology_get_asset_info,ontology_list_domains,ontology_search' },
    ];
    const isolated = setups.map((pins) => {
      const servers = pins.mcp_tools ? { mcp_servers: 'system.ai.genie_one_mcp' } : {};
      const { params } = validatePrepareRequest(
        validLaunchBody({
          study_id: 'test-native',
          shipped_components: 'none',
          arms: [{ name: 'isolated', ...servers, ...pins }],
        }),
        'test_cat'
      );
      return buildJobParameters(params);
    });
    const pyOut = execFileSync(pyBin, ['-I', '-c', pyScript], {
      input: JSON.stringify([jobParams, buildJobParameters(controlled.params), ...isolated]),
      encoding: 'utf8',
    });
    const [parsedPy, parsedStudy, ...parsedIsolated] = JSON.parse(pyOut) as Array<{ keys: string[]; arms: unknown[] }>;
    expect(Array.from(ALLOWED_ARM_SPEC_KEYS).sort()).toEqual(parsedPy.keys);
    expect(parsedPy.arms).toEqual([
      { name: 'current', variant: 'subagents:base-v1', subagents_dir: topSubDir },
      { name: 'f0-cc', variant: 'subagents:base-v1+arm:f0-cc', subagents_dir: subDir },
      { name: 'opus-sub', variant: 'subagents:base-v1+arm:opus-sub', subagents_dir: subDir },
    ]);

    expect(parsedStudy).toMatchObject({
      arms: [
        { name: 'current', variant: 'study:explicit-components' },
        { name: 'with-mcp', variant: 'study:explicit-components+arm:with-mcp' },
      ],
      mcp_servers: [[], ['test_cat.tools.sql']],
    });

    for (const [index, pins] of setups.entries()) {
      expect(parsedIsolated[index]).toMatchObject({
        pins: [{}, pins],
        mcp_servers: [[], pins.mcp_tools ? ['system.ai.genie_one_mcp'] : []],
      });
    }

    // Pin jobs.yml: cap_harbor_regression declares subagents_dir; cap_harbor_codex does not.
    const jobsYml = fs.readFileSync(JOBS_YML, 'utf8');
    const regIdx = jobsYml.indexOf('    cap_harbor_regression:');
    const codexIdx = jobsYml.indexOf('    cap_harbor_codex:');
    expect(regIdx).toBeGreaterThan(-1);
    expect(codexIdx).toBeGreaterThan(regIdx);
    const regBlock = jobsYml.slice(regIdx, codexIdx);
    const nextJobAfterCodex = jobsYml.indexOf('\n    cap_', codexIdx + 20);
    const codexBlock =
      nextJobAfterCodex > codexIdx ? jobsYml.slice(codexIdx, nextJobAfterCodex) : jobsYml.slice(codexIdx);
    expect(regBlock).toMatch(/- name:\s*subagents_dir\b/);
    expect(regBlock).toContain('--subagents-dir');
    expect(codexBlock).not.toMatch(/- name:\s*subagents_dir\b/);
  });

  it('P3-3 commit 2 (BYO command + per-arm wiring): accepts 4-arm interleaved launch (U + factory-cc + 2 BYO command arms), discovers governed overlays, and launches via confirm', async () => {
    const appliedDigest = 'b'.repeat(64);
    const subagentsDir = '/Volumes/test_cat/cap_evals/study_config/subagents/factory-cc';
    const instrFile = '/Volumes/test_cat/cap_evals/study_config/instructions/factory-cc/CLAUDE.md';
    const goodDropinsDir = '/Volumes/test_cat/cap_evals/study_config/dropins/byo-ok';
    const reservedDropinsDir = '/Volumes/test_cat/cap_evals/study_config/dropins/byo-reserved';
    const byoACfg = '/Volumes/test_cat/cap_evals/study_config/byo/factory-a/config';
    const byoBCfg = `/Volumes/test_cat/cap_ops/inputs/dev/${appliedDigest}/byo/factory-b/config`;
    const reqFile = '/Volumes/test_cat/cap_evals/study_config/byo/factory-a/runtime.lock';
    const wheelhouseDir = '/Volumes/test_cat/cap_evals/study_config/byo/factory-a/wheelhouse';

    const h = startHarness({
      inputsDigest: appliedDigest,
      volumeDirs: {
        '/Volumes/test_cat/cap_evals/study_config/subagents': [{ name: 'factory-cc', is_directory: true }],
        [subagentsDir]: [{ name: 'reviewer.md' }],
        '/Volumes/test_cat/cap_evals/study_config/instructions': [{ name: 'factory-cc', is_directory: true }],
        '/Volumes/test_cat/cap_evals/study_config/instructions/factory-cc': [{ name: 'CLAUDE.md' }],
        '/Volumes/test_cat/cap_evals/study_config/dropins': [
          { name: 'byo-ok', is_directory: true },
          { name: 'byo-reserved', is_directory: true },
        ],
        [goodDropinsDir]: [{ name: '57-mcp.json' }, { name: '59-tools.json' }],
        [reservedDropinsDir]: [{ name: '56-trial-attribution.json' }],
        '/Volumes/test_cat/cap_evals/study_config/byo': [{ name: 'factory-a', is_directory: true }],
        '/Volumes/test_cat/cap_evals/study_config/byo/factory-a': [
          { name: 'config', is_directory: true },
          { name: 'wheelhouse', is_directory: true },
          { name: 'runtime.lock' },
        ],
        [byoACfg]: [{ name: 'driver.py' }, { name: 'AGENTS.md' }],
        [wheelhouseDir]: [{ name: 'demo_runtime-1.0.0-py3-none-any.whl' }],
        [`/Volumes/test_cat/cap_ops/inputs/dev/${appliedDigest}/byo`]: [{ name: 'factory-b', is_directory: true }],
        [`/Volumes/test_cat/cap_ops/inputs/dev/${appliedDigest}/byo/factory-b`]: [
          { name: 'config', is_directory: true },
        ],
        [byoBCfg]: [{ name: 'driver.py' }],
      },
    });

    // 1. Governed BYO overlay discovery omits reserved-dropin dir (56-trial-attribution.json) and returns valid overlays.
    const overlaysRes = await h.request('GET', '/api/cc/actions/byo-overlays');
    expect(overlaysRes.status).toBe(200);
    expect(overlaysRes.body.instructionsFiles).toEqual([
      { path: instrFile, label: 'factory-cc/CLAUDE.md', source: 'study_config' },
    ]);
    expect(overlaysRes.body.claudeDropinsDirs).toEqual([
      { path: goodDropinsDir, label: 'byo-ok', source: 'study_config' },
    ]);
    expect(overlaysRes.body.commandConfigDirs).toEqual([
      { path: byoACfg, label: 'factory-a/config', source: 'study_config' },
      { path: byoBCfg, label: 'factory-b/config', source: 'applied_inputs' },
    ]);
    expect(overlaysRes.body.commandRequirementsFiles).toEqual([
      { path: reqFile, label: 'factory-a/runtime.lock', source: 'study_config' },
    ]);
    expect(overlaysRes.body.commandWheelhouseDirs).toEqual([
      { path: wheelhouseDir, label: 'factory-a/wheelhouse', source: 'study_config' },
    ]);

    // 2. Interleaved 4-arm prepare + confirm (U + factory-cc + factory-byo-a + factory-byo-b) on local-task suite.
    const argvA = '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]';
    const argvB = '["/usr/local/bin/custom-agent","--mode","strict"]';
    const prepRes = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        arms: [
          {
            name: 'factory-cc',
            variant: 'study:factory-cc',
            subagents_dir: subagentsDir,
            instructions_file: instrFile,
          },
          {
            name: 'factory-byo-a',
            agent: 'command',
            variant: 'study:factory-byo-a',
            claude_dropins_dir: goodDropinsDir,
            command_argv_json: argvA,
            command_setup_requirements: reqFile,
            command_pip_find_links: wheelhouseDir,
            command_config_dir: byoACfg,
            command_env_allowlist: ['CAP_ARM_LABEL=env-val-not-in-summary'],
          },
          {
            name: 'factory-byo-b',
            agent: 'command',
            variant: 'study:factory-byo-b',
            claude_dropins_dir: goodDropinsDir,
            command_argv_json: argvB,
            command_config_dir: byoBCfg,
          },
        ],
      })
    );
    expect(prepRes.status).toBe(200);
    const card = prepRes.body.card as { params_summary: string; arms: Array<Record<string, unknown>> };
    expect(card.arms).toHaveLength(3);
    expect(card.params_summary).toContain(`arm[factory-cc]_instructions_file=${instrFile}`);
    expect(card.params_summary).toContain('arm[factory-byo-a]_agent=command');
    expect(card.params_summary).toContain(`arm[factory-byo-a]_command_config_dir=${byoACfg}`);
    expect(card.params_summary).not.toContain('env-val-not-in-summary'); // env allowlist values are not leaked into summary
    expect(card.arms[1].command_env_allowlist).toEqual(['CAP_ARM_LABEL']); // =VALUE stripped server-side before crossing the wire
    expect(JSON.stringify(card)).not.toContain('env-val-not-in-summary');

    const confRes = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepRes.body.confirm_token,
    });
    expect(confRes.status).toBe(200);
    const runNowCall = h.calls.spApi.find((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNowCall).toBeDefined();
    const jobParams = (runNowCall!.payload as { job_parameters: Record<string, string> }).job_parameters;
    const launchedArms = JSON.parse(jobParams.arms) as Array<Record<string, unknown>>;
    expect(launchedArms[0]).toMatchObject({
      name: 'factory-cc',
      subagents_dir: subagentsDir,
      instructions_file: instrFile,
    });
    expect(launchedArms[1]).toMatchObject({
      name: 'factory-byo-a',
      agent: 'command',
      claude_dropins_dir: goodDropinsDir,
      command_argv_json: argvA,
      command_setup_requirements: reqFile,
      command_pip_find_links: wheelhouseDir,
      command_config_dir: byoACfg,
      command_env_allowlist: ['CAP_ARM_LABEL=env-val-not-in-summary'],
    });
  });

  it('P3-3 commit 2: returns HTTP 400 before confirm for allow_apt_venv, boundary mismatches, bad argv/shells, reserved 56-trial-attribution.json, bad dropins, bad env, and TOCTOU', async () => {
    const appliedDigest = 'b'.repeat(64);
    const goodDropins = '/Volumes/test_cat/cap_evals/study_config/dropins/good';
    const reservedDropins = '/Volumes/test_cat/cap_evals/study_config/dropins/reserved';
    const override60Dropins = '/Volumes/test_cat/cap_evals/study_config/dropins/bad60';
    const clobber50Dropins = '/Volumes/test_cat/cap_evals/study_config/dropins/bad50';
    const subDirDropins = '/Volumes/test_cat/cap_evals/study_config/dropins/nested';
    const goodCfg = '/Volumes/test_cat/cap_evals/study_config/byo/ok/config';
    const validSubagents = '/Volumes/test_cat/cap_evals/study_config/subagents/cc-ok';
    const validInstr = '/Volumes/test_cat/cap_evals/study_config/instructions/cc-ok/CLAUDE.md';
    const validArgv = '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]';

    const volumeDirs: Record<string, Array<{ name: string; path?: string; is_directory?: boolean }>> = {
      [goodDropins]: [{ name: '57-extra.json' }, { name: '59-tools.json' }],
      [reservedDropins]: [{ name: '56-trial-attribution.json' }],
      [override60Dropins]: [{ name: '60-override.json' }],
      [clobber50Dropins]: [{ name: '50-gateway.json' }],
      [subDirDropins]: [{ name: '57-subdir.json', is_directory: true }],
      [goodCfg]: [{ name: 'driver.py' }],
      [validSubagents]: [{ name: 'reviewer.md' }],
      '/Volumes/test_cat/cap_evals/study_config/instructions/cc-ok': [{ name: 'CLAUDE.md' }],
    };
    const h = startHarness({ inputsDigest: appliedDigest, volumeDirs });

    // 1. allow_apt_venv / command_allow_apt_venv refused on top-level AND per-arm with HTTP 400.
    for (const aptKey of ['allow_apt_venv', 'command_allow_apt_venv']) {
      const topRes = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ [aptKey]: true }));
      expect(topRes.status, `top ${aptKey}`).toBe(400);
      expect(String(topRes.body.error)).toMatch(/allow_apt_venv/i);

      const armRes = await h.request(
        'POST',
        '/api/cc/actions/prepare',
        validLaunchBody({
          arms: [{ name: 'byo', agent: 'command', command_argv_json: validArgv, [aptKey]: true }],
        })
      );
      expect(armRes.status, `arm ${aptKey}`).toBe(400);
      expect(String(armRes.body.error)).toMatch(/allow_apt_venv/i);
    }

    // 2. command requires command_argv_json and refuses subagents_dir / instructions_file / mcp_servers.
    const missingArgv = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ arms: [{ name: 'byo-no-argv', agent: 'command' }] })
    );
    expect(missingArgv.status).toBe(400);
    expect(String(missingArgv.body.error)).toMatch(/requires command_argv_json/i);

    for (const badArm of [
      { name: 'byo-sub', agent: 'command', command_argv_json: validArgv, subagents_dir: validSubagents },
      { name: 'byo-instr', agent: 'command', command_argv_json: validArgv, instructions_file: validInstr },
      { name: 'byo-mcp', agent: 'command', command_argv_json: validArgv, mcp_servers: 'test_cat.mcp_tools.docs' },
    ]) {
      const res = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ arms: [badArm] }));
      expect(res.status, badArm.name).toBe(400);
    }

    // 3. Non-command arms refuse command_*; codex refuses instructions_file / claude_dropins_dir / agent='claude-code'.
    for (const badArm of [
      { name: 'cc-argv', command_argv_json: validArgv },
      { name: 'cc-cfg', command_config_dir: goodCfg },
      { name: 'cc-env', command_env_allowlist: ['FOO=bar'] },
      { name: 'cc-wrong-agent', agent: 'codex', model: 'anthropic/test_cat.cap_gateway.coding_opus' },
    ]) {
      const res = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ arms: [badArm] }));
      expect(res.status, badArm.name).toBe(400);
    }
    for (const badCodexArm of [
      { name: 'cx-instr', instructions_file: validInstr },
      { name: 'cx-drop', claude_dropins_dir: goodDropins },
      { name: 'cx-agent', agent: 'claude-code' },
    ]) {
      const res = await h.request(
        'POST',
        '/api/cc/actions/prepare',
        validLaunchBody({ job_key: 'cap_harbor_codex', arms: [badCodexArm] })
      );
      expect(res.status, badCodexArm.name).toBe(400);
    }

    // 4. Bad command_argv_json (shell, relative, /usr/bin, .., bare /opt, /usr/local/bin, newline) -> 400.
    for (const badArgv of [
      '',
      'not json',
      '{}',
      '[]',
      '[""]',
      '["/bin/sh","-c","id"]',
      '["/bin/bash","-c","id"]',
      '["/opt/bin/sh","-c","id"]',
      '["/usr/local/bin/bash","-c","id"]',
      '["/usr/bin/python3","-c","print(1)"]',
      '["python3","run.py"]',
      '["/opt/../bin/sh"]',
      '["/opt"]',
      '["/usr/local/bin"]',
      '["/opt/a/bin","bad\\narg"]',
    ]) {
      expect(() => validateCommandArgvJson(badArgv, 'command_argv_json'), badArgv).toThrow();
      const res = await h.request(
        'POST',
        '/api/cc/actions/prepare',
        validLaunchBody({ arms: [{ name: 'bad-argv', agent: 'command', command_argv_json: badArgv }] })
      );
      expect(res.status, `expected 400 for argv ${badArgv}`).toBe(400);
    }

    // 5. Bad command_env_allowlist (secrets, bad syntax, bad var name) -> 400.
    for (const badEnv of [
      ['DATABRICKS_TOKEN=abc'],
      ['ANTHROPIC_API_KEY=xyz'],
      ['CAP_CLIENT_SECRET=123'],
      ['MY_AUTH_HEADER=foo'],
      ['BAD-NAME=1'],
      ['NO_EQUALS'],
      ['FOO=bar\nbaz'],
    ]) {
      expect(() => validateCommandEnvAllowlist(badEnv, 'command_env_allowlist'), JSON.stringify(badEnv)).toThrow();
      const res = await h.request(
        'POST',
        '/api/cc/actions/prepare',
        validLaunchBody({
          arms: [{ name: 'bad-env', agent: 'command', command_argv_json: validArgv, command_env_allowlist: badEnv }],
        })
      );
      expect(res.status, `expected 400 for env ${JSON.stringify(badEnv)}`).toBe(400);
    }

    // 6. claude_dropins_dir: refuses 56-trial-attribution.json (reserved), 60-*, 50-*, subdirs, missing dir -> 400 before confirm.
    for (const badDrop of [
      reservedDropins,
      override60Dropins,
      clobber50Dropins,
      subDirDropins,
      '/Volumes/test_cat/cap_evals/study_config/dropins/missing-dir',
    ]) {
      const res = await h.request(
        'POST',
        '/api/cc/actions/prepare',
        validLaunchBody({
          arms: [{ name: 'bad-drop', agent: 'command', command_argv_json: validArgv, claude_dropins_dir: badDrop }],
        })
      );
      expect(res.status, `expected 400 for dropins ${badDrop}`).toBe(400);
    }

    // 7. Arbitrary paths (including https:// wheelhouse URLs) and missing files/dirs -> 400 before confirm.
    for (const badArm of [
      { name: 'bad-cfg', agent: 'command', command_argv_json: validArgv, command_config_dir: '/tmp/evil-cfg' },
      {
        name: 'bad-wh',
        agent: 'command',
        command_argv_json: validArgv,
        command_pip_find_links: 'https://evil.example/wheels',
      },
      {
        name: 'miss-cfg',
        agent: 'command',
        command_argv_json: validArgv,
        command_config_dir: '/Volumes/test_cat/cap_evals/study_config/byo/missing/config',
      },
      {
        name: 'miss-instr',
        instructions_file: '/Volumes/test_cat/cap_evals/study_config/instructions/cc-ok/MISSING.md',
      },
    ]) {
      const res = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ arms: [badArm] }));
      expect(res.status, badArm.name).toBe(400);
    }

    // 8. TOCTOU: reserved 56-trial-attribution.json added after prepare -> 400 at confirm with 0 audit writes & 0 run-now calls.
    const prepOk = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({
        arms: [
          { name: 'toctou-drop', agent: 'command', command_argv_json: validArgv, claude_dropins_dir: goodDropins },
        ],
      })
    );
    expect(prepOk.status).toBe(200);
    volumeDirs[goodDropins].push({ name: '56-trial-attribution.json' });
    const confBlocked = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepOk.body.confirm_token,
    });
    expect(confBlocked.status).toBe(400);
    expect(String(confBlocked.body.error)).toContain('56-trial-attribution.json');
    expect(h.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
    expect(h.calls.oboSql.filter((s) => /INSERT\s+INTO/i.test(s.statement))).toHaveLength(0);
  });

  it('P3-3 commit 2 parity: ALLOWED_ARM_SPEC_KEYS == sorted(arms.KEYS), 4-arm interleaved BYO arms parse via live cap_harbor.arms.parse, and argv/dropin/env rules match Python via CAP_HARBOR_PYTHON', () => {
    const subDir = '/Volumes/test_cat/cap_evals/study_config/subagents/factory-cc';
    const instrFile = '/Volumes/test_cat/cap_evals/study_config/instructions/factory-cc/CLAUDE.md';
    const dropinsDir = '/Volumes/test_cat/cap_evals/study_config/dropins/byo-ok';
    const cfgDir = '/Volumes/test_cat/cap_evals/study_config/byo/factory-a/config';
    const reqFile = '/Volumes/test_cat/cap_evals/study_config/byo/factory-a/runtime.lock';
    const wheelDir = '/Volumes/test_cat/cap_evals/study_config/byo/factory-a/wheelhouse';
    const argvA = '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]';
    const argvB = '["/usr/local/bin/custom-agent","--mode","strict"]';

    const validated = validatePrepareRequest(
      validLaunchBody({
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        arms: [
          { name: 'factory-cc', variant: 'study:factory-cc', subagents_dir: subDir, instructions_file: instrFile },
          {
            name: 'factory-byo-a',
            agent: 'command',
            variant: 'study:factory-byo-a',
            claude_dropins_dir: dropinsDir,
            command_argv_json: argvA,
            command_setup_requirements: reqFile,
            command_pip_find_links: wheelDir,
            command_config_dir: cfgDir,
            command_env_allowlist: ['CAP_ARM_LABEL=byo-a'],
          },
          {
            name: 'factory-byo-b',
            agent: 'command',
            variant: 'study:factory-byo-b',
            command_argv_json: argvB,
            command_config_dir: cfgDir,
          },
        ],
      }),
      'test_cat',
      'dev'
    );
    const jobParams = buildJobParameters(validated.params);

    const dropinSamples = [
      '56-trial-attribution.json',
      '56-extra.json',
      '57-mcp.json',
      '59-tools.json',
      '50-gateway.json',
      '55-mcp.json',
      '60-standard.json',
      '61-after.json',
      '99-override.json',
    ];
    const argvSamples = [
      argvA,
      argvB,
      '["/bin/sh","-c","echo hi"]',
      '["/usr/bin/python3","-c","print(1)"]',
      '["/opt/../bin/sh"]',
      '["python3","-m","agent"]',
      '[]',
    ];
    const envSamples: string[][] = [
      ['CAP_ARM_LABEL=byo-a', 'LOG_LEVEL=info'],
      ['MY_API_TOKEN=nope'],
      ['DB_PASSWORD=nope'],
      ['BAD-NAME=1'],
      ['NO_EQUALS_SIGN'],
    ];

    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'evals/harbor'))})`,
      'import harbor_job',
      'from cap_harbor import arms, command_agent, databricks_sandbox',
      'payload = json.loads(sys.stdin.read())',
      'parsed = arms.parse(',
      '    payload["jobParams"]["arms"],',
      '    run_id="job-303-byo",',
      '    model="anthropic/test_cat.cap_gateway.coding_default",',
      '    skills=[],',
      '    mcp_servers=[],',
      '    variant="",',
      '    n_concurrent=2,',
      '    variant_pattern=harbor_job.VARIANT,',
      '    agent="claude-code",',
      ')',
      'dropin_checks = {}',
      'for name in payload["dropinSamples"]:',
      '    ok = (name not in databricks_sandbox._RESERVED_CLAUDE_DROPIN_NAMES) and bool(databricks_sandbox._CLAUDE_EXTRA_DROPIN_NAME.fullmatch(name))',
      '    dropin_checks[name] = ok',
      'argv_checks = {}',
      'for raw in payload["argvSamples"]:',
      '    try:',
      '        command_agent.validate_command_argv(raw)',
      '        argv_checks[raw] = True',
      '    except ValueError:',
      '        argv_checks[raw] = False',
      'env_checks = []',
      'for items in payload["envSamples"]:',
      '    try:',
      '        command_agent.validate_env_allowlist(items)',
      '        env_checks.append(True)',
      '    except ValueError:',
      '        env_checks.append(False)',
      'print(json.dumps({',
      '    "keys": sorted(arms.KEYS),',
      '    "reserved_dropins": sorted(databricks_sandbox._RESERVED_CLAUDE_DROPIN_NAMES),',
      '    "dropin_checks": dropin_checks,',
      '    "argv_checks": argv_checks,',
      '    "env_checks": env_checks,',
      '    "arms": [{',
      '        "name": a.name,',
      '        "agent": a.agent,',
      '        "subagents_dir": a.subagents_dir,',
      '        "instructions_file": a.instructions_file,',
      '        "claude_dropins_dir": a.claude_dropins_dir,',
      '        "command_argv_json": a.command_argv_json,',
      '        "command_setup_requirements": a.command_setup_requirements,',
      '        "command_pip_find_links": a.command_pip_find_links,',
      '        "command_config_dir": a.command_config_dir,',
      '        "command_env_allowlist": list(a.command_env_allowlist),',
      '    } for a in parsed],',
      '}))',
    ].join('\n');

    const runHarborPython = (): string => {
      const override = process.env.CAP_HARBOR_PYTHON?.trim();
      const venvPy = path.join(os.homedir(), '.cap-dev', '.venv-evals-v026', 'bin', 'python');
      const candidates = override ? [override] : [...(fs.existsSync(venvPy) ? [venvPy] : []), 'python3'];
      const errors: string[] = [];
      for (const bin of candidates) {
        try {
          return execFileSync(bin, ['-I', '-c', pyScript], {
            input: JSON.stringify({ jobParams, dropinSamples, argvSamples, envSamples }),
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${JSON.stringify(bin)}: ${msg}`);
        }
      }
      throw new Error(
        `cap_harbor.arms, command_agent, databricks_sandbox, and harbor_job are required for P3-3 commit 2 parity (tried ${candidates.map((c) => JSON.stringify(c)).join(', ')}; set CAP_HARBOR_PYTHON): ${errors.join(' | ')}`
      );
    };

    const py = JSON.parse(runHarborPython()) as {
      keys: string[];
      reserved_dropins: string[];
      dropin_checks: Record<string, boolean>;
      argv_checks: Record<string, boolean>;
      env_checks: boolean[];
      arms: Array<Record<string, unknown>>;
    };

    // 1. Exact arm key parity: ALLOWED_ARM_SPEC_KEYS == sorted(arms.KEYS) (allow_apt_venv excluded).
    expect(Array.from(ALLOWED_ARM_SPEC_KEYS).sort()).toEqual(py.keys);
    expect(py.keys).not.toContain('allow_apt_venv');
    expect(py.keys).not.toContain('command_allow_apt_venv');

    // 2. Exact reserved drop-in & 5[6-9]-*.json filename parity.
    expect(Array.from(RESERVED_CLAUDE_DROPIN_NAMES).sort()).toEqual(py.reserved_dropins);
    for (const name of dropinSamples) {
      const tsOk = validateClaudeDropinFilename(name) === null;
      expect(tsOk, `dropin parity mismatch on ${name}`).toBe(py.dropin_checks[name]);
    }
    expect(CLAUDE_EXTRA_DROPIN_NAME_RE.test('57-mcp.json')).toBe(true);

    // 3. Exact argv & env_allowlist parity against live command_agent validators.
    for (const raw of argvSamples) {
      let tsOk = false;
      try {
        validateCommandArgvJson(raw, 'command_argv_json');
        tsOk = true;
      } catch {
        tsOk = false;
      }
      expect(tsOk, `argv parity mismatch on ${raw}`).toBe(py.argv_checks[raw]);
    }
    envSamples.forEach((items, idx) => {
      let tsOk = false;
      try {
        validateCommandEnvAllowlist(items, 'command_env_allowlist');
        tsOk = true;
      } catch {
        tsOk = false;
      }
      expect(tsOk, `env_allowlist parity mismatch on ${JSON.stringify(items)}`).toBe(py.env_checks[idx]);
    });

    // 4. Exact 4-arm interleaved parse output from live Python arms.parse.
    expect(py.arms).toEqual([
      {
        name: 'current',
        agent: 'claude-code',
        subagents_dir: '',
        instructions_file: '',
        claude_dropins_dir: '',
        command_argv_json: '',
        command_setup_requirements: '',
        command_pip_find_links: '',
        command_config_dir: '',
        command_env_allowlist: [],
      },
      {
        name: 'factory-cc',
        agent: 'claude-code',
        subagents_dir: subDir,
        instructions_file: instrFile,
        claude_dropins_dir: '',
        command_argv_json: '',
        command_setup_requirements: '',
        command_pip_find_links: '',
        command_config_dir: '',
        command_env_allowlist: [],
      },
      {
        name: 'factory-byo-a',
        agent: 'command',
        subagents_dir: '',
        instructions_file: '',
        claude_dropins_dir: dropinsDir,
        command_argv_json: argvA,
        command_setup_requirements: reqFile,
        command_pip_find_links: wheelDir,
        command_config_dir: cfgDir,
        command_env_allowlist: ['CAP_ARM_LABEL=byo-a'],
      },
      {
        name: 'factory-byo-b',
        agent: 'command',
        subagents_dir: '',
        instructions_file: '',
        claude_dropins_dir: '',
        command_argv_json: argvB,
        command_setup_requirements: '',
        command_pip_find_links: '',
        command_config_dir: cfgDir,
        command_env_allowlist: [],
      },
    ]);
  }, 20_000);
});
