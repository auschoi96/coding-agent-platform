// Comprehensive unit tests for server/draft.ts (Option A: cap-draft-change routes).
// Covers all 3 routes: CSRF/Content-Type, strict OBO gating (zero SP fallback), path-traversal guards on every
// path-forming parameter, forced OBO `by` identity, Job lookup (0 / >1 -> 409), GET /runs/:run job scoping (404),
// step=draft & step=refused log parsing, and v0 (inputsDigest: null -> "") vs applied inputsDigest.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application, Request, Response } from 'express';

type ApiRequest = {
  path: string;
  method: string;
  query?: Record<string, string>;
  payload?: unknown;
};

const apiMock = vi.fn<(req: ApiRequest, asUserContext: boolean) => Promise<unknown>>();
let inAsUser = false;

vi.mock('@databricks/appkit', () => ({
  getExecutionContext: () => ({
    client: {
      apiClient: {
        request: (req: ApiRequest) => apiMock(req, inAsUser),
      },
    },
  }),
}));

import { DRAFT_JOB_NAME, registerDraftRoutes } from './draft';

const ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: '',
  workspaceUrl: 'https://workspace.example.invalid',
  warehouse: 'wh-1',
};

const RELEASE_SHA = 'a'.repeat(64);
const INPUTS_SHA = 'b'.repeat(64);
const DRAFT_JOB_ID = 777;

type RouteHandler = (req: Request, res: Response) => unknown;

function makeApp(asUserImpl?: <T>(req: Request, fn: () => Promise<T>) => Promise<T>) {
  const routes = new Map<string, RouteHandler>();
  const appStub = {
    get: (path: string, handler: RouteHandler) => {
      routes.set(`GET ${path}`, handler);
    },
    post: (path: string, handler: RouteHandler) => {
      routes.set(`POST ${path}`, handler);
    },
  };
  const defaultAsUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
    const prev = inAsUser;
    inAsUser = true;
    try {
      return await fn();
    } finally {
      inAsUser = prev;
    }
  };
  registerDraftRoutes(appStub as Application, asUserImpl ?? defaultAsUser, ENV);

  async function invoke(
    method: 'GET' | 'POST',
    route: string,
    opts: { params?: Record<string, string>; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const handler = routes.get(`${method} ${route}`);
    if (!handler) throw new Error(`route not registered: ${method} ${route}`);
    const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const contentType = headers['content-type'];
    const reqStub = {
      params: opts.params ?? {},
      body: opts.body,
      header: (name: string) => headers[name.toLowerCase()],
      is: (type: string) => (contentType ? contentType.toLowerCase().includes(type.toLowerCase()) : null),
    };
    let statusCode = 200;
    let jsonBody: Record<string, unknown> = {};
    const resStub = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: Record<string, unknown>) {
        jsonBody = payload;
        return this;
      },
    };
    await handler(reqStub as Request, resStub as Response);
    return { status: statusCode, body: jsonBody };
  }

  return { invoke };
}

function sqlOk(rows: string[][]) {
  return { status: { state: 'SUCCEEDED' }, result: { data_array: rows } };
}

function b64Json(obj: unknown): { content: string } {
  return { content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') };
}

function validAdoptBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    changeId: 'adopt-fix-nulls',
    primaryExampleId: 'ex-101',
    genId: 'gen-abc123',
    taskRepo: 'custom',
    taskSlug: 'fix-nulls',
    suiteName: 'own-work',
    workType: 'sql-migration',
    margin: '0.10',
    note: 'Add regression test for null handling',
    ...overrides,
  };
}

function validPromoteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    changeId: 'promote-job-555',
    runId: 'job-555',
    acceptedOn: '2026-11-30',
    reason: 'All tasks passed with 0 hacks',
    note: 'Quarterly baseline refresh',
    ...overrides,
  };
}

