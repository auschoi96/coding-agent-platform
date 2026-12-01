import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { ApiCall, AsUser, SqlRunner } from '../install-record';
import type { AppActionsEnv, KitEnv } from '../kit';
import { queryDailySpendUsdObo } from './broker';
import { ActionConfirmStore } from './confirm';
import { registerActionRoutes } from './routes';

const TEST_ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  kitFolder: '/Workspace/kit',
  target: 'dev',
  probeAppId: 'probe-1',
  workspaceUrl: 'https://example.databricks.com',
  warehouse: 'wh-123',
};

const ENABLED_ACTIONS_ENV = (): AppActionsEnv => ({
  allowEvalLaunchRaw: 'true',
  maxLaunchUsdRaw: '15',
  dailyUsdCapRaw: '30',
});

function encodeResourcesJson(ids: Record<string, string>) {
  const state: Record<string, { __id__: string }> = {};
  for (const [k, id] of Object.entries(ids)) {
    state[`resources.${k}`] = { __id__: id };
  }
  return {
    content: Buffer.from(JSON.stringify({ state }), 'utf8').toString('base64'),
  };
}

function validLaunchBody(overrides: Record<string, unknown> = {}) {
  return {
    action_name: 'launch_eval_run',
    params: {
      job_key: 'cap_harbor_regression',
      suite: 'evals/suites/calibrated.yaml',
      arms: ['coding_default'],
      attempts: 3,
      n_concurrent: 2,
      estimated_cost_usd: 4.5,
      reason: 'Verify baseline',
      target_part: 'coding_default',
      ...overrides,
    },
  };
}

interface HarnessOptions {
  actionsEnv?: () => AppActionsEnv;
  oboUser?: string;
  dailySpentUsd?: number;
  activeRuns?: Array<Record<string, unknown>>;
  activeRunsError?: Error;
  selectError?: Error;
  insertError?: Error;
  postLaunchInsertError?: Error;
  runNowError?: Error;
  scimMembers?: Array<{ display?: string; userName?: string }>;
  confirmStore?: ActionConfirmStore;
}

type RouteHandler = (req: Request, res: Response) => unknown;

function createFakeApp() {
  const routes = new Map<string, RouteHandler>();
  const rawApp: unknown = {
    get: (path: string, handler: RouteHandler) => {
      routes.set(`GET ${path}`, handler);
    },
    post: (path: string, handler: RouteHandler) => {
      routes.set(`POST ${path}`, handler);
    },
  };
  return { app: rawApp as Application, routes };
}

