import type { Application, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import type { AppActionsEnv, KitEnv } from '@app/server/kit';
import {
  buildGateRepairPayload,
  buildRepairJobParameters,
  extractLatestRepairId,
  verifyKitEvalJobForRun,
} from '@app/server/actions/rejudge';
import { registerActionRoutes } from '@app/server/actions/routes';

const EVAL_APP_ID = '4add3898-8861-4108-b452-fa3dc9f15d63';
const WORKSPACE_ID = '7474657563102408';

const BASE_ENV: KitEnv & { warehouse: string } = {
  catalog: 'final_harness_kit',
  kitFolder: '/Users/cap/kit',
  target: 'prod',
  probeAppId: 'probe-1',
  workspaceUrl: 'https://example.databricks.com',
  warehouse: '0000111122223333',
  workspaceId: WORKSPACE_ID,
  evalAppId: EVAL_APP_ID,
};

const BASE_ACTIONS_ENV: AppActionsEnv = {
  allowEvalLaunchRaw: 'true',
  maxLaunchUsdRaw: '50',
  dailyUsdCapRaw: '200',
};

// Matches real `databricks jobs get-run 338473953304692 --include-history -o json` shape.
function makeRunResponse(overrides: Record<string, unknown> = {}) {
  return {
    run_id: 338473953304692,
    job_id: 148822448703866,
    run_name: 'cap-harbor-regression',
    run_page_url: 'https://example.databricks.com/jobs/148822448703866/runs/338473953304692',
    state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS', state_message: '' },
    job_parameters: [
      { name: 'suite', default: 'suites/calibrated.yaml', value: 'envs/prod/suites/custom-eval.yaml' },
      { name: 'agent', default: 'claude-code' },
      {
        name: 'model',
        default: 'anthropic/final_harness_kit.cap_gateway.coding_default',
        value: 'anthropic/final_harness_kit.cap_gateway.coding_sonnet_eval',
      },
      { name: 'attempts', default: '5', value: '8' },
      { name: 'n_concurrent', default: '4', value: '10' },
      { name: 'baseline_run_ids', default: '' },
      { name: 'variant', default: '', value: '' },
      { name: 'arms', default: '', value: '[{"name":"cand-a","skills":"skills/demo/v1"}]' },
      { name: 'suite_role', default: '', value: 'value' },
      { name: 'launch_mode', default: '', value: 'measure_first' },
      { name: 'pre_registered_claim', default: '', value: 'better' },
    ],
    tasks: [
      {
        task_key: 'harbor',
        run_id: 780313501395859,
        state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
      },
      {
        task_key: 'integrity',
        run_id: 845598519697657,
        state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
      },
      {
        task_key: 'gate',
        run_id: 573299859878288,
        start_time: 1000,
        attempt_number: 0,
        state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
      },
    ],
    repair_history: [
      {
        type: 'ORIGINAL',
        id: null,
        start_time: 1796879997928,
        end_time: 1796883027839,
        state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
      },
    ],
    ...overrides,
  };
}

function makeJobResponse(overrides: Record<string, unknown> = {}) {
  return {
    job_id: 148822448703866,
    settings: {
      name: 'cap-harbor-regression',
      run_as: { service_principal_name: EVAL_APP_ID },
      tasks: [{ task_key: 'harbor' }, { task_key: 'integrity' }, { task_key: 'gate' }],
      ...(typeof overrides.settings === 'object' && overrides.settings !== null ? overrides.settings : {}),
    },
    ...overrides,
  };
}

type RouteHandler = (req: Request, res: Response) => unknown;

interface HarnessOpts {
  user?: string;
  isApprover?: boolean;
  sqlError?: Error;
  actionsEnv?: Partial<AppActionsEnv>;
  env?: Partial<KitEnv & { warehouse: string }>;
  runResponse?: Record<string, unknown>;
  jobResponse?: Record<string, unknown>;
  repairResponse?: Record<string, unknown>;
}

function asType<T>(v: unknown): T {
  return v as T;
}

function makeHarness(opts: HarnessOpts = {}) {
  const sqlCalls: Array<{ statement: string; params: Record<string, unknown>; insideAsUser: boolean }> = [];
  const spCalls: Array<{
    method: string;
    path: string;
    query?: Record<string, string>;
    payload?: unknown;
    insideAsUser: boolean;
  }> = [];
  let insideAsUser = false;

  const oboRunSql: SqlRunner = (statement, params = {}) => {
    sqlCalls.push({ statement, params, insideAsUser });
    if (!insideAsUser) {
      return Promise.reject(new Error('OBO SQL MUST run inside asUser'));
    }
    if (opts.sqlError) return Promise.reject(opts.sqlError);
    if (/current_user\(\)/i.test(statement)) {
      return Promise.resolve([[opts.user ?? 'admin@example.com']]);
    }
    if (/is_account_group_member/i.test(statement)) {
      return Promise.resolve([[opts.isApprover === false ? 'false' : 'true']]);
    }
    return Promise.reject(new Error(`Unexpected SQL statement in rejudge test: ${statement}`));
  };

  const spApiCall: ApiCall = (method, apiPath, query, payload) => {
    spCalls.push({ method, path: apiPath, query, payload, insideAsUser });
    if (insideAsUser) {
      return Promise.reject(new Error('SP API call MUST NOT run inside asUser'));
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/runs/get') {
      return Promise.resolve(opts.runResponse ?? makeRunResponse());
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/get') {
      return Promise.resolve(opts.jobResponse ?? makeJobResponse());
    }
    if (method === 'POST' && apiPath === '/api/2.2/jobs/runs/repair') {
      return Promise.resolve(opts.repairResponse ?? { repair_id: 900123456789 });
    }
    return Promise.reject(new Error(`Unexpected SP call: ${method} ${apiPath}`));
  };

  const registered: Array<{ method: 'GET' | 'POST'; pattern: string; handler: RouteHandler }> = [];
  const mockApp = asType<Application>({
    get(pattern: string, handler: RouteHandler) {
      registered.push({ method: 'GET', pattern, handler });
    },
    post(pattern: string, handler: RouteHandler) {
      registered.push({ method: 'POST', pattern, handler });
    },
  });

  const asUser: AsUser = async (_req, fn) => {
    insideAsUser = true;
    try {
      return await fn();
    } finally {
      insideAsUser = false;
    }
  };

  registerActionRoutes(
    mockApp,
    asUser,
    { ...BASE_ENV, ...(opts.env ?? {}) },
    {
      spApiCall,
      oboRunSql,
      actionsEnv: () => ({ ...BASE_ACTIONS_ENV, ...(opts.actionsEnv ?? {}) }),
    }
  );

  async function request(
    method: 'GET' | 'POST',
    rawUrl: string,
    body?: unknown,
    headers: Record<string, string> = { 'content-type': 'application/json', 'x-cap-request': '1' }
  ) {
    const [pathname, qs = ''] = rawUrl.split('?');
    const query: Record<string, string> = {};
    if (qs) {
      for (const [k, v] of new URLSearchParams(qs).entries()) {
        query[k] = v;
      }
    }

    let matchedHandler: RouteHandler | null = null;
    const params: Record<string, string> = {};
    for (const r of registered) {
      if (r.method !== method) continue;
      if (r.pattern === pathname) {
        matchedHandler = r.handler;
        break;
      }
      const patParts = r.pattern.split('/');
      const urlParts = pathname.split('/');
      if (patParts.length !== urlParts.length) continue;
      let ok = true;
      const captured: Record<string, string> = {};
      for (let i = 0; i < patParts.length; i++) {
        if (patParts[i].startsWith(':')) {
          captured[patParts[i].slice(1)] = decodeURIComponent(urlParts[i]);
        } else if (patParts[i] !== urlParts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        Object.assign(params, captured);
        matchedHandler = r.handler;
        break;
      }
    }
    if (!matchedHandler) throw new Error(`No route registered for ${method} ${pathname}`);

    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) lowerHeaders[k.toLowerCase()] = v;

    let statusCode = 200;
    let jsonBody: unknown = null;
    const req = asType<Request>({
      body,
      params,
      query,
      header(name: string) {
        return lowerHeaders[name.toLowerCase()];
      },
      is(type: string) {
        const ct = lowerHeaders['content-type'] ?? '';
        return ct.toLowerCase().includes(type.toLowerCase()) ? type : false;
      },
    });
    const res = asType<Response>({
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(data: unknown) {
        jsonBody = data;
        return res;
      },
    });

    await matchedHandler(req, res);
    return { status: statusCode, body: jsonBody as Record<string, unknown> };
  }

  return { request, sqlCalls, spCalls };
}

describe('rejudge pure helpers', () => {
  it('converts get-run job_parameters into a flat object preserving explicit overrides (never resetting to defaults)', () => {
    const run = makeRunResponse();
    const params = buildRepairJobParameters(run.job_parameters);
    expect(params).toEqual({
      suite: 'envs/prod/suites/custom-eval.yaml',
      agent: 'claude-code',
      model: 'anthropic/final_harness_kit.cap_gateway.coding_sonnet_eval',
      attempts: '8',
      n_concurrent: '10',
      baseline_run_ids: '',
      variant: '',
      arms: '[{"name":"cand-a","skills":"skills/demo/v1"}]',
      suite_role: 'value',
      launch_mode: 'measure_first',
      pre_registered_claim: 'better',
    });
    expect(params.attempts).toBe('8');
    expect(params.n_concurrent).toBe('10');
    expect(params.suite).toBe('envs/prod/suites/custom-eval.yaml');
  });

  it('extractLatestRepairId omits on 1st repair and selects newest REPAIR entry on 2nd+ repair', () => {
    expect(extractLatestRepairId(undefined)).toBeUndefined();
    expect(extractLatestRepairId([{ type: 'ORIGINAL', id: null, start_time: 100 }])).toBeUndefined();
    expect(
      extractLatestRepairId([
        { type: 'ORIGINAL', id: null, start_time: 100 },
        { type: 'REPAIR', id: 269745197553625, start_time: 200 },
      ])
    ).toBe(269745197553625);
    expect(
      extractLatestRepairId([
        { type: 'ORIGINAL', id: null, start_time: 100 },
        { type: 'REPAIR', id: 20001, start_time: 500 },
        { type: 'REPAIR', id: 20003, start_time: 900 },
        { type: 'REPAIR', id: 20002, start_time: 700 },
      ])
    ).toBe(20003);
  });

  it('buildGateRepairPayload includes exact job_parameters, rerun_tasks=["gate"] only, and conditional latest_repair_id', () => {
    const first = buildGateRepairPayload(makeRunResponse(), 338473953304692);
    expect(first.run_id).toBe(338473953304692);
    expect(first.rerun_tasks).toEqual(['gate']);
    expect(first.job_parameters.attempts).toBe('8');
    expect(first.job_parameters.suite).toBe('envs/prod/suites/custom-eval.yaml');
    expect('latest_repair_id' in first).toBe(false);

    const second = buildGateRepairPayload(
      makeRunResponse({
        repair_history: [
          { type: 'ORIGINAL', id: null, start_time: 100 },
          { type: 'REPAIR', id: 269745197553625, start_time: 200 },
        ],
      }),
      338473953304692
    );
    expect(second.rerun_tasks).toEqual(['gate']);
    expect(second.latest_repair_id).toBe(269745197553625);
    expect(second.job_parameters.attempts).toBe('8');
    expect(() => buildRepairJobParameters([{ name: 'bad', value: { nested: true } }])).toThrow(/non-scalar value/i);
  });

  it('verifyKitEvalJobForRun accepts all 3 kit eval jobs and refuses non-kit, wrong run_as, or missing tasks', () => {
    for (const name of ['cap-harbor-regression', 'cap-harbor-codex', 'cap-harbor-terminus']) {
      expect(
        verifyKitEvalJobForRun(
          makeJobResponse({
            settings: { name, run_as: { service_principal_name: EVAL_APP_ID }, tasks: [{ task_key: 'gate' }] },
          }),
          '1488',
          EVAL_APP_ID
        )
      ).toBe(name);
    }
    expect(() =>
      verifyKitEvalJobForRun(
        makeJobResponse({ settings: { name: 'some-other-job', run_as: { service_principal_name: EVAL_APP_ID } } }),
        '999',
        EVAL_APP_ID
      )
    ).toThrow(/non-kit job/i);
    expect(() =>
      verifyKitEvalJobForRun(
        makeJobResponse({
          settings: { name: 'cap-harbor-regression', run_as: { service_principal_name: 'wrong-sp' } },
        }),
        '999',
        EVAL_APP_ID
      )
    ).toThrow(/kit eval service principal/i);
    expect(() =>
      verifyKitEvalJobForRun(
        { job_id: 999, settings: { name: 'cap-harbor-regression', run_as: { service_principal_name: EVAL_APP_ID } } },
        '999',
        EVAL_APP_ID
      )
    ).toThrow(/no gate task/i);
  });
});

describe('POST /api/cc/actions/rejudge & GET /api/cc/actions/rejudge/:runId/status', () => {
  it('1st repair: sends exact run job_parameters (never defaults), rerun_tasks=["gate"] only, omits latest_repair_id, and writes zero SQL rows', async () => {
    const h = makeHarness();
    const res = await h.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      run_id: 'job-338473953304692',
      databricks_run_id: 338473953304692,
      repair_id: 900123456789,
      job_name: 'cap-harbor-regression',
      run_page_url: 'https://example.databricks.com/jobs/148822448703866/runs/338473953304692',
      repaired_tasks: ['gate'],
      previous_repair_id: null,
    });

    const getRunCall = h.spCalls.find((c) => c.method === 'GET' && c.path === '/api/2.2/jobs/runs/get');
    expect(getRunCall?.query).toEqual({ run_id: '338473953304692', include_history: 'true' });

    const repairCall = h.spCalls.find((c) => c.method === 'POST' && c.path === '/api/2.2/jobs/runs/repair');
    expect(repairCall).toBeDefined();
    expect(repairCall?.query).toBeUndefined();
    const repairBody = repairCall?.payload as Record<string, unknown>;
    expect(repairBody.run_id).toBe(338473953304692);
    expect(repairBody.rerun_tasks).toEqual(['gate']);
    expect('latest_repair_id' in repairBody).toBe(false);
    expect(repairBody.job_parameters).toEqual({
      suite: 'envs/prod/suites/custom-eval.yaml',
      agent: 'claude-code',
      model: 'anthropic/final_harness_kit.cap_gateway.coding_sonnet_eval',
      attempts: '8',
      n_concurrent: '10',
      baseline_run_ids: '',
      variant: '',
      arms: '[{"name":"cand-a","skills":"skills/demo/v1"}]',
      suite_role: 'value',
      launch_mode: 'measure_first',
      pre_registered_claim: 'better',
    });

    // Zero writes to app_actions_v1 or any other table — only OBO identity + approver checks.
    expect(h.sqlCalls.map((c) => c.statement)).toEqual([
      'SELECT current_user()',
      'SELECT is_account_group_member(:group) AS is_member',
    ]);
    expect(h.sqlCalls[1].params).toEqual({ group: `cap-approvers-${WORKSPACE_ID}-prod` });
  });

  it('2nd+ repair & candidate arm run_id: includes latest_repair_id and resolves parent Databricks run_id', async () => {
    const h = makeHarness({
      runResponse: makeRunResponse({
        repair_history: [
          { type: 'ORIGINAL', id: null, start_time: 1796879997928 },
          { type: 'REPAIR', id: 269745197553625, start_time: 1796886457050 },
        ],
        tasks: [
          { task_key: 'harbor', state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' } },
          {
            task_key: 'gate',
            run_id: 573299859878288,
            state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
          },
          {
            task_key: 'gate',
            run_id: 20513305162159,
            state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
          },
        ],
      }),
    });

    const res = await h.request('POST', '/api/cc/actions/rejudge', {
      run_id: 'job-338473953304692-sonnet-example',
    });

    expect(res.status).toBe(200);
    expect(res.body.databricks_run_id).toBe(338473953304692);
    expect(res.body.previous_repair_id).toBe(269745197553625);

    const repairBody = h.spCalls.find((c) => c.path === '/api/2.2/jobs/runs/repair')?.payload as Record<
      string,
      unknown
    >;
    expect(repairBody.run_id).toBe(338473953304692);
    expect(repairBody.rerun_tasks).toEqual(['gate']);
    expect(repairBody.latest_repair_id).toBe(269745197553625);
    expect((repairBody.job_parameters as Record<string, string>).attempts).toBe('8');
  });

  it('refuses non-kit eval Job runs (wrong job name, wrong run_as SP, or missing job_id)', async () => {
    const wrongName = makeHarness({
      jobResponse: makeJobResponse({
        settings: { name: 'nightly-etl', run_as: { service_principal_name: EVAL_APP_ID } },
      }),
    });
    const r1 = await wrongName.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r1.status).toBe(403);
    expect(wrongName.spCalls.some((c) => c.path === '/api/2.2/jobs/runs/repair')).toBe(false);

    const wrongSp = makeHarness({
      jobResponse: makeJobResponse({
        settings: {
          name: 'cap-harbor-regression',
          run_as: { service_principal_name: '00000000-0000-0000-0000-000000000000' },
        },
      }),
    });
    const r2 = await wrongSp.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r2.status).toBe(403);
    expect(wrongSp.spCalls.some((c) => c.path === '/api/2.2/jobs/runs/repair')).toBe(false);

    const noJobId = makeHarness({
      runResponse: makeRunResponse({ job_id: null }),
    });
    const r3 = await noJobId.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r3.status).toBe(403);
    expect(noJobId.spCalls.some((c) => c.path === '/api/2.2/jobs/runs/repair')).toBe(false);
  });

  it('refuses when the gate task is already running or the overall run is still active', async () => {
    const gateRunning = makeHarness({
      runResponse: makeRunResponse({
        tasks: [
          { task_key: 'harbor', state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' } },
          { task_key: 'gate', run_id: 1, state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' } },
          { task_key: 'gate', run_id: 2, state: { life_cycle_state: 'RUNNING' } },
        ],
      }),
    });
    const r1 = await gateRunning.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r1.status).toBe(409);
    expect(String(r1.body.error)).toMatch(/already running/i);
    expect(gateRunning.spCalls.some((c) => c.path === '/api/2.2/jobs/runs/repair')).toBe(false);

    const runActive = makeHarness({
      runResponse: makeRunResponse({
        state: { life_cycle_state: 'RUNNING' },
      }),
    });
    const r2 = await runActive.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r2.status).toBe(409);
    expect(String(r2.body.error)).toMatch(/still active/i);
    expect(runActive.spCalls.some((c) => c.path === '/api/2.2/jobs/runs/repair')).toBe(false);
  });

  it('refuses callers lacking Measure permissions (non-approver, SP UUID, disabled allow_eval_launch, missing CSRF, bad fields)', async () => {
    const nonApprover = makeHarness({ isApprover: false });
    const r1 = await nonApprover.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r1.status).toBe(403);
    expect(nonApprover.spCalls).toHaveLength(0);

    const spUser = makeHarness({ user: '11111111-2222-3333-4444-555555555555' });
    const r2 = await spUser.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r2.status).toBe(403);
    expect(spUser.spCalls).toHaveLength(0);

    const disabled = makeHarness({ actionsEnv: { allowEvalLaunchRaw: 'false' } });
    const r3 = await disabled.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(r3.status).toBe(403);
    expect(disabled.spCalls).toHaveLength(0);

    const h = makeHarness();
    const noCsrf = await h.request(
      'POST',
      '/api/cc/actions/rejudge',
      { run_id: 'job-338473953304692' },
      { 'content-type': 'application/json' }
    );
    expect(noCsrf.status).toBe(400);

    const badRunId = await h.request('POST', '/api/cc/actions/rejudge', { run_id: 'local-20261210' });
    expect(badRunId.status).toBe(400);

    const extraField = await h.request('POST', '/api/cc/actions/rejudge', {
      run_id: 'job-338473953304692',
      rerun_tasks: ['harbor'],
    });
    expect(extraField.status).toBe(400);
    expect(h.spCalls).toHaveLength(0);
  });

  it('refuses to repair if run metadata omits job_parameters', async () => {
    const h = makeHarness({ runResponse: makeRunResponse({ job_parameters: [] }) });
    const res = await h.request('POST', '/api/cc/actions/rejudge', { run_id: 'job-338473953304692' });
    expect(res.status).toBe(502);
    expect(String(res.body.error)).toMatch(/job_parameters/i);
    expect(h.spCalls.some((c) => c.path === '/api/2.2/jobs/runs/repair')).toBe(false);
  });

  it('GET /api/cc/actions/rejudge/:runId/status tracks repair_id safely without mistaking earlier finished gate attempts', async () => {
    const pendingHarness = makeHarness({
      runResponse: makeRunResponse({
        repair_history: [{ type: 'ORIGINAL', id: null, start_time: 100 }],
      }),
    });
    const s1 = await pendingHarness.request(
      'GET',
      '/api/cc/actions/rejudge/338473953304692/status?repair_id=900123456789'
    );
    expect(s1.status).toBe(200);
    expect(s1.body.done).toBe(false);
    expect(s1.body.succeeded).toBe(false);
    expect(s1.body.life_cycle_state).toBe('PENDING');

    const doneHarness = makeHarness({
      runResponse: makeRunResponse({
        repair_history: [
          { type: 'ORIGINAL', id: null, start_time: 100 },
          {
            type: 'REPAIR',
            id: 900123456789,
            start_time: 200,
            state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
          },
        ],
      }),
    });
    const s2 = await doneHarness.request(
      'GET',
      '/api/cc/actions/rejudge/338473953304692/status?repair_id=900123456789'
    );
    expect(s2.status).toBe(200);
    expect(s2.body.done).toBe(true);
    expect(s2.body.succeeded).toBe(true);
    expect(s2.body.result_state).toBe('SUCCESS');

    const badRepairId = await pendingHarness.request(
      'GET',
      '/api/cc/actions/rejudge/338473953304692/status?repair_id=not-a-number'
    );
    expect(badRepairId.status).toBe(400);

    const denied = makeHarness({ isApprover: false });
    const s3 = await denied.request('GET', '/api/cc/actions/rejudge/338473953304692/status');
    expect(s3.status).toBe(403);
  });

  it('GET /api/cc/actions/rejudge/:runId/status returns start_time/end_time and prefers overall failure when upstream task failed and gate is SKIPPED', async () => {
    const runningHarness = makeHarness({
      runResponse: makeRunResponse({
        run_id: 400101,
        start_time: 1_765_000_005_000,
        end_time: 0,
        state: { life_cycle_state: 'RUNNING', result_state: null, state_message: null },
        tasks: [{ task_key: 'harbor', state: { life_cycle_state: 'RUNNING' }, start_time: 1_765_000_006_000 }],
      }),
    });
    const r1 = await runningHarness.request('GET', '/api/cc/actions/rejudge/400101/status');
    expect(r1.status).toBe(200);
    expect(r1.body.done).toBe(false);
    expect(r1.body.life_cycle_state).toBe('RUNNING');
    expect(r1.body.start_time).toBe(1_765_000_005_000);
    expect(r1.body.end_time).toBeNull();

    const upstreamFailedHarness = makeHarness({
      runResponse: makeRunResponse({
        run_id: 400102,
        start_time: 1_765_000_005_000,
        end_time: 1_765_000_905_000,
        state: {
          life_cycle_state: 'TERMINATED',
          result_state: 'FAILED',
          state_message: 'Task harbor failed with exit code 1',
        },
        tasks: [
          {
            task_key: 'harbor',
            state: { life_cycle_state: 'TERMINATED', result_state: 'FAILED' },
            start_time: 1_765_000_006_000,
          },
          {
            task_key: 'gate',
            state: { life_cycle_state: 'SKIPPED', result_state: null },
            start_time: 0,
          },
        ],
      }),
    });
    const r2 = await upstreamFailedHarness.request('GET', '/api/cc/actions/rejudge/400102/status');
    expect(r2.status).toBe(200);
    expect(r2.body.done).toBe(true);
    expect(r2.body.succeeded).toBe(false);
    expect(r2.body.life_cycle_state).toBe('TERMINATED');
    expect(r2.body.result_state).toBe('FAILED');
    expect(r2.body.state_message).toBe('Task harbor failed with exit code 1');
    expect(r2.body.start_time).toBe(1_765_000_005_000);
    expect(r2.body.end_time).toBe(1_765_000_905_000);
  });
});