function mockDatabricks(
  opts: {
    user?: string | null;
    inputsDigest?: string | null;
    recordError?: Error;
    recordMissing?: boolean;
    exampleFound?: boolean;
    exampleError?: Error;
    gateRunFound?: boolean;
    gateRunError?: Error;
    jobs?: Array<{ job_id: number; settings: { name: string } }>;
    runGet?: Record<string, unknown>;
    runOutput?: Record<string, unknown>;
  } = {}
) {
  const currentUser = opts.user === undefined ? 'admin@example.invalid' : opts.user;
  const runNowCalls: Array<{ payload: Record<string, unknown>; asUser: boolean }> = [];
  const jobsApiCalls: Array<{ path: string; asUser: boolean }> = [];
  let getOutputCalled = false;

  const installRecord = {
    environment: 'prod',
    release: RELEASE_SHA,
    status: 'finished',
    inputs_digest: opts.inputsDigest === undefined ? INPUTS_SHA : opts.inputsDigest,
    applied_change: opts.inputsDigest === null ? null : 'prior-chg',
    applied_at: opts.inputsDigest === null ? null : '2026-11-29T00:00:00Z',
  };

  apiMock.mockImplementation((req, isUser) => {
    if (req.path.startsWith('/api/2.2/jobs/')) {
      jobsApiCalls.push({ path: req.path, asUser: isUser });
    }
    if (req.path === '/api/2.0/workspace/export') {
      if (opts.recordError) return Promise.reject(opts.recordError);
      if (opts.recordMissing) {
        return Promise.reject(
          new Error('RESOURCE_DOES_NOT_EXIST: Path /Workspace/kit/.cap-deploy/install.json does not exist')
        );
      }
      return Promise.resolve(b64Json(installRecord));
    }
    if (req.path === '/api/2.0/sql/statements') {
      const payload = (req.payload ?? {}) as { statement?: string };
      const stmt = payload.statement ?? '';
      if (stmt.includes('SELECT current_user()')) {
        return Promise.resolve(sqlOk(currentUser !== null ? [[currentUser]] : []));
      }
      if (stmt.includes('example_id = :id')) {
        if (opts.exampleError) return Promise.reject(opts.exampleError);
        return Promise.resolve(sqlOk(opts.exampleFound === false ? [] : [['1']]));
      }
      if (stmt.includes('run_id = :run_id')) {
        if (opts.gateRunError) return Promise.reject(opts.gateRunError);
        return Promise.resolve(sqlOk(opts.gateRunFound === false ? [] : [['1']]));
      }
      return Promise.reject(new Error(`unexpected SQL: ${stmt}`));
    }
    if (req.path === '/api/2.2/jobs/list') {
      return Promise.resolve({
        jobs: opts.jobs ?? [{ job_id: DRAFT_JOB_ID, settings: { name: DRAFT_JOB_NAME } }],
      });
    }
    if (req.path === '/api/2.2/jobs/run-now') {
      runNowCalls.push({ payload: (req.payload ?? {}) as Record<string, unknown>, asUser: isUser });
      return Promise.resolve({ run_id: 9001 });
    }
    if (req.path === '/api/2.2/jobs/runs/get') {
      return Promise.resolve(
        opts.runGet ?? {
          job_id: DRAFT_JOB_ID,
          run_id: 9001,
          run_page_url: 'https://workspace.example.invalid/jobs/777/runs/9001',
          status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
          job_parameters: [{ name: 'change_id', value: 'adopt-fix-nulls' }],
          tasks: [{ run_id: 9002 }],
        }
      );
    }
    if (req.path === '/api/2.2/jobs/runs/get-output') {
      getOutputCalled = true;
      return Promise.resolve(
        opts.runOutput ?? {
          logs:
            JSON.stringify({
              step: 'draft',
              ok: true,
              action: 'adopt',
              id: 'adopt-fix-nulls',
              env: 'prod',
              change_url: '/change-sets/adopt-fix-nulls',
              files: ['add evals/harbor/tasks/custom/fix-nulls/task.toml'],
            }) + '\n',
        }
      );
    }
    return Promise.reject(new Error(`unexpected API call: ${req.method} ${req.path}`));
  });

  return {
    runNowCalls,
    jobsApiCalls,
    wasGetOutputCalled: () => getOutputCalled,
  };
}

beforeEach(() => {
  apiMock.mockReset();
  inAsUser = false;
});