async function invokeRoute(
  routes: Map<string, RouteHandler>,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json', 'x-cap-request': '1' }
): Promise<{ status: number; body: Record<string, unknown> }> {
  const handler = routes.get(`${method} ${path}`);
  if (!handler) throw new Error(`Route not registered: ${method} ${path}`);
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
  const oboRunSql: SqlRunner = (statement, params = {}) => {
    calls.oboSql.push({ statement, params, insideAsUser });
    if (!insideAsUser) {
      return Promise.reject(new Error('SQL MUST run inside asUser (OBO)'));
    }
    if (/SELECT\s+current_user\(\)/i.test(statement)) {
      return Promise.resolve([[opts.oboUser ?? 'approver@example.com']]);
    }
    if (/FROM\s+IDENTIFIER\(:tbl\)/i.test(statement)) {
      if (opts.selectError) return Promise.reject(opts.selectError);
      return Promise.resolve([[String(opts.dailySpentUsd ?? 0)]]);
    }
    if (/INSERT\s+INTO\s+IDENTIFIER\(:tbl\)/i.test(statement)) {
      insertCount += 1;
      if (insertCount === 1 && opts.insertError) return Promise.reject(opts.insertError);
      if (insertCount === 2 && opts.postLaunchInsertError) return Promise.reject(opts.postLaunchInsertError);
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  };

  const spApiCall: ApiCall = (method, path, query, payload) => {
    calls.spApi.push({ method, path, query, payload, insideAsUser });
    if (insideAsUser) {
      return Promise.reject(new Error('SP API call MUST NOT run inside asUser'));
    }
    if (path === '/api/2.0/preview/scim/v2/Groups') {
      if (opts.scimMembers) {
        return Promise.resolve({
          Resources: [{ displayName: 'cap-approvers-123-dev', members: opts.scimMembers }],
        });
      }
      return Promise.resolve({ Resources: [] });
    }
    if (path === '/api/2.0/workspace/export') {
      return Promise.resolve(
        encodeResourcesJson({
          'jobs.cap_harbor_regression': '11111',
          'jobs.cap_harbor_codex': '22222',
        })
      );
    }
    if (path === '/api/2.2/jobs/runs/list') {
      if (opts.activeRunsError) return Promise.reject(opts.activeRunsError);
      return Promise.resolve({ runs: opts.activeRuns ?? [] });
    }
    if (path === '/api/2.2/jobs/run-now') {
      if (opts.runNowError) return Promise.reject(opts.runNowError);
      return Promise.resolve({ run_id: 998877 });
    }
    return Promise.reject(new Error(`Unexpected SP path: ${path}`));
  };

  registerActionRoutes(app, asUser, TEST_ENV, {
    actionsEnv: opts.actionsEnv ?? ENABLED_ACTIONS_ENV,
    oboRunSql,
    spApiCall,
    confirmStore: opts.confirmStore ?? new ActionConfirmStore(),
  });

  const request = (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-CAP-Request': '1' }
  ) => invokeRoute(routes, method, path, body, headers);

  return { calls, request };
}

describe('App Actions Broker (launch_eval_run)', () => {
  it('fresh install, no data: allow_eval_launch=false and 0 rows in app_actions_v1 reports disabled cleanly and refuses launch with zero jobs/run-now calls', async () => {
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
    expect(String(conf.body.error)).toContain('bundles.admin.allow_eval_launch');

    const runNowCalls = h.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNowCalls).toHaveLength(0);
  });

  it('completes prepare -> confirm happy path, writes started before run-now via OBO, and records succeeded', async () => {
    const h = startHarness({ dailySpentUsd: 5 });

    const prep = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(prep.status).toBe(200);
    expect(typeof prep.body.confirm_token).toBe('string');
    const card = prep.body.card as Record<string, unknown>;
    expect(card.target_resource).toBe('cap_harbor_regression:11111');
    expect(card.audit_notice).toContain('cap_obs.app_actions_v1');

    const conf = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(200);
    expect(conf.body.run_id).toBe('998877');
    expect(conf.body.job_id).toBe('11111');
    expect(conf.body.result_ref).toBe('https://example.databricks.com/jobs/11111/runs/998877');

    const inserts = h.calls.oboSql.filter((c) => /INSERT\s+INTO/i.test(c.statement));
    expect(inserts).toHaveLength(2);
    expect(inserts[0].params.status).toBe('started');
    expect(inserts[0].insideAsUser).toBe(true);
    expect(inserts[1].params.status).toBe('succeeded');
    expect(inserts[1].params.result_run_id).toBe('998877');

    const runNow = h.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now');
    expect(runNow).toHaveLength(1);
    expect(runNow[0].insideAsUser).toBe(false);
    expect(runNow[0].payload).toEqual({
      job_id: 11111,
      job_parameters: {
        suite: 'evals/suites/calibrated.yaml',
        arms: 'coding_default',
        attempts: '3',
        n_concurrent: '2',
      },
    });
  });

  it('refuses fail-closed for kill flag values other than exact "true" and missing/invalid spend caps', async () => {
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
  });

  it('refuses arbitrary URLs/methods/job_id, disallowed job_key, invalid suite, arms!=1, and out-of-bounds attempts/concurrency', async () => {
    const h = startHarness();

    const badPayloads: Array<Record<string, unknown>> = [
      { action_name: 'run_arbitrary', params: validLaunchBody().params },
      { action_name: 'launch_eval_run', url: 'https://evil.invalid', params: validLaunchBody().params },
      { action_name: 'launch_eval_run', method: 'DELETE', params: validLaunchBody().params },
      validLaunchBody({ job_id: '99999' }),
      validLaunchBody({ job_parameters: { foo: 'bar' } }),
      validLaunchBody({ job_key: 'cap_harbor_on_change' }),
      validLaunchBody({ job_key: 'cap_deploy' }),
      validLaunchBody({ suite: '../secret.yaml' }),
      validLaunchBody({ suite: '/abs/evals/suites/a.yaml' }),
      validLaunchBody({ suite: 'evals/suites\\a.yaml' }),
      validLaunchBody({ suite: 'evals/suites/a\u200B.yaml' }),
      validLaunchBody({ suite: 'other/suites/a.yaml' }),
      validLaunchBody({ arms: ['a', 'b'] }),
      validLaunchBody({ arms: [] }),
      validLaunchBody({ arms: ['bad arm!'] }),
      validLaunchBody({ attempts: 0 }),
      validLaunchBody({ attempts: 6 }),
      validLaunchBody({ attempts: 2.5 }),
      validLaunchBody({ n_concurrent: 0 }),
      validLaunchBody({ n_concurrent: 5 }),
      validLaunchBody({ estimated_cost_usd: -0.01 }),
    ];

    for (const payload of badPayloads) {
      const res = await h.request('POST', '/api/cc/actions/prepare', payload);
      expect(res.status).toBe(400);
    }
  });

  it('enforces per-launch and 24h daily spend caps and requires explicit ack for unknown (null) cost', async () => {
    const h = startHarness({ dailySpentUsd: 26 });

    const overLaunch = await h.request(
      'POST',
      '/api/cc/actions/prepare',
      validLaunchBody({ estimated_cost_usd: 15.01 })
    );
    expect(overLaunch.status).toBe(403);
    expect(String(overLaunch.body.error)).toContain('15.01');
    expect(String(overLaunch.body.error)).toContain('15.00');

    const overDaily = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ estimated_cost_usd: 5 }));
    expect(overDaily.status).toBe(403);
    expect(String(overDaily.body.error)).toContain('26.00');
    expect(String(overDaily.body.error)).toContain('30.00');

    // Unknown cost (null) is NEVER treated as $0 and requires explicit acknowledge_unknown_cost: true
    const prepNull = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ estimated_cost_usd: null }));
    expect(prepNull.status).toBe(200);
    const card = prepNull.body.card as Record<string, unknown>;
    expect(card.estimated_cost_usd).toBeNull();
    expect(card.requires_unknown_cost_ack).toBe(true);
    expect(String(card.unknown_cost_warning)).toContain('never treated as $0');

    const confNoAck = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepNull.body.confirm_token,
    });
    expect(confNoAck.status).toBe(400);

    // Prepare fresh token and confirm WITH explicit ack
    const prepNull2 = await h.request('POST', '/api/cc/actions/prepare', validLaunchBody({ estimated_cost_usd: null }));
    const confAck = await h.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prepNull2.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(confAck.status).toBe(200);
    expect(confAck.body.estimated_cost_usd).toBeNull();
  });

  it('refuses with 409 when an active run exists or 502 when active-run check errors', async () => {
    const hActive = startHarness({
      activeRuns: [{ run_id: 555123, state: { life_cycle_state: 'RUNNING' } }],
    });
    const res = await hActive.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toContain('555123');

    const hErr = startHarness({ activeRunsError: new Error('jobs api timeout') });
    const resErr = await hErr.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(resErr.status).toBe(502);
  });

  it('enforces CSRF header, single-use replay protection, and user binding', async () => {
    let currentUser = 'alice@example.com';
    const { app, routes } = createFakeApp();
    const store = new ActionConfirmStore();
    registerActionRoutes(app, async (_req, fn) => fn(), TEST_ENV, {
      actionsEnv: ENABLED_ACTIONS_ENV,
      confirmStore: store,
      oboRunSql: (sql) => {
        if (/current_user/i.test(sql)) return Promise.resolve([[currentUser]]);
        if (/FROM/i.test(sql)) return Promise.resolve([['0']]);
        return Promise.resolve([]);
      },
      spApiCall: (_m, path) => {
        if (path.includes('workspace/export')) {
          return Promise.resolve(encodeResourcesJson({ 'jobs.cap_harbor_regression': '11111' }));
        }
        if (path.includes('runs/list')) return Promise.resolve({ runs: [] });
        if (path.includes('run-now')) return Promise.resolve({ run_id: 42 });
        return Promise.resolve({ Resources: [] });
      },
    });

    // Missing CSRF header -> 400
    const noCsrf = await invokeRoute(routes, 'POST', '/api/cc/actions/prepare', validLaunchBody(), {
      'Content-Type': 'application/json',
    });
    expect(noCsrf.status).toBe(400);

    // Prepare as Alice
    const prepRes = await invokeRoute(routes, 'POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(prepRes.status).toBe(200);
    const token = prepRes.body.confirm_token as string;

    // Bob tries to use Alice's token -> 403
    currentUser = 'bob@example.com';
    const bobRes = await invokeRoute(routes, 'POST', '/api/cc/actions/confirm', { confirm_token: token });
    expect(bobRes.status).toBe(403);

    // Alice confirms -> 200
    currentUser = 'alice@example.com';
    const okRes = await invokeRoute(routes, 'POST', '/api/cc/actions/confirm', { confirm_token: token });
    expect(okRes.status).toBe(200);

    // Alice replays same token -> 409
    const replayRes = await invokeRoute(routes, 'POST', '/api/cc/actions/confirm', { confirm_token: token });
    expect(replayRes.status).toBe(409);
  });

  it('refuses launch with ZERO jobs/run-now calls when app_actions_v1 is missing (upgrade-order) or permission denied', async () => {
    const missingTableErr = Object.assign(new Error('TABLE_OR_VIEW_NOT_FOUND: app_actions_v1'), {
      errorCode: 'TABLE_OR_VIEW_NOT_FOUND',
    });
    const hMissing = startHarness({ insertError: missingTableErr });

    const prep1 = await hMissing.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    expect(prep1.status).toBe(200);
    const conf1 = await hMissing.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prep1.body.confirm_token,
    });
    expect(conf1.status).toBe(503);
    expect(String(conf1.body.error)).toContain(
      'Upgrade still in progress: cap_obs.app_actions_v1 is not available yet'
    );
    expect(hMissing.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);

    const permErr = Object.assign(new Error('PERMISSION_DENIED: User does not have MODIFY on app_actions_v1'), {
      errorCode: 'PERMISSION_DENIED',
    });
    const hPerm = startHarness({ insertError: permErr });

    const prep2 = await hPerm.request('POST', '/api/cc/actions/prepare', validLaunchBody());
    const conf2 = await hPerm.request('POST', '/api/cc/actions/confirm', {
      confirm_token: prep2.body.confirm_token,
    });
    expect(conf2.status).toBe(403);
    expect(String(conf2.body.error)).toContain('cap-approvers-');
    expect(hPerm.calls.spApi.filter((c) => c.path === '/api/2.2/jobs/run-now')).toHaveLength(0);
  });

  it('24h daily spend SQL groups by action_id and excludes failed actions so started+succeeded is never double-counted', async () => {
    const spy = vi.fn((_sql: string, _params?: Record<string, string>) => Promise.resolve([['12.5']]));
    const spent = await queryDailySpendUsdObo(spy, 'test_cat.cap_obs.app_actions_v1');
    expect(spent).toBe(12.5);
    const [sql, params] = spy.mock.calls[0];
    expect(sql).toContain('GROUP BY action_id');
    expect(sql).toContain("status = 'failed'");
    expect(sql).toContain('WHERE has_failed = 0');
    expect(params?.tbl).toBe('test_cat.cap_obs.app_actions_v1');
  });
});