describe('CSRF and Content-Type enforcement', () => {
  it('POST /api/cc/draft/adopt rejects missing/wrong X-CC-Action and non-JSON Content-Type with 400 + nextAction', async () => {
    mockDatabricks();
    const { invoke } = makeApp();

    const cases: Array<Record<string, string>> = [
      { 'content-type': 'application/json' },
      { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      { 'content-type': 'text/plain', 'x-cc-action': 'draft-adopt' },
      { 'x-cc-action': 'draft-adopt' }, // missing content-type
    ];
    for (const headers of cases) {
      const res = await invoke('POST', '/api/cc/draft/adopt', { headers, body: validAdoptBody() });
      expect(res.status).toBe(400);
      expect(typeof res.body.nextAction).toBe('string');
    }
    expect(apiMock).not.toHaveBeenCalled();
  });

  it('POST /api/cc/draft/promote-baseline rejects missing/wrong X-CC-Action and non-JSON Content-Type with 400 + nextAction', async () => {
    mockDatabricks();
    const { invoke } = makeApp();

    const cases: Array<Record<string, string>> = [
      { 'content-type': 'application/json' },
      { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
      { 'content-type': 'application/x-www-form-urlencoded', 'x-cc-action': 'draft-promote' },
      { 'x-cc-action': 'draft-promote' },
    ];
    for (const headers of cases) {
      const res = await invoke('POST', '/api/cc/draft/promote-baseline', { headers, body: validPromoteBody() });
      expect(res.status).toBe(400);
      expect(typeof res.body.nextAction).toBe('string');
    }
    expect(apiMock).not.toHaveBeenCalled();
  });
});

describe('Path-traversal and parameter validation guards', () => {
  it('rejects traversal inputs (../../harbor_runs, a..b, /, \\, .) on every path-forming adopt param with 400 and NEVER calls runNow', async () => {
    const { runNowCalls } = mockDatabricks();
    const { invoke } = makeApp();
    const headers = { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' };

    const pathParams = ['changeId', 'primaryExampleId', 'genId', 'taskRepo', 'taskSlug', 'suiteName', 'workType'];
    const payloads = ['../../harbor_runs', 'a..b', '..', '.', 'foo/bar', 'foo\\bar'];

    for (const field of pathParams) {
      for (const bad of payloads) {
        const res = await invoke('POST', '/api/cc/draft/adopt', {
          headers,
          body: validAdoptBody({ [field]: bad }),
        });
        expect(res.status).toBe(400);
        expect(String(res.body.error)).toMatch(/forbidden path characters/i);
        expect(typeof res.body.nextAction).toBe('string');
      }
    }

    // Single dot is also rejected for strict safe IDs (primaryExampleId, genId, taskRepo, taskSlug, suiteName, workType)
    for (const field of ['primaryExampleId', 'genId', 'taskRepo', 'taskSlug', 'suiteName', 'workType']) {
      const res = await invoke('POST', '/api/cc/draft/adopt', {
        headers,
        body: validAdoptBody({ [field]: 'bad.dot' }),
      });
      expect(res.status).toBe(400);
      expect(String(res.body.error)).toMatch(/forbidden path characters/i);
    }

    expect(runNowCalls).toHaveLength(0);
    expect(apiMock).not.toHaveBeenCalled();
  });

  it('rejects traversal inputs on promote-baseline changeId and runId with 400 and NEVER calls runNow', async () => {
    const { runNowCalls } = mockDatabricks();
    const { invoke } = makeApp();
    const headers = { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' };

    for (const bad of ['../../harbor_runs', 'a..b', '..', '.', 'foo/bar', 'foo\\bar']) {
      const r1 = await invoke('POST', '/api/cc/draft/promote-baseline', {
        headers,
        body: validPromoteBody({ changeId: bad }),
      });
      expect(r1.status).toBe(400);
      expect(String(r1.body.error)).toMatch(/forbidden path characters/i);
    }

    for (const badRun of [
      '../../harbor_runs',
      'job-../../harbor_runs',
      'job-a..b',
      '..',
      '.',
      'job-..',
      'job-foo/bar',
      'job-foo\\bar',
    ]) {
      const r2 = await invoke('POST', '/api/cc/draft/promote-baseline', {
        headers,
        body: validPromoteBody({ runId: badRun }),
      });
      expect(r2.status).toBe(400);
      expect(String(r2.body.error)).toMatch(/forbidden path characters/i);
    }

    const badRunDot = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers,
      body: validPromoteBody({ runId: 'job-.' }),
    });
    expect(badRunDot.status).toBe(400);

    // Also reject non-job-* runId, bad calendar dates, empty reason, and >500-char audit text
    const badMargin = await invoke('POST', '/api/cc/draft/adopt', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
      body: validAdoptBody({ margin: '1.5' }),
    });
    expect(badMargin.status).toBe(400);

    const badDate = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers,
      body: validPromoteBody({ acceptedOn: '2026-02-30' }),
    });
    expect(badDate.status).toBe(400);

    const emptyReason = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers,
      body: validPromoteBody({ reason: '   \n\t  ' }),
    });
    expect(emptyReason.status).toBe(400);

    const longNote = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers,
      body: validPromoteBody({ note: 'x'.repeat(501) }),
    });
    expect(longNote.status).toBe(400);

    expect(runNowCalls).toHaveLength(0);
    expect(apiMock).not.toHaveBeenCalled();
  });
});

describe('Strict OBO gating, identity forcing, and Job lookup', () => {
  it('POST /adopt forces `by` from OBO current_user() (ignoring spoofed body `by`), passes v0 installed_digest="" and applied digest, and returns 202', async () => {
    const headers = { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' };

    // 1. Applied inputsDigest (64-hex) + spoofed `by` + control chars in note
    const m1 = mockDatabricks({ user: 'alice@example.invalid', inputsDigest: INPUTS_SHA });
    const app1 = makeApp();
    const res1 = await app1.invoke('POST', '/api/cc/draft/adopt', {
      headers,
      body: validAdoptBody({
        by: 'spoofed-evil@attacker.invalid',
        base_release: 'c'.repeat(64),
        installed_digest: 'd'.repeat(64),
        note: '  good\x00\nfix\x1b  ',
      }),
    });
    expect(res1.status).toBe(202);
    expect(res1.body).toEqual({
      run: 9001,
      url: 'https://workspace.example.invalid/jobs/777/runs/9001',
      changeId: 'adopt-fix-nulls',
    });
    expect(m1.runNowCalls).toHaveLength(1);
    expect(m1.runNowCalls[0].asUser).toBe(false); // Jobs API launched as SP
    expect(m1.runNowCalls[0].payload).toEqual({
      job_id: DRAFT_JOB_ID,
      job_parameters: {
        action: 'adopt',
        change_id: 'adopt-fix-nulls',
        base_release: RELEASE_SHA,
        installed_digest: INPUTS_SHA,
        primary_example_id: 'ex-101',
        gen_id: 'gen-abc123',
        task_repo: 'custom',
        task_slug: 'fix-nulls',
        suite_name: 'own-work',
        work_type: 'sql-migration',
        margin: '0.10',
        note: 'good fix',
        by: 'alice@example.invalid',
      },
    });

    // 2. v0 install (inputsDigest === null -> installed_digest: "")
    const m2 = mockDatabricks({ user: 'alice@example.invalid', inputsDigest: null });
    const res2 = await app1.invoke('POST', '/api/cc/draft/adopt', {
      headers,
      body: validAdoptBody(),
    });
    expect(res2.status).toBe(202);
    const params2 = m2.runNowCalls[0].payload.job_parameters as Record<string, string>;
    expect(params2.installed_digest).toBe('');
    expect(params2.base_release).toBe(RELEASE_SHA);
  });

  it('POST /promote-baseline forces `by` from OBO current_user(), handles v0 vs applied digest, and returns 202', async () => {
    const headers = { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' };

    const m1 = mockDatabricks({ user: 'bob@example.invalid', inputsDigest: null });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers,
      body: validPromoteBody({
        by: 'spoofed@attacker.invalid',
        reason: '  Safe\x00\nverdict  ',
      }),
    });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      run: 9001,
      url: 'https://workspace.example.invalid/jobs/777/runs/9001',
      changeId: 'promote-job-555',
    });
    expect(m1.runNowCalls).toHaveLength(1);
    expect(m1.runNowCalls[0].payload).toEqual({
      job_id: DRAFT_JOB_ID,
      job_parameters: {
        action: 'promote_baseline',
        change_id: 'promote-job-555',
        base_release: RELEASE_SHA,
        installed_digest: '',
        run_id: 'job-555',
        accepted_on: '2026-11-30',
        reason: 'Safe verdict',
        note: 'Quarterly baseline refresh',
        by: 'bob@example.invalid',
      },
    });
  });

  it('refuses null current_user() with 403 + nextAction and NEVER calls Jobs API', async () => {
    const { jobsApiCalls } = mockDatabricks({ user: null });
    const { invoke } = makeApp();

    const r1 = await invoke('POST', '/api/cc/draft/adopt', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
      body: validAdoptBody(),
    });
    expect(r1.status).toBe(403);
    expect(typeof r1.body.nextAction).toBe('string');

    const r2 = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody(),
    });
    expect(r2.status).toBe(403);
    expect(typeof r2.body.nextAction).toBe('string');

    const r3 = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(r3.status).toBe(403);
    expect(typeof r3.body.nextAction).toBe('string');

    expect(jobsApiCalls).toHaveLength(0);
  });

  it('does NOT swallow PERMISSION_DENIED on readInstallRecord (returns 403 + nextAction, never 409, never calls Jobs API)', async () => {
    const permErr = Object.assign(
      new Error('PERMISSION_DENIED: Path not found or user lacks CAN_READ on install.json'),
      { statusCode: 403, errorCode: 'PERMISSION_DENIED' }
    );
    const { jobsApiCalls } = mockDatabricks({ recordError: permErr });
    const { invoke } = makeApp();

    const r1 = await invoke('POST', '/api/cc/draft/adopt', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
      body: validAdoptBody(),
    });
    expect(r1.status).toBe(403);
    expect(String(r1.body.error)).toMatch(/permission denied/i);
    expect(String(r1.body.nextAction)).toMatch(/CAN_READ/);

    const r2 = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody(),
    });
    expect(r2.status).toBe(403);
    expect(String(r2.body.nextAction)).toMatch(/CAN_READ/);

    const r3 = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(r3.status).toBe(403);
    expect(String(r3.body.nextAction)).toMatch(/CAN_READ/);

    expect(jobsApiCalls).toHaveLength(0);
  });

  it('returns 409 + nextAction when install.json is genuinely missing', async () => {
    const { jobsApiCalls } = mockDatabricks({ recordMissing: true });
    const { invoke } = makeApp();

    const res = await invoke('POST', '/api/cc/draft/adopt', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
      body: validAdoptBody(),
    });
    expect(res.status).toBe(409);
    expect(String(res.body.nextAction)).toMatch(/install\.json|bootstrap/i);
    expect(jobsApiCalls).toHaveLength(0);
  });

  it('enforces OBO table checks for benchmark_examples (403/404) and harbor_gate_results (403/404)', async () => {
    const permErr = Object.assign(new Error('PERMISSION_DENIED: User lacks SELECT'), {
      statusCode: 403,
      errorCode: 'PERMISSION_DENIED',
    });

    const mEx403 = mockDatabricks({ exampleError: permErr });
    const { invoke } = makeApp();
    const rEx403 = await invoke('POST', '/api/cc/draft/adopt', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
      body: validAdoptBody(),
    });
    expect(rEx403.status).toBe(403);
    expect(String(rEx403.body.nextAction)).toMatch(/benchmark_examples/);
    expect(mEx403.jobsApiCalls).toHaveLength(0);

    const mEx404 = mockDatabricks({ exampleFound: false });
    const rEx404 = await invoke('POST', '/api/cc/draft/adopt', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
      body: validAdoptBody(),
    });
    expect(rEx404.status).toBe(404);
    expect(mEx404.jobsApiCalls).toHaveLength(0);

    const mGate403 = mockDatabricks({ gateRunError: permErr });
    const rGate403 = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody(),
    });
    expect(rGate403.status).toBe(403);
    expect(String(rGate403.body.nextAction)).toMatch(/harbor_gate_results/);
    expect(mGate403.jobsApiCalls).toHaveLength(0);

    const mGate404 = mockDatabricks({ gateRunFound: false });
    const rGate404 = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody(),
    });
    expect(rGate404.status).toBe(404);
    expect(mGate404.jobsApiCalls).toHaveLength(0);
  });

  it('fails with 409 + nextAction when 0 or >1 cap-draft-change Jobs exist', async () => {
    const headers = { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' };
    const { invoke } = makeApp();

    const m0 = mockDatabricks({ jobs: [] });
    const r0 = await invoke('POST', '/api/cc/draft/adopt', { headers, body: validAdoptBody() });
    expect(r0.status).toBe(409);
    expect(String(r0.body.nextAction)).toMatch(/cap-draft-change/);
    expect(m0.runNowCalls).toHaveLength(0);

    const m2 = mockDatabricks({
      jobs: [
        { job_id: 101, settings: { name: DRAFT_JOB_NAME } },
        { job_id: 102, settings: { name: DRAFT_JOB_NAME } },
      ],
    });
    const r2 = await invoke('POST', '/api/cc/draft/adopt', { headers, body: validAdoptBody() });
    expect(r2.status).toBe(409);
    expect(String(r2.body.nextAction)).toMatch(/duplicate/i);
    expect(m2.runNowCalls).toHaveLength(0);
  });
});

describe('GET /api/cc/draft/runs/:run OBO gate, Job scoping, and step parsing', () => {
  it('gates on asUser FIRST and NEVER falls back to SP when asUser rejects', async () => {
    const { jobsApiCalls } = mockDatabricks();
    const { invoke } = makeApp(() =>
      Promise.reject(
        Object.assign(new Error('PERMISSION_DENIED: invalid user session'), {
          statusCode: 403,
          errorCode: 'PERMISSION_DENIED',
        })
      )
    );
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(403);
    expect(typeof res.body.nextAction).toBe('string');
    expect(jobsApiCalls).toHaveLength(0);
  });

  it('rejects non-numeric run IDs with 400 + nextAction before calling Databricks', async () => {
    mockDatabricks();
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '../9001' } });
    expect(res.status).toBe(400);
    expect(typeof res.body.nextAction).toBe('string');
    expect(apiMock).not.toHaveBeenCalled();
  });

  it('refuses runs belonging to any other Job with 404 + nextAction and never fetches task output', async () => {
    const mock = mockDatabricks({
      runGet: {
        job_id: 99999, // NOT DRAFT_JOB_ID
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
        tasks: [{ run_id: 9002 }],
      },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(404);
    expect(String(res.body.error)).toMatch(/does not belong to cap-draft-change/);
    expect(typeof res.body.nextAction).toBe('string');
    expect(mock.wasGetOutputCalled()).toBe(false);
  });

  it('parses step=draft success output and returns structured changeId & changeUrl', async () => {
    mockDatabricks();
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    expect(res.body.run).toBe(9001);
    expect(res.body.state).toBe('TERMINATED');
    expect(res.body.result).toBe('SUCCESS');
    expect(res.body.changeId).toBe('adopt-fix-nulls');
    expect(res.body.changeUrl).toBe('/change-sets/adopt-fix-nulls');
    expect(res.body.refusedReason).toBeNull();
    expect(res.body.nextAction).toBeNull();
    expect(Array.isArray(res.body.steps)).toBe(true);
    expect((res.body.steps as Array<Record<string, unknown>>)[0].step).toBe('draft');
  });

  it('parses step=refused output and surfaces refusedReason + actionable nextAction', async () => {
    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
        job_parameters: [{ name: 'change_id', value: 'adopt-fix-nulls' }],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: {
        logs:
          JSON.stringify({
            step: 'refused',
            ok: false,
            reason: 'change destination already exists: /Volumes/cap_cat/cap_ops/changes/adopt-fix-nulls',
          }) + '\n',
      },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    expect(res.body.changeUrl).toBeNull();
    expect(String(res.body.refusedReason)).toMatch(/already exists/);
    expect(String(res.body.nextAction)).toMatch(/Choose a new Change ID/i);
  });

  it('sanitizes unsafe change_url from logs back to /change-sets/<changeId>', async () => {
    mockDatabricks({
      runOutput: {
        logs:
          JSON.stringify({
            step: 'draft',
            ok: true,
            id: 'adopt-safe',
            change_url: 'https://evil.invalid/phish',
          }) + '\n',
      },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    expect(res.body.changeId).toBe('adopt-safe');
    expect(res.body.changeUrl).toBe('/change-sets/adopt-safe');
  });

  it('does not fetch get-output while run is still RUNNING', async () => {
    const mock = mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'RUNNING' },
        job_parameters: [{ name: 'change_id', value: 'adopt-fix-nulls' }],
        tasks: [{ run_id: 9002 }],
      },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('RUNNING');
    expect(res.body.result).toBeNull();
    expect(res.body.changeUrl).toBeNull();
    expect(res.body.refusedReason).toBeNull();
    expect(mock.wasGetOutputCalled()).toBe(false);
  });
});
