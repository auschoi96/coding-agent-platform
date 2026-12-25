// Comprehensive unit tests for server/draft.ts (Option A: cap-draft-change routes).
// Covers all 3 routes: CSRF/Content-Type, strict OBO gating (zero SP fallback), path-traversal guards on every
// path-forming parameter, forced OBO `by` identity, Job lookup (0 / >1 -> 409), GET /runs/:run job scoping (404),
// step=draft & step=refused log parsing, and v0 (inputsDigest: null -> "") vs applied inputsDigest.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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

import {
  DRAFT_JOB_NAME,
  canonicalManifestDigest,
  MAX_SCIM_PRINCIPALS,
  type DraftRoutesDeps,
  escapeScimFilterValue,
  parseDraftSteps,
  prepareEditEvalSuiteDraft,
  prepareEditPricesDraft,
  prepareKillModelServiceDraft,
  prepareRestoreModelServiceDraft,
  prepareSetHarnessModelsDraft,
  prepareSetHarnessSettingsDraft,
  prepareSetModelServiceUsersDraft,
  registerDraftRoutes,
  validateAdoptInput,
  validateEditEvalSuiteDraftInput,
  validateEditPricesDraftInput,
  verifyPrincipalsExistScim,
} from '@app/server/draft';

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

import { StagedTaskStore } from '@app/server/tasks-staging';
import { StagedSkillStore } from '@app/server/skills-staging';

type RouteHandler = (req: Request, res: Response) => unknown;

function makeApp(asUserImpl?: <T>(req: Request, fn: () => Promise<T>) => Promise<T>, deps?: DraftRoutesDeps) {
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
  registerDraftRoutes(appStub as Application, asUserImpl ?? defaultAsUser, ENV, deps);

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
    const partial: Partial<Response> = {};
    const resStub = partial as Response;
    partial.setHeader = () => resStub;
    partial.status = (code: number) => {
      statusCode = code;
      return resStub;
    };
    partial.json = (payload: Record<string, unknown>) => {
      jsonBody = payload;
      return resStub;
    };
    await handler(reqStub as Request, resStub);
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
    runNowError?: Error;
    runList?: Record<string, unknown>;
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
      if (opts.runNowError) return Promise.reject(opts.runNowError);
      runNowCalls.push({ payload: (req.payload ?? {}) as Record<string, unknown>, asUser: isUser });
      return Promise.resolve({ run_id: 9001 });
    }
    if (req.path === '/api/2.2/jobs/runs/list') return Promise.resolve(opts.runList ?? {});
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

const scopedRoute = '/api/cc/draft/changes/:changeId/runs/:run';
const studioChange = 'chg-batch-' + 'c'.repeat(48);

describe('observing a Studio installation', () => {
  const user = 'admin@example.invalid';
  const params = { changeId: studioChange, run: '9001' };
  const batch = { by: user, action: 'draft_benchmark_task', change_id: studioChange };
  const parameters = (values = batch) => Object.entries(values).map(([name, value]) => ({ name, value, default: '' }));
  const job = {
    job_id: DRAFT_JOB_ID,
    run_id: 9001,
    status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
    job_parameters: parameters(),
    tasks: [{ run_id: 9002, task_key: 'draft_change' }],
  };
  const step = {
    step: 'draft',
    ok: true,
    action: 'draft_benchmark_task',
    source: 'uploaded_task_batch',
    id: studioChange,
    env: 'prod',
    proof_status: 'proven',
    solvability_checked: true,
    change_url: '/change-sets/' + studioChange,
    files: ['private details'],
  };
  const output = { logs: JSON.stringify(step) };

  it('requires a derived change ID, a valid run and OBO access before consulting Jobs', async () => {
    const { jobsApiCalls } = mockDatabricks({ user: null });
    const { invoke } = makeApp();
    for (const invalid of [
      { run: '9001' },
      { ...params, changeId: 'unrelated' },
      { ...params, run: '0' },
      { ...params, run: '9007199254740992' },
      { ...params, run: '001' },
    ]) {
      expect((await invoke('GET', scopedRoute, { params: invalid })).status).toBe(400);
    }
    expect(apiMock).not.toHaveBeenCalled();
    for (const run of ['9001', 'active']) {
      expect((await invoke('GET', scopedRoute, { params: { ...params, run } })).status).toBe(403);
    }
    expect(jobsApiCalls).toEqual([]);
  });

  it.each([
    ['matching batch', batch, 200],
    ['skill with matching change', { ...batch, action: 'draft_skill_version' }, 409],
    ['unrelated skill', { ...batch, action: 'draft_skill_version', change_id: 'skill-change' }, 409],
    ['another batch', { ...batch, change_id: 'another-batch' }, 409],
    ['another caller', { ...batch, by: 'other@example.invalid' }, 409],
  ] as const)('never runs cleanup or consumes cleanup receipts for a %s', async (_name, values, expected) => {
    const stagedSkillStore = new StagedSkillStore();
    const stagedTaskStore = new StagedTaskStore();
    const cleanup = {
      runId: '9001',
      userId: user,
      stagingId: 'stg-' + '8'.repeat(24),
      stagingUserHash: '1'.repeat(16),
      catalog: ENV.catalog,
      files: [{ relPath: 'SKILL.md', bytes: 8, content: 'retained', sha256: INPUTS_SHA }],
    };
    stagedSkillStore.registerRunCleanup(cleanup);
    stagedTaskStore.registerRunCleanup(cleanup);
    const mock = mockDatabricks({ runGet: { ...job, job_parameters: parameters(values) }, runOutput: output });
    const { invoke } = makeApp(undefined, { stagedSkillStore, stagedTaskStore });
    const result = await invoke('GET', scopedRoute, { params });
    expect(result.status).toBe(expected);
    expect(mock.wasGetOutputCalled()).toBe(expected === 200);
    expect(JSON.stringify(result.body)).not.toContain('private');
    if (expected === 200) {
      expect(result.body).toEqual({
        run: 9001,
        state: 'TERMINATED',
        result: 'SUCCESS',
        changeId: studioChange,
        changeUrl: step.change_url,
      });
    }
    expect(apiMock.mock.calls.some(([r]) => r.method === 'DELETE')).toBe(false);
    expect(stagedSkillStore.takeRunCleanup('9001', user)).toEqual(cleanup);
    expect(stagedTaskStore.takeRunCleanup('9001', user)).toEqual([cleanup]);
  });

  it.each([
    { job_id: 222 },
    { run_id: 123 },
    { next_page_token: 'more' },
    { job_parameters: parameters().slice(1) },
    { job_parameters: parameters().map((p) => (p.name === 'by' ? { ...p, default: 'other' } : p)) },
    { job_parameters: [...parameters(), { name: 'change_id', value: 'another' }] },
    { tasks: [...job.tasks, ...job.tasks] },
    { tasks: [{ run_id: 9002, task_key: 'other_task' }] },
  ])('rejects unbound or ambiguous Jobs metadata before reading output %#', async (patch) => {
    const mock = mockDatabricks({ runGet: { ...job, ...patch }, runOutput: output });
    expect((await makeApp().invoke('GET', scopedRoute, { params })).status).toBe(409);
    expect(mock.wasGetOutputCalled()).toBe(false);
  });

  it.each([
    { ...output, logs_truncated: true },
    { ...output, error: 'private error' },
    { logs: JSON.stringify({ ...step, id: 'other' }) },
    { logs: JSON.stringify({ ...step, change_url: '/change-sets/other' }) },
    { logs: JSON.stringify({ ...step, proof_status: 'mixed' }) },
    { logs: output.logs + '\n' + JSON.stringify({ step: 'refused' }) },
  ])('does not release a mismatched or incomplete Job result %#', async (runOutput) => {
    mockDatabricks({ runGet: job, runOutput });
    const result = await makeApp().invoke('GET', scopedRoute, { params });
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).not.toContain('private');
  });

  it('finds one queued change, checks the exact run and never reads queued output', async () => {
    const queued = { ...job, status: { state: 'QUEUED' }, tasks: [] };
    const other = { ...queued, job_parameters: parameters({ ...batch, change_id: 'other' }) };
    const mock = mockDatabricks({ runGet: queued, runList: { runs: [other, queued] } });
    const result = await makeApp().invoke('GET', scopedRoute, { params: { ...params, run: 'active' } });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ run: 9001, changeId: studioChange, state: 'QUEUED', result: null, changeUrl: null });
    expect(mock.wasGetOutputCalled()).toBe(false);
    expect(mock.jobsApiCalls.every((c) => !c.asUser)).toBe(true);
    expect(apiMock.mock.calls.find(([r]) => r.path.endsWith('/runs/list'))?.[0].query).toEqual({
      job_id: String(DRAFT_JOB_ID),
      active_only: 'true',
      expand_tasks: 'true',
      limit: '25',
    });
  });

  it('distinguishes a complete empty lookup from unavailable, ambiguous and stale results', async () => {
    const read = () => makeApp().invoke('GET', scopedRoute, { params: { ...params, run: 'active' } });
    mockDatabricks({ runList: { runs: [] } });
    expect((await read()).body).toEqual({ changeId: studioChange, run: null, state: 'absent' });
    for (const runList of [{ runs: [job, job] }, { runs: [], has_more: true }, { runs: [{}] }, { runs: [job] }]) {
      mockDatabricks({ runList, runGet: { ...job, run_id: 2 } });
      expect((await read()).status).toBe(409);
    }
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

  it('MUST 2: evicts ALL pending batch stagedTaskStore entries on terminal FAILED run (not only SUCCESS)', async () => {
    const store = new StagedTaskStore();
    const sids = ['stg-f11111111111111111111111', 'stg-f22222222222222222222222', 'stg-f33333333333333333333333'];
    for (let i = 0; i < sids.length; i++) {
      store.put({
        stagingId: sids[i],
        userId: 'admin@example.com',
        stagingUserHash: 'a'.repeat(16),
        catalog: ENV.catalog,
        target: ENV.target,
        suggestedRepo: 'custom',
        suggestedSlug: `failed-task-${i + 1}`,
        taskName: `custom/failed-task-${i + 1}`,
        taskChecksum: String(i + 1)
          .repeat(64)
          .slice(0, 64),
        files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
        filesManifest: { 'task.toml': 'a'.repeat(64) },
        totalBytes: 20,
        hasMetricsJson: false,
        usesFromSessionTemplate: false,
        volumePrefix: `/Volumes/${ENV.catalog}/cap_evals/upload_inbox/_tasks_staging/${'a'.repeat(16)}/${sids[i]}`,
      });
      store.registerRunCleanup({
        runId: '9001',
        stagingId: sids[i],
        userId: 'admin@example.com',
        stagingUserHash: 'a'.repeat(16),
        catalog: ENV.catalog,
        files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
      });
    }
    mockDatabricks({
      user: 'admin@example.com',
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
        job_parameters: [{ name: 'change_id', value: 'chg-batch-fail' }],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: {
        logs: JSON.stringify({ step: 'refused', ok: false, reason: 'duplicate task target' }) + '\n',
      },
    });
    const { invoke } = makeApp(undefined, { stagedTaskStore: store });
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    for (const sid of sids) {
      expect(store.getForUser(sid, 'admin@example.com')).toMatchObject({ ok: false, status: 404 });
    }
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

  it('treats QUEUED runs as active and does not call get-output', async () => {
    const mock = mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'QUEUED' },
        job_parameters: [{ name: 'change_id', value: 'adopt-fix-nulls' }],
        tasks: [{ run_id: 9002 }],
      },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('QUEUED');
    expect(res.body.result).toBeNull();
    expect(res.body.refusedReason).toBeNull();
    expect(mock.wasGetOutputCalled()).toBe(false);
  });

  it('reports FAILED runs without a refused JSON line using error output or fallback', async () => {
    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
        job_parameters: [{ name: 'change_id', value: 'adopt-fix-nulls' }],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: {
        logs: 'plain log line only\n',
        error: 'RuntimeError: volume read failed\nTraceback...',
      },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    expect(res.body.changeUrl).toBeNull();
    expect(res.body.refusedReason).toBe('RuntimeError: volume read failed');
    expect(typeof res.body.nextAction).toBe('string');

    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
        job_parameters: [{ name: 'change_id', value: 'adopt-fix-nulls' }],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: { logs: '' },
    });
    const res2 = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res2.status).toBe(200);
    expect(String(res2.body.refusedReason)).toMatch(/ended with FAILED/);
  });

  it('reports TERMINATED SUCCESS with no draft result line as a refusal with run-log guidance', async () => {
    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
        job_parameters: [{ name: 'change_id', value: 'adopt-fix-nulls' }],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: { logs: 'no json step line emitted\n' },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(res.status).toBe(200);
    expect(res.body.changeUrl).toBeNull();
    expect(String(res.body.refusedReason)).toMatch(/finished but printed no draft result/i);
    expect(String(res.body.nextAction)).toMatch(/Job run link/i);
  });

  it('rejects unanchored absolute or query-bearing change_url values from Job logs', async () => {
    // Prefix injection (kills missing ^ anchor in SAFE_CHANGE_URL_RE)
    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
        job_parameters: [],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: {
        logs:
          JSON.stringify({
            step: 'draft',
            ok: true,
            change_url: 'https://evil.invalid/change-sets/adopt-safe',
          }) + '\n',
      },
    });
    const { invoke } = makeApp();
    const resPrefix = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(resPrefix.status).toBe(200);
    expect(resPrefix.body.changeUrl).toBeNull();
    expect(String(resPrefix.body.refusedReason)).toMatch(/finished but printed no draft result/i);

    // Suffix injection (kills missing $ anchor in SAFE_CHANGE_URL_RE)
    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
        job_parameters: [],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: {
        logs:
          JSON.stringify({
            step: 'draft',
            ok: true,
            change_url: '/change-sets/adopt-safe?redirect=https://evil.invalid',
          }) + '\n',
      },
    });
    const resSuffix = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(resSuffix.status).toBe(200);
    expect(resSuffix.body.changeUrl).toBeNull();
  });

  it('filters jobs/list strictly by exact DRAFT_JOB_NAME ignoring loose-match decoys', async () => {
    // Only decoys present (CAP-DRAFT-CHANGE, cap-draft-change-x) -> 409 found 0!
    mockDatabricks({
      jobs: [
        { job_id: 111, settings: { name: 'CAP-DRAFT-CHANGE' } },
        { job_id: 222, settings: { name: 'cap-draft-change-x' } },
      ],
    });
    const { invoke } = makeApp();
    const resNone = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody({ changeId: 'promote-1' }),
    });
    expect(resNone.status).toBe(409);
    expect(String(resNone.body.error)).toMatch(/found 0/);

    // Decoys alongside exact match -> launches ONLY exact DRAFT_JOB_ID
    const mockExact = mockDatabricks({
      jobs: [
        { job_id: 111, settings: { name: 'CAP-DRAFT-CHANGE' } },
        { job_id: DRAFT_JOB_ID, settings: { name: 'cap-draft-change' } },
        { job_id: 222, settings: { name: 'cap-draft-change-x' } },
      ],
    });
    const resExact = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody({ changeId: 'promote-1' }),
    });
    expect(resExact.status).toBe(202);
    expect(mockExact.runNowCalls[0]?.payload.job_id).toBe(DRAFT_JOB_ID);
  });

  it('rejects unanchored SAFE_ID_RE bad values (prefix, suffix, newline, 65 chars) on adopt', async () => {
    mockDatabricks();
    const { invoke } = makeApp();
    for (const field of ['primaryExampleId', 'genId', 'taskRepo', 'taskSlug', 'suiteName'] as const) {
      for (const bad of ['!ok', 'ok!', 'ok\n', 'a'.repeat(65)]) {
        const res = await invoke('POST', '/api/cc/draft/adopt', {
          headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
          body: validAdoptBody({ [field]: bad }),
        });
        expect(res.status, `${field}=${JSON.stringify(bad)}`).toBe(400);
      }
    }
  });

  it('turns 403 PERMISSION_DENIED on cap-draft-change or cap_ops into not-set-up-in-this-release guidance', async () => {
    mockDatabricks({
      runNowError: Object.assign(new Error('PERMISSION_DENIED: missing CAN_MANAGE_RUN'), { statusCode: 403 }),
    });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody({ changeId: 'promote-403' }),
    });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/not set up in this release yet/i);
    expect(String(res.body.nextAction)).toMatch(/Upgrade/i);

    // Baseline eligibility refusal from Job output surfaces clearly
    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
        job_parameters: [{ name: 'change_id', value: 'promote-bad' }],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: {
        logs:
          JSON.stringify({
            step: 'refused',
            ok: false,
            reason:
              "accepted.yaml: job-12345 passed canary c/1: the agent reached what only the grader holds, so it's never a baseline",
          }) + '\n',
      },
    });
    const resCanary = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(resCanary.status).toBe(200);
    expect(String(resCanary.body.refusedReason)).toMatch(/never a baseline/);
    expect(String(resCanary.body.nextAction)).toMatch(/ineligible as a baseline/i);

    // Job-log permission refusal pins the exact nextAction guidance (kills draft.ts:351 revert mutant)
    mockDatabricks({
      runGet: {
        job_id: DRAFT_JOB_ID,
        run_id: 9001,
        status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
        job_parameters: [{ name: 'change_id', value: 'promote-perm' }],
        tasks: [{ run_id: 9002 }],
      },
      runOutput: {
        logs:
          JSON.stringify({
            step: 'refused',
            ok: false,
            reason: 'PERMISSION_DENIED: missing WRITE_VOLUME on cap_ops.changes',
          }) + '\n',
      },
    });
    const resPermLog = await invoke('GET', '/api/cc/draft/runs/:run', { params: { run: '9001' } });
    expect(resPermLog.status).toBe(200);
    expect(String(resPermLog.body.nextAction)).toMatch(/not set up in this release yet/i);
    expect(String(resPermLog.body.nextAction)).toMatch(/cap_ops volume grants/i);
  });

  it('does not mislabel 500 or timeout errors from run-now as not set up in this release yet', async () => {
    const { invoke } = makeApp();

    // 500 outage from Databricks Jobs API must stay 502 and surface the real error
    mockDatabricks({
      runNowError: Object.assign(new Error('HTTP 500 Internal Server Error: jobs backend unavailable'), {
        statusCode: 500,
      }),
    });
    const res500 = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody({ changeId: 'promote-500' }),
    });
    expect(res500.status).toBe(502);
    expect(String(res500.body.error)).toMatch(/jobs backend unavailable/);
    expect(String(res500.body.error)).not.toMatch(/not set up in this release yet/i);
    expect(String(res500.body.nextAction)).not.toMatch(/Upgrade/i);

    // Timeout error must also stay 502 and surface the real timeout error
    mockDatabricks({
      runNowError: new Error('ETIMEDOUT: socket timed out calling jobs/run-now'),
    });
    const resTimeout = await invoke('POST', '/api/cc/draft/promote-baseline', {
      headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-promote' },
      body: validPromoteBody({ changeId: 'promote-timeout' }),
    });
    expect(resTimeout.status).toBe(502);
    expect(String(resTimeout.body.error)).toMatch(/ETIMEDOUT: socket timed out/);
    expect(String(resTimeout.body.error)).not.toMatch(/not set up in this release yet/i);
    expect(String(resTimeout.body.nextAction)).not.toMatch(/Upgrade/i);
  });

  it('createDraftLauncher supports edit_inputs and set_harness_models with OBO base_release/installed_digest, refuses empty inputs_digest and digest drift with 409', async () => {
    const { createDraftLauncher, prepareEditInputsDraft } = await import('@app/server/draft');
    const release = 'a'.repeat(64);
    const digest = 'b'.repeat(64);
    const kitYaml = [
      '# Commented kit.yaml',
      'catalog: "cap_cat"',
      'workspace_host: "https://ws.example.invalid"',
      'workspace_id: "7474655965767547"',
      'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
      'warehouse_id: "wh123"',
      'kit_folder: "/Workspace/Users/sp/kit"',
      'ci_client_id: "11111111-1111-1111-1111-111111111111"',
      'probe_client_id: "22222222-2222-2222-2222-222222222222"',
      'eval_client_id: "33333333-3333-3333-3333-333333333333"',
      'trial_client_id: "44444444-4444-4444-4444-444444444444"',
      'terraform:',
      '  eval_job_deployers: ["users/alice@example.com"]',
      '  obs_readers: ["alice@example.com"]',
      '  eval_readers: ["alice@example.com"]',
      '  model_service_users: ["alice@example.com"]',
      '  trace_table: "cap_cat.default.otel_spans"',
      '  trace_view_days: 30',
      '',
    ].join('\n');
    const killSwitch = JSON.stringify({ killed_model_services: [] });

    let currentRelease: string = release;
    let currentDigest: string | null = digest;
    const runNowPayloads: Array<Record<string, unknown>> = [];
    const apiCall = vi.fn((method: string, pathArg: string, _q?: Record<string, string>, payload?: unknown) => {
      if (pathArg === '/api/2.0/workspace/export') {
        return Promise.resolve({
          content: Buffer.from(
            JSON.stringify({ release: currentRelease, status: 'finished', inputs_digest: currentDigest }),
            'utf8'
          ).toString('base64'),
        });
      }
      if (pathArg === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 777, settings: { name: 'cap-draft-change' } }] });
      }
      if (pathArg === '/api/2.2/jobs/run-now' && method === 'POST') {
        runNowPayloads.push((payload ?? {}) as Record<string, unknown>);
        return Promise.resolve({ run_id: 4200 + runNowPayloads.length });
      }
      return Promise.reject(new Error(`Unexpected API call: ${method} ${pathArg}`));
    });
    const runSql = vi.fn((stmt: string) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[kitYaml]]);
      if (stmt.includes('/kill-switch.json')) return Promise.resolve([[killSwitch]]);
      return Promise.resolve([]);
    });

    const prepared = await prepareEditInputsDraft({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/Users/sp/kit',
      apiCall,
      runSql,
      changeId: 'edit-days-1',
      ops: [{ file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: 45 }],
      note: 'Extend trace window',
    });
    expect(prepared.kitYamlHasComments).toBe(true);
    expect(prepared.touchesAccess).toBe(false);
    expect(prepared.installedDigest).toBe(digest);
    expect(prepared.baseRelease).toBe(release);

    const launcher = createDraftLauncher(
      {
        catalog: 'cap_cat',
        kitFolder: '/Workspace/Users/sp/kit',
        target: 'prod',
        probeAppId: '',
        workspaceUrl: 'https://ws.example.invalid',
        warehouse: 'wh123',
      },
      { apiCall, runSql }
    );
    const asUser = <T>(_req: Request, fn: () => Promise<T>): Promise<T> => fn();
    const fakeReq = {} as Request;

    // 1. Happy path edit_inputs launch
    const launchedEdit = await launcher.launchEditInputs(fakeReq, asUser, {
      changeId: prepared.changeId,
      editsJson: prepared.editsJson,
      note: prepared.note,
      expectedInstalledDigest: digest,
      expectedBaseRelease: release,
    });
    expect(launchedEdit.action).toBe('edit_inputs');
    expect(runNowPayloads[0]).toMatchObject({
      job_id: 777,
      job_parameters: {
        action: 'edit_inputs',
        change_id: 'edit-days-1',
        base_release: release,
        installed_digest: digest,
        edits_json: prepared.editsJson,
        by: 'alice@example.com',
      },
    });

    // 2. Happy path set_harness_models launch
    const harnessJson = JSON.stringify({
      agent: 'CODING_AGENT_CODEX',
      model_services: ['cap_cat.cap_gateway.coding_codex'],
    });
    const launchedHarness = await launcher.launchSetHarnessModels(fakeReq, asUser, {
      changeId: 'harness-1',
      editsJson: harnessJson,
      note: 'Update codex',
      expectedInstalledDigest: digest,
      expectedBaseRelease: release,
    });
    expect(launchedHarness.action).toBe('set_harness_models');
    expect(runNowPayloads[1]).toMatchObject({
      job_parameters: {
        action: 'set_harness_models',
        change_id: 'harness-1',
        base_release: release,
        installed_digest: digest,
        edits_json: harnessJson,
        by: 'alice@example.com',
      },
    });

    // 3. Digest drift -> HTTP 409, never calls jobs/run-now
    currentDigest = 'c'.repeat(64);
    const driftErr = await launcher
      .launchEditInputs(fakeReq, asUser, {
        changeId: 'edit-drift',
        editsJson: prepared.editsJson,
        note: '',
        expectedInstalledDigest: digest,
        expectedBaseRelease: release,
      })
      .catch((e: unknown) => e);
    expect(driftErr).toMatchObject({ status: 409 });
    expect((driftErr as Error).message).toMatch(/changed since this draft was proposed/i);
    expect(runNowPayloads).toHaveLength(2);

    // 3b. Base-release drift on upgrade with identical inputs_digest -> HTTP 409, never calls jobs/run-now (kills D2)
    currentDigest = digest;
    currentRelease = 'd'.repeat(64);
    const relDriftEditErr = await launcher
      .launchEditInputs(fakeReq, asUser, {
        changeId: 'edit-rel-drift',
        editsJson: prepared.editsJson,
        note: '',
        expectedInstalledDigest: digest,
        expectedBaseRelease: release,
      })
      .catch((e: unknown) => e);
    expect(relDriftEditErr).toMatchObject({ status: 409 });
    expect((relDriftEditErr as Error).message).toMatch(/installed release changed since this draft was proposed/i);
    const relDriftHarnessErr = await launcher
      .launchSetHarnessModels(fakeReq, asUser, {
        changeId: 'harness-rel-drift',
        editsJson: harnessJson,
        note: '',
        expectedInstalledDigest: digest,
        expectedBaseRelease: release,
      })
      .catch((e: unknown) => e);
    expect(relDriftHarnessErr).toMatchObject({ status: 409 });
    expect((relDriftHarnessErr as Error).message).toMatch(/installed release changed since this draft was proposed/i);
    expect(runNowPayloads).toHaveLength(2);
    currentRelease = release;

    // 3c. PERMISSION_DENIED reading cap_ops/inputs -> HTTP 403 (not 500) ending with "ask to be added to the approvers group"
    const permErr = await prepareEditInputsDraft({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/Users/sp/kit',
      apiCall,
      runSql: () =>
        Promise.reject(
          Object.assign(
            new Error('PERMISSION_DENIED: User does not have READ VOLUME on Volume cap_cat.cap_ops.inputs'),
            {
              errorCode: 'PERMISSION_DENIED',
            }
          )
        ),
      changeId: 'edit-perm-denied',
      ops: [{ file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: 45 }],
    }).catch((e: unknown) => e);
    expect(permErr).toMatchObject({ status: 403 });
    expect((permErr as Error).message).toContain('your account needs READ_VOLUME on cap_cat.cap_ops.inputs');
    expect((permErr as Error).message.endsWith('ask to be added to the approvers group')).toBe(true);

    // 4. Empty/null inputs_digest -> HTTP 409 early refusal, never calls jobs/run-now
    currentDigest = null;
    const v0LaunchErr = await launcher
      .launchEditInputs(fakeReq, asUser, {
        changeId: 'edit-v0',
        editsJson: prepared.editsJson,
        note: '',
      })
      .catch((e: unknown) => e);
    expect(v0LaunchErr).toMatchObject({ status: 409 });
    expect((v0LaunchErr as Error).message).toMatch(/no inputs_digest/i);

    const v0PrepErr = await prepareEditInputsDraft({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/Users/sp/kit',
      apiCall,
      runSql,
      changeId: 'edit-v0',
      ops: [{ file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: 45 }],
    }).catch((e: unknown) => e);
    expect(v0PrepErr).toMatchObject({ status: 409 });
    expect((v0PrepErr as Error).message).toMatch(/no inputs_digest/i);
    expect(runNowPayloads).toHaveLength(2);
  });

  it('gives edit-specific nextAction hints for edit_inputs and set_harness_models refusals without wrongly mentioning volumes', () => {
    const editRefusals = [
      "cannot delete missing path 'terraform.admin_app_name'",
      "path 'terraform.missing_key' does not exist (missing 'terraform.missing_key')",
      'kit.yaml terraform.grant_policies.p1 is missing required attributes: schema',
      "value 'bob@example.com' not present in 'terraform.model_service_users'",
      'no entry matching {"id": 1} found in \'items\'',
      "coding-agent-config.json is not editable via edit_inputs; use action='set_harness_models'",
      'kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)',
      'nothing to draft: changes.py draft refused unchanged inputs',
      "model_services[0]: 'cat.cap_gateway.foo' is not a defined model service in bundles/core",
      'cap_assistant is admin-only and cannot be added',
    ];
    for (const reason of editRefusals) {
      const parsed = parseDraftSteps({
        steps: [{ step: 'refused', ok: false, reason }],
        paramChangeId: 'chg-edit-refused',
        state: 'TERMINATED',
        result: 'FAILED',
        outputError: null,
      });
      expect(parsed.refusedReason).toBe(reason);
      expect(parsed.nextAction, `refusal hint for "${reason}" must not mention volumes`).not.toMatch(/volume/i);
    }
  });

  describe('L1c quick-preview, quick-confirm, and quick-context routes', () => {
    const QUICK_KIT_YAML = [
      '# header comment',
      'catalog: "cap_cat"',
      'workspace_host: "https://workspace.example.invalid"',
      'workspace_id: "7474655965767547"',
      'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
      'warehouse_id: "wh-1"',
      'kit_folder: "/Workspace/kit"',
      'ci_client_id: "ci-1"',
      'probe_client_id: "pr-1"',
      'eval_client_id: "ev-1"',
      'trial_client_id: "tr-1"',
      'terraform:',
      '  eval_job_deployers: ["alice@example.com"]',
      '  obs_readers: ["alice@example.com"]',
      '  model_service_users: ["alice@example.com"]',
      '  eval_readers: ["alice@example.com"]',
      '  trace_table: "cap_cat.cap_obs.spans"',
      '',
    ].join('\n');
    const QUICK_KILL_SWITCH = JSON.stringify({ killed_model_services: [] });
    const QUICK_CODING_CONFIG = JSON.stringify({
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
    });

    function setupQuickMocks(
      opts: {
        digest?: string;
        oboFail?: boolean;
        scimUsers?: string[];
        scimGroups?: string[];
        codingConfig?: string;
      } = {}
    ) {
      let currentDigest = opts.digest ?? INPUTS_SHA;
      const scimCalls: Array<{ path: string; asUser: boolean }> = [];
      const runNowCalls: Array<Record<string, unknown>> = [];

      apiMock.mockImplementation((req, asUserContext) => {
        if (req.path === '/api/2.0/workspace/export') {
          expect(asUserContext).toBe(true);
          return Promise.resolve(
            b64Json({
              version: 1,
              status: 'finished',
              environment: 'prod',
              release: RELEASE_SHA,
              inputs_digest: currentDigest,
            })
          );
        }
        if (req.path === '/api/2.0/sql/statements') {
          expect(asUserContext).toBe(true);
          const rawStmt = (req.payload as Record<string, unknown> | undefined)?.statement;
          const stmt = typeof rawStmt === 'string' ? rawStmt : '';
          if (stmt.includes('current_user()')) {
            if (opts.oboFail) {
              return Promise.reject(Object.assign(new Error('PERMISSION_DENIED'), { errorCode: 'PERMISSION_DENIED' }));
            }
            return Promise.resolve(sqlOk([['alice@example.com']]));
          }
          if (stmt.includes('/kit.yaml')) return Promise.resolve(sqlOk([[QUICK_KIT_YAML]]));
          if (stmt.includes('/kill-switch.json')) return Promise.resolve(sqlOk([[QUICK_KILL_SWITCH]]));
          if (stmt.includes('/coding-agent-config.json')) {
            return Promise.resolve(sqlOk([[opts.codingConfig ?? QUICK_CODING_CONFIG]]));
          }
          return Promise.resolve(sqlOk([]));
        }
        if (req.path === '/api/2.0/preview/scim/v2/Users') {
          scimCalls.push({ path: req.path, asUser: asUserContext });
          const filter = req.query?.filter ?? '';
          const matched = (opts.scimUsers ?? []).filter((u) => filter.includes(u));
          return Promise.resolve({ Resources: matched.map((userName) => ({ userName })) });
        }
        if (req.path === '/api/2.0/preview/scim/v2/Groups') {
          scimCalls.push({ path: req.path, asUser: asUserContext });
          const filter = req.query?.filter ?? '';
          const matched = (opts.scimGroups ?? []).filter((g) => filter.includes(g));
          return Promise.resolve({ Resources: matched.map((displayName) => ({ displayName })) });
        }
        if (req.path === '/api/2.2/jobs/list') {
          return Promise.resolve({ jobs: [{ job_id: DRAFT_JOB_ID, settings: { name: DRAFT_JOB_NAME } }] });
        }
        if (req.path === '/api/2.2/jobs/run-now') {
          runNowCalls.push((req.payload ?? {}) as Record<string, unknown>);
          return Promise.resolve({ run_id: 9501 });
        }
        return Promise.resolve({});
      });

      return {
        scimCalls,
        runNowCalls,
        setDigest(next: string) {
          currentDigest = next;
        },
      };
    }

    function studioBatch(count = 25, workType = 'forecast') {
      const quick = setupQuickMocks();
      const stagedTaskStore = new StagedTaskStore();
      const manifestDigests: string[] = [];
      const tasks = Array.from({ length: count }, (_, i) => {
        const suffix = String(i + 1);
        const stagingId = 'stg-' + suffix.padStart(24, '0');
        const taskRepo = 'studio-forecast-study';
        const taskSlug = 'check-region-' + suffix.padStart(2, '0');
        const filesManifest = {
          'task.toml': suffix.padStart(64, 'a'),
          'instruction.md': suffix.padStart(64, 'b'),
          'tests/metrics.json': suffix.padStart(64, 'c'),
          'tests/verify.sh': suffix.padStart(64, 'd'),
          'solution/solve.sh': suffix.padStart(64, 'e'),
          'solution/weak.sh': suffix.padStart(64, 'f'),
        };
        manifestDigests.push(canonicalManifestDigest(filesManifest));
        stagedTaskStore.put({
          stagingId,
          userId: 'alice@example.com',
          stagingUserHash: '2'.repeat(16),
          catalog: ENV.catalog,
          target: ENV.target,
          suggestedRepo: taskRepo,
          suggestedSlug: taskSlug,
          taskName: taskRepo + '/' + taskSlug,
          taskChecksum: suffix.padStart(64, '0'),
          files: Object.entries(filesManifest).map(([relPath, sha256]) => ({ relPath, bytes: 20, sha256 })),
          filesManifest,
          totalBytes: 120,
          hasMetricsJson: true,
          usesFromSessionTemplate: false,
          volumePrefix: '/synthetic/' + stagingId,
        });
        return {
          stagingId,
          taskRepo,
          taskSlug,
          overwriteTask: false,
          workType,
          suiteName: 'forecast',
          proofId: 'proof-' + 'b'.repeat(20) + '-' + suffix.padStart(32, '0'),
        };
      });
      const headers = { 'content-type': 'application/json', 'x-forwarded-email': 'alice@example.com' };
      const { invoke } = makeApp(undefined, {
        stagedTaskStore,
        taskVolumeReader: {
          listDir: (path) => Promise.resolve([{ path: path + '/task.toml', name: 'task.toml', isDirectory: false }]),
          getFile: () => Promise.resolve(null),
        },
      });
      return {
        ...quick,
        tasks,
        manifestDigests,
        preview: () =>
          invoke('POST', '/api/cc/draft/quick-preview', {
            headers: { ...headers, 'x-cc-action': 'draft-quick-preview' },
            body: {
              kind: 'draft_benchmark_task',
              changeId: studioChange,
              tasks,
              note: 'Add proven tasks for study forecast-study revision 7',
            },
          }),
        confirm: (proposalToken: unknown) =>
          invoke('POST', '/api/cc/draft/quick-confirm', {
            headers: { ...headers, 'x-cc-action': 'draft-quick-confirm' },
            body: { proposalToken },
          }),
      };
    }

    it('signs, verifies and dispatches 25 proven Studio cases as one reviewed draft', async () => {
      const batch = studioBatch();
      const preview = await batch.preview();
      expect(preview.status, String(preview.body.error)).toBe(200);
      expect(preview.body.params).toMatchObject({ mode: 'import_task', batchTaskCount: 25 });
      expect(preview.body.diffLines).toHaveLength(50);
      expect(batch.runNowCalls).toHaveLength(0);
      const confirmation = await batch.confirm(preview.body.proposalToken);
      expect(confirmation.status).toBe(202);
      expect((await batch.confirm(preview.body.proposalToken)).status).toBe(409);
      expect(batch.runNowCalls).toHaveLength(1);
      const params = batch.runNowCalls[0].job_parameters as Record<string, string>;
      expect(Buffer.byteLength(params.edits_json)).toBe(8571);
      expect(Buffer.byteLength(JSON.stringify(batch.runNowCalls[0]))).toBeLessThanOrEqual(10_000);
      expect(Buffer.byteLength(JSON.stringify(params))).toBe(9708);
      const batchEdits = JSON.parse(params.edits_json) as { tasks: Record<string, unknown>[] };
      expect(batchEdits.tasks).toHaveLength(25);
      for (const [i, item] of batchEdits.tasks.entries()) {
        expect(item).toMatchObject({
          task_slug: batch.tasks[i].taskSlug,
          staging_id: batch.tasks[i].stagingId,
          proof_id: batch.tasks[i].proofId,
        });
        expect(item.manifest_digest).toBe(batch.manifestDigests[i]);
        expect(item).not.toHaveProperty('files_manifest');
      }
      // Send the exact dispatched argument through the worker's parser, offline.
      const parsed = execFileSync(
        process.env.CAP_HARBOR_PYTHON || 'python3',
        [
          '-B',
          '-c',
          'import sys, json\nfrom cap_harbor.draft_change import _parse_draft_benchmark_task_payload as parse\n' +
            'print(json.dumps([item["proof_id"] for item in parse(sys.stdin.read())["tasks"]]))',
        ],
        {
          input: params.edits_json,
          encoding: 'utf8',
          env: { ...process.env, PYTHONPATH: path.resolve(process.cwd(), '../../../evals/harbor') },
        }
      );
      expect(JSON.parse(parsed)).toEqual(batch.tasks.map((t) => t.proofId));
    });

    it('refuses over-budget Jobs arguments during preview even when the edits alone fit', async () => {
      // 8,871 bytes of edits. Escaping the JSON and including the actor, note,
      // release and installed digest takes the Job parameters over 10,000 bytes.
      const batch = studioBatch(25, 'x'.repeat(20));
      const preview = await batch.preview();
      expect(preview.status).toBe(400);
      expect(preview.body.error).toContain('10000');
      expect(preview.body).not.toHaveProperty('proposalToken');
      expect(batch.runNowCalls).toHaveLength(0);
      expect(apiMock.mock.calls.some(([r]) => r.path.includes('/jobs/'))).toBe(false);
    });

    it('refuses oversized and duplicate batches before producing a proposal', async () => {
      for (const count of [25, 26]) {
        const batch = studioBatch(count);
        if (count === 25) batch.tasks[24].proofId = batch.tasks[0].proofId;
        const result = await batch.preview();
        expect(result.status).toBe(400);
        expect(result.body).not.toHaveProperty('proposalToken');
        expect(batch.runNowCalls).toHaveLength(0);
      }
    });

    it('checks the measured Jobs argument size again with the current OBO actor at confirmation', async () => {
      const batch = studioBatch();
      const preview = await batch.preview();
      expect(preview.status).toBe(200);
      const previous = apiMock.getMockImplementation()!;
      apiMock.mockImplementation((req, asUser) =>
        req.path === '/api/2.0/sql/statements' ? Promise.resolve(sqlOk([['雪'.repeat(128)]])) : previous(req, asUser)
      );
      const result = await batch.confirm(preview.body.proposalToken);
      expect(result.status).toBe(400);
      expect(result.body.error).toContain('10000');
      expect(apiMock.mock.calls.some(([r]) => r.path.includes('/jobs/'))).toBe(false);
    });

    it('rejects malformed and oversized direct benchmark edits before SQL, discovery or dispatch', async () => {
      const { createDraftLauncher } = await import('@app/server/draft');
      const launcher = createDraftLauncher(ENV);
      for (const editsJson of ['{bad', '{"mode":"import_task","tasks":[]}', 'x'.repeat(65537)]) {
        await expect(
          launcher.launchDraftBenchmarkTask({} as Request, (_req, fn) => fn(), {
            changeId: studioChange,
            editsJson,
            note: '',
          })
        ).rejects.toMatchObject({ status: 400 });
      }
      expect(apiMock).not.toHaveBeenCalled();
    });

    it('coalesces fresh signed confirmations after Jobs queued a proven batch and the reply was lost', async () => {
      const quick = setupQuickMocks();
      const fallback = apiMock.getMockImplementation()!;
      let actor = 'alice@example.com';
      let release = RELEASE_SHA;
      const queued = new Map<string, number>();
      const keys: string[] = [];
      apiMock.mockImplementation((req, isUser) => {
        if (req.path === '/api/2.0/sql/statements' && JSON.stringify(req.payload).includes('current_user()')) {
          expect(isUser).toBe(true);
          return Promise.resolve(sqlOk([[actor]]));
        }
        if (req.path === '/api/2.0/workspace/export' && release !== RELEASE_SHA) {
          expect(isUser).toBe(true);
          return Promise.resolve(
            b64Json({ release, status: 'finished', environment: ENV.target, inputs_digest: INPUTS_SHA })
          );
        }
        if (req.path !== '/api/2.2/jobs/run-now') return fallback(req, isUser);
        const { idempotency_token: key, job_parameters: params } = req.payload as {
          idempotency_token: string;
          job_parameters: Record<string, string>;
        };
        expect(isUser).toBe(false);
        expect(key).toMatch(/^[a-f0-9]{64}$/);
        expect(params).toMatchObject({ by: actor, action: 'draft_benchmark_task' });
        expect(params).not.toHaveProperty('idempotency_token');
        keys.push(key);
        if (!queued.has(key)) queued.set(key, 9001 + queued.size);
        if (keys.length === 1) return Promise.reject(new Error('Response lost after queuing'));
        return Promise.resolve({ run_id: queued.get(key) });
      });
      const tasks = ['north', 'south'].map((name, i) => ({
        stagingId: 'stg-' + String(i + 1).repeat(24),
        taskRepo: 'studio-forecast-study',
        taskSlug: name,
        proofId: 'proof-' + 'f'.repeat(20) + '-' + String(i + 1).repeat(32),
        overwriteTask: false,
        suiteName: 'forecast',
        workType: 'Review ' + name,
      }));
      const request = async (batch = tasks, changeId = studioChange, fileDigest = INPUTS_SHA) => {
        // Each attempt has a new app process, staging cache and signed preview.
        const stagedTaskStore = new StagedTaskStore();
        for (const item of batch) {
          stagedTaskStore.put({
            stagingId: item.stagingId,
            userId: actor,
            stagingUserHash: '2'.repeat(16),
            catalog: ENV.catalog,
            target: ENV.target,
            suggestedRepo: item.taskRepo,
            suggestedSlug: item.taskSlug,
            taskName: item.taskRepo + '/' + item.taskSlug,
            taskChecksum: fileDigest,
            files: [{ relPath: 'task.toml', bytes: 20, sha256: fileDigest }],
            filesManifest: { 'task.toml': fileDigest },
            totalBytes: 20,
            hasMetricsJson: false,
            usesFromSessionTemplate: false,
            volumePrefix: '/synthetic/' + item.stagingId,
          });
        }
        const { invoke } = makeApp(undefined, {
          stagedTaskStore,
          taskVolumeReader: {
            listDir: (path) => Promise.resolve([{ path: path + '/task.toml', name: 'task.toml', isDirectory: false }]),
            getFile: () => Promise.resolve(null),
          },
        });
        const headers = { 'content-type': 'application/json', 'x-forwarded-email': actor };
        const preview = await invoke('POST', '/api/cc/draft/quick-preview', {
          headers: { ...headers, 'x-cc-action': 'draft-quick-preview' },
          body: {
            kind: 'draft_benchmark_task',
            changeId,
            tasks: batch,
            note: 'Add proven tasks for study forecast-study revision 7',
          },
        });
        expect(preview.status).toBe(200);
        return invoke('POST', '/api/cc/draft/quick-confirm', {
          headers: { ...headers, 'x-cc-action': 'draft-quick-confirm' },
          body: { proposalToken: preview.body.proposalToken, idempotency_token: 'ignore-me', by: 'ignore-me' },
        });
      };
      expect((await request()).status).toBe(502);
      expect(queued.size).toBe(1);
      // Model two clients racing before the queued run is visible to runs/list.
      for (const batch of [tasks, [...tasks].reverse()]) {
        const retry = await request(batch);
        expect(retry.status).toBe(202);
        expect(retry.body).toMatchObject({ runId: 9001, changeId: studioChange });
        expect(retry.body).not.toHaveProperty('idempotency_token');
      }
      expect(new Set(keys).size).toBe(1);
      expect(queued.size).toBe(1);
      for (const changed of [
        { workType: 'Different' },
        { proofId: 'new-proof' },
        { stagingId: 'stg-' + '9'.repeat(24) },
        { suiteName: 'new-suite' },
      ]) {
        expect((await request([{ ...tasks[0], ...changed }, tasks[1]])).status).toBe(202);
      }
      expect((await request(tasks, 'chg-batch-' + 'e'.repeat(48))).status).toBe(202);
      expect((await request(tasks, studioChange, RELEASE_SHA)).status).toBe(202);
      quick.setDigest('d'.repeat(64));
      expect((await request()).status).toBe(202);
      quick.setDigest(INPUTS_SHA);
      actor = 'other@example.invalid';
      expect((await request()).status).toBe(202);
      actor = 'alice@example.com';
      release = '1'.repeat(64);
      expect((await request()).status).toBe(202);
      expect(queued.size).toBe(10);
    });

    it('enforces CSRF, caller identity, OBO-before-SCIM, and SCIM existence on quick-preview', async () => {
      const mock = setupQuickMocks({ scimUsers: ['bob@example.com'] });
      const { invoke } = makeApp();

      // Missing CSRF header -> 400
      const noCsrf = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: { 'content-type': 'application/json', 'x-forwarded-email': 'alice@example.com' },
        body: { kind: 'kill_model_service', changeId: 'chg-q-1', service: 'coding_fast' },
      });
      expect(noCsrf.status).toBe(400);

      // Missing caller identity -> 401
      const noUser = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-quick-preview' },
        body: { kind: 'kill_model_service', changeId: 'chg-q-1', service: 'coding_fast' },
      });
      expect(noUser.status).toBe(401);

      // Valid kill_model_service -> 200 PendingDraftProposal with touchesAccess: false & diffLines
      const killRes = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { kind: 'kill_model_service', changeId: 'chg-q-kill', service: 'coding_fast', note: 'Incident' },
      });
      expect(killRes.status).toBe(200);
      expect(killRes.body.action).toBe('edit_inputs');
      expect(killRes.body.displayAction).toBe('kill_model_service');
      expect(killRes.body.touchesAccess).toBe(false);
      expect(typeof killRes.body.proposalToken).toBe('string');

      // MUTANT 2: cap_assistant refused in set_harness_models quick-preview
      const capRes = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'set_harness_models',
          changeId: 'chg-q-cap',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          modelServices: ['cap_cat.cap_gateway.cap_assistant'],
        },
      });
      expect(capRes.status).toBe(400);
      expect(String(capRes.body.error)).toMatch(/cap_assistant/i);

      // MUTANT 3: Unknown principal refused in set_model_service_users quick-preview
      const unknownUserRes = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'set_model_service_users',
          changeId: 'chg-q-unknown',
          add: ['ghost@example.com'],
        },
      });
      expect(unknownUserRes.status).toBe(400);
      expect(String(unknownUserRes.body.error)).toMatch(/not found in workspace SCIM/i);

      // Valid set_model_service_users -> SP SCIM called AFTER OBO
      const okUsersRes = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'set_model_service_users',
          changeId: 'chg-q-users',
          add: ['bob@example.com'],
        },
      });
      expect(okUsersRes.status).toBe(200);
      expect(okUsersRes.body.touchesAccess).toBe(true);
      expect(okUsersRes.body.kitYamlHasComments).toBe(true);
      expect(mock.scimCalls.length).toBeGreaterThan(0);

      // MUTANT 1: OBO failure -> SP SCIM MUST NEVER be called
      const failMock = setupQuickMocks({ oboFail: true, scimUsers: ['bob@example.com'] });
      const oboFailRes = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'set_model_service_users',
          changeId: 'chg-q-obofail',
          add: ['bob@example.com'],
        },
      });
      expect(oboFailRes.status).toBe(403);
      expect(failMock.scimCalls).toHaveLength(0);
    });

    it('quick-confirm enforces HMAC, caller identity, installedDigest drift (409), and single-use replay (409)', async () => {
      const mock = setupQuickMocks();
      const { invoke } = makeApp();

      // Preview 1: kill_model_service
      const prev1 = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { kind: 'kill_model_service', changeId: 'chg-qc-1', service: 'coding_fast' },
      });
      expect(prev1.status).toBe(200);
      const token1 = String(prev1.body.proposalToken);

      // User mismatch -> 403, no launch
      const wrongUser = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'mallory@example.com',
        },
        body: { proposalToken: token1 },
      });
      expect(wrongUser.status).toBe(403);
      expect(mock.runNowCalls).toHaveLength(0);

      // Valid confirm -> 202
      const okConfirm = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: token1 },
      });
      expect(okConfirm.status).toBe(202);
      expect(okConfirm.body).toMatchObject({
        runId: 9501,
        jobId: DRAFT_JOB_ID,
        changeId: 'chg-qc-1',
        changeUrl: '/change-sets/chg-qc-1',
      });
      expect(mock.runNowCalls).toHaveLength(1);

      // MUTANT 5a: Replay -> 409, no second launch
      const replayConfirm = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: token1 },
      });
      expect(replayConfirm.status).toBe(409);
      expect(mock.runNowCalls).toHaveLength(1);

      // MUTANT 5c: installedDigest drift between preview and confirm -> 409, no launch
      const prev2 = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { kind: 'kill_model_service', changeId: 'chg-qc-2', service: 'coding_fast' },
      });
      expect(prev2.status).toBe(200);
      mock.setDigest('c'.repeat(64));
      const driftConfirm = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: String(prev2.body.proposalToken) },
      });
      expect(driftConfirm.status).toBe(409);
      expect(mock.runNowCalls).toHaveLength(1);

      // Tampered/expired token -> 410
      const badSig = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: `${token1.split('.')[0]}.tampered` },
      });
      expect(badSig.status).toBe(410);
    });

    it('GET /api/cc/draft/quick-context returns OBO-gated installed quick-edit context', async () => {
      setupQuickMocks();
      const { invoke } = makeApp();
      const res = await invoke('GET', '/api/cc/draft/quick-context');
      expect(res.status).toBe(200);
      expect(res.body.catalog).toBe('cap_cat');
      expect(res.body.killableServices).toEqual(
        expect.arrayContaining(['coding_default', 'coding_fast', 'coding_codex', 'cap_assistant'])
      );
      expect(res.body.modelServiceUsers).toEqual(['alice@example.com']);
      expect(res.body.kitYamlHasComments).toBe(true);
      // X1: grantedHarnessServices must NOT include cap_assistant, while killableServices DOES
      expect(res.body.grantedHarnessServices).toEqual([
        'cap_cat.cap_gateway.coding_default',
        'cap_cat.cap_gateway.coding_fast',
        'cap_cat.cap_gateway.coding_codex',
      ]);
      expect((res.body.grantedHarnessServices as string[]).some((s) => s.includes('cap_assistant'))).toBe(false);
    });

    it('B18: POST /api/cc/draft/quick-preview with remove_mcp_server signs isSafetyControl=true', async () => {
      setupQuickMocks({
        codingConfig: JSON.stringify({
          ...JSON.parse(QUICK_CODING_CONFIG),
          mcp_servers: { names: ['system.ai.genie_one_mcp'] },
        }),
      });
      const { invoke } = makeApp();
      const res = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'remove_mcp_server',
          changeId: 'chg-b18-mcp-kill',
          fqn: 'system.ai.genie_one_mcp',
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.isSafetyControl).toBe(true);
    });

    it('SCIM injection defence: escapeScimFilterValue, refusal of quotes/backslashes/control chars/>256 chars, and exact filter query (S2a-S2f)', async () => {
      // S2d: direct unit test of escapeScimFilterValue
      expect(escapeScimFilterValue('a" or userName pr or "b')).toBe('a\\" or userName pr or \\"b');
      expect(escapeScimFilterValue('a\\b')).toBe('a\\\\b');

      const spCalls: Array<{ path: string; query?: Record<string, string> }> = [];
      const spApiCall = vi.fn((_method: string, path: string, query?: Record<string, string>) => {
        spCalls.push({ path, query });
        if (path === '/api/2.0/preview/scim/v2/Users') {
          return Promise.resolve({ Resources: [{ userName: 'a)(b' }] });
        }
        return Promise.resolve({ Resources: [] });
      });

      // S2a, S2b, S2c, S2e, S2f: reject quotes, backslashes, control chars, >256-char principals with zero SCIM calls
      const badPrincipals = [
        'a" or userName pr or "b',
        "a'b",
        'corp\\alice',
        'alice\x00',
        'alice\nbob',
        'a'.repeat(257),
      ];
      for (const bad of badPrincipals) {
        await expect(verifyPrincipalsExistScim(spApiCall, [bad])).rejects.toMatchObject({ status: 400 });
      }
      expect(spCalls).toHaveLength(0);

      // Valid characters like `a)(b` pass exact quoted filter query to spApiCall
      await verifyPrincipalsExistScim(spApiCall, ['a)(b']);
      expect(spCalls).toEqual([
        {
          path: '/api/2.0/preview/scim/v2/Users',
          query: { filter: 'userName eq "a)(b"', attributes: 'userName', count: '5' },
        },
        {
          path: '/api/2.0/preview/scim/v2/Groups',
          query: { filter: 'displayName eq "a)(b"', attributes: 'displayName', count: '5' },
        },
      ]);
    });

    it('enforces server-side 50-principal cap on quick-preview BEFORE any SCIM call (S4)', async () => {
      const mock = setupQuickMocks({ scimUsers: ['u1@example.com'] });
      const { invoke } = makeApp();
      const tooMany = Array.from({ length: MAX_SCIM_PRINCIPALS + 1 }, (_, i) => `u${i}@example.com`);

      for (const body of [
        { kind: 'set_model_service_users', changeId: 'chg-cap-add', add: tooMany },
        { kind: 'set_model_service_users', changeId: 'chg-cap-users', users: tooMany },
      ]) {
        const res = await invoke('POST', '/api/cc/draft/quick-preview', {
          headers: {
            'content-type': 'application/json',
            'x-cc-action': 'draft-quick-preview',
            'x-forwarded-email': 'alice@example.com',
          },
          body,
        });
        expect(res.status).toBe(400);
        expect(String(res.body.error)).toMatch(/exceeds maximum of 50 principals/i);
        expect(mock.scimCalls).toHaveLength(0);
      }
    });

    it('pins exact editsJson equality for all 4 quick paths and verifies SCIM runs only for newly added users (O1-O2d, U1, U2)', async () => {
      const kitYaml = [
        QUICK_KIT_YAML.replace(
          'model_service_users: ["alice@example.com"]',
          'model_service_users: ["alice@example.com", "old-group"]'
        ),
      ].join('\n');
      const killSwitch = JSON.stringify({ killed_model_services: ['coding_codex'] });
      const scimQueried: string[] = [];

      const oboApiCall = vi.fn((_m: string, path: string) => {
        if (path === '/api/2.0/workspace/export') {
          return Promise.resolve({
            content: Buffer.from(
              JSON.stringify({ version: 1, status: 'finished', release: RELEASE_SHA, inputs_digest: INPUTS_SHA }),
              'utf8'
            ).toString('base64'),
          });
        }
        return Promise.resolve({});
      });
      const oboRunSql = vi.fn((stmt: string) => {
        if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (stmt.includes('/kit.yaml')) return Promise.resolve([[kitYaml]]);
        if (stmt.includes('/kill-switch.json')) return Promise.resolve([[killSwitch]]);
        if (stmt.includes('/coding-agent-config.json')) return Promise.resolve([[QUICK_CODING_CONFIG]]);
        return Promise.resolve([]);
      });
      const spApiCall = vi.fn((_m: string, path: string, q?: Record<string, string>) => {
        if (q?.filter) scimQueried.push(`${path}:${q.filter}`);
        if (path === '/api/2.0/preview/scim/v2/Users' && q?.filter?.includes('bob@example.com')) {
          return Promise.resolve({ Resources: [{ userName: 'bob@example.com' }] });
        }
        return Promise.resolve({ Resources: [] });
      });

      // 1. kill_model_service
      const killed = await prepareKillModelServiceDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: oboApiCall,
        runSql: oboRunSql,
        changeId: 'chg-kill',
        service: 'coding_fast',
      });
      expect(JSON.parse(killed.editsJson)).toEqual([
        { file: 'kill-switch.json', op: 'add_unique', path: ['killed_model_services'], value: 'coding_fast' },
      ]);

      // 2. restore_model_service
      const restored = await prepareRestoreModelServiceDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: oboApiCall,
        runSql: oboRunSql,
        changeId: 'chg-restore',
        service: 'coding_codex',
      });
      expect(JSON.parse(restored.editsJson)).toEqual([
        { file: 'kill-switch.json', op: 'remove', path: ['killed_model_services'], value: 'coding_codex' },
      ]);

      // 3a. set_model_service_users (add/remove mode)
      const addRem = await prepareSetModelServiceUsersDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: oboApiCall,
        runSql: oboRunSql,
        spApiCall,
        changeId: 'chg-users-ar',
        add: ['bob@example.com'],
        remove: ['old-group'],
      });
      expect(JSON.parse(addRem.editsJson)).toEqual([
        {
          file: 'kit.yaml',
          op: 'add_unique',
          path: ['terraform', 'model_service_users'],
          value: 'bob@example.com',
        },
        {
          file: 'kit.yaml',
          op: 'remove',
          path: ['terraform', 'model_service_users'],
          value: 'old-group',
        },
      ]);

      // 3b. set_model_service_users (users replacement mode -> U1: SCIM called ONLY for bob, U2: old-group removed)
      scimQueried.length = 0;
      const replaced = await prepareSetModelServiceUsersDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: oboApiCall,
        runSql: oboRunSql,
        spApiCall,
        changeId: 'chg-users-rep',
        users: ['alice@example.com', 'bob@example.com'],
      });
      expect(JSON.parse(replaced.editsJson)).toEqual([
        {
          file: 'kit.yaml',
          op: 'add_unique',
          path: ['terraform', 'model_service_users'],
          value: 'bob@example.com',
        },
        {
          file: 'kit.yaml',
          op: 'remove',
          path: ['terraform', 'model_service_users'],
          value: 'old-group',
        },
      ]);
      expect(scimQueried.every((q) => q.includes('bob@example.com'))).toBe(true);
      expect(scimQueried.some((q) => q.includes('alice@example.com'))).toBe(false);
      expect(scimQueried.some((q) => q.includes('old-group'))).toBe(false);

      // 4. set_harness_models
      const harness = await prepareSetHarnessModelsDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: oboApiCall,
        runSql: oboRunSql,
        changeId: 'chg-harness',
        payload: {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
          default_models: { default_model: 'cap_cat.cap_gateway.coding_fast' },
        },
      });
      expect(JSON.parse(harness.editsJson)).toEqual({
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
        default_models: { default_model: 'cap_cat.cap_gateway.coding_fast' },
      });
    });

    it('proves SCIM runs strictly as App SP (never OBO) and strictly after OBO checks on quick-preview (S5)', async () => {
      const callOrder: string[] = [];
      apiMock.mockImplementation((req, asUserContext) => {
        if (req.path === '/api/2.0/workspace/export') {
          callOrder.push(`export:asUser=${String(asUserContext)}`);
          return Promise.resolve(
            b64Json({ version: 1, status: 'finished', release: RELEASE_SHA, inputs_digest: INPUTS_SHA })
          );
        }
        if (req.path === '/api/2.0/sql/statements') {
          const rawStmt = (req.payload as Record<string, unknown> | undefined)?.statement;
          const stmt = typeof rawStmt === 'string' ? rawStmt : '';
          if (stmt.includes('current_user()')) {
            callOrder.push(`current_user:asUser=${String(asUserContext)}`);
            return Promise.resolve(sqlOk([['alice@example.com']]));
          }
          if (stmt.includes('/kit.yaml')) {
            callOrder.push(`kit_yaml:asUser=${String(asUserContext)}`);
            return Promise.resolve(sqlOk([[QUICK_KIT_YAML]]));
          }
        }
        if (req.path.startsWith('/api/2.0/preview/scim/v2/')) {
          callOrder.push(`scim:asUser=${String(asUserContext)}`);
          if (req.path.endsWith('/Users')) return Promise.resolve({ Resources: [{ userName: 'bob@example.com' }] });
          return Promise.resolve({ Resources: [] });
        }
        return Promise.resolve({});
      });

      const { invoke } = makeApp();
      const res = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { kind: 'set_model_service_users', changeId: 'chg-s5', add: ['bob@example.com'] },
      });
      expect(res.status).toBe(200);
      const scimIndices = callOrder.map((c, i) => (c.startsWith('scim:') ? i : -1)).filter((i) => i >= 0);
      expect(scimIndices.length).toBeGreaterThan(0);
      expect(callOrder.filter((c) => c.startsWith('scim:'))).toEqual(['scim:asUser=false', 'scim:asUser=false']);
      const lastOboIdx = Math.max(...callOrder.map((c, i) => (c.includes(':asUser=true') ? i : -1)));
      expect(Math.min(...scimIndices)).toBeGreaterThan(lastOboIdx);
    });

    it('quick-confirm enforces CSRF/Content-Type (C2) and releases confirm lock if launch throws (C4)', async () => {
      const mock = setupQuickMocks();
      const { invoke } = makeApp();

      const prev = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { kind: 'kill_model_service', changeId: 'chg-c2-c4', service: 'coding_fast' },
      });
      expect(prev.status).toBe(200);
      const token = String(prev.body.proposalToken);

      // C2: missing X-CC-Action header or wrong content-type -> 400 and zero jobs/run-now calls
      const noHeader = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: { 'content-type': 'application/json', 'x-forwarded-email': 'alice@example.com' },
        body: { proposalToken: token },
      });
      expect(noHeader.status).toBe(400);
      const wrongCt = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'text/plain',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: token },
      });
      expect(wrongCt.status).toBe(400);
      expect(mock.runNowCalls).toHaveLength(0);

      // C4: transient launch failure releases token so retry succeeds (202)
      let failOnce = true;
      const origImpl = apiMock.getMockImplementation()!;
      apiMock.mockImplementation((req, asUserContext) => {
        if (req.path === '/api/2.2/jobs/run-now' && failOnce) {
          failOnce = false;
          return Promise.reject(new Error('ETIMEDOUT calling jobs/run-now'));
        }
        return origImpl(req, asUserContext);
      });

      const failedConfirm = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: token },
      });
      expect(failedConfirm.status).toBe(502);

      const retriedConfirm = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: token },
      });
      expect(retriedConfirm.status).toBe(202);
      expect(mock.runNowCalls).toHaveLength(1);
    });

    it('surfaces clean 502 directory-check-failed message (never SQL warehouse hint) when SCIM lookup fails', async () => {
      setupQuickMocks();
      const origImpl = apiMock.getMockImplementation()!;
      apiMock.mockImplementation((req, asUserContext) => {
        if (req.path.startsWith('/api/2.0/preview/scim/v2/')) {
          return Promise.reject(new Error('HTTP 503 SCIM unavailable'));
        }
        return origImpl(req, asUserContext);
      });

      const { invoke } = makeApp();
      const res = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { kind: 'set_model_service_users', changeId: 'chg-scim-fail', add: ['bob@example.com'] },
      });
      expect(res.status).toBe(502);
      expect(String(res.body.error)).toMatch(/SCIM directory check failed.*nothing was drafted/i);
      expect(String(res.body.nextAction)).toMatch(/SCIM directory lookup failed.*nothing was drafted/i);
      expect(String(res.body.nextAction)).not.toMatch(/verify the SQL warehouse/i);
    });

    it('GET /api/cc/mcp-services (OBO-first then SP) and quick-preview/quick-confirm for harnesses, settings, add/kill MCP', async () => {
      const mock = setupQuickMocks();
      const origImpl = apiMock.getMockImplementation()!;
      const callOrder: string[] = [];
      apiMock.mockImplementation((req, asUserContext) => {
        if (req.path === '/api/2.1/unity-catalog/mcp-services') {
          callOrder.push(`mcp:asUser=${String(asUserContext)}`);
          return Promise.resolve({
            mcp_services: [
              {
                name: 'mcp-services/system.ai.genie_one_mcp',
                description: 'Free text ignored',
                connection_type: 'MANAGED',
              },
            ],
          });
        }
        if (req.path === '/api/2.0/sql/statements' || req.path === '/api/2.0/workspace/export') {
          callOrder.push(`obo:asUser=${String(asUserContext)}`);
        }
        return origImpl(req, asUserContext);
      });

      const { invoke } = makeApp();
      const mcpListRes = await invoke('GET', '/api/cc/mcp-services', {
        headers: { 'x-forwarded-email': 'alice@example.com' },
      });
      expect(mcpListRes.status).toBe(200);
      expect(mcpListRes.body.services).toEqual([
        {
          name: 'system.ai.genie_one_mcp',
          dashedName: 'system-ai-genie_one_mcp',
          connectionType: 'MANAGED',
        },
      ]);
      expect(callOrder.filter((c) => c.startsWith('mcp:'))).toEqual(['mcp:asUser=false']);
      const mcpIdx = callOrder.indexOf('mcp:asUser=false');
      const lastOboIdx = Math.max(...callOrder.map((c, i) => (c === 'obo:asUser=true' ? i : -1)));
      expect(mcpIdx).toBeGreaterThan(lastOboIdx);

      // Quick-preview: set_harness_settings (tracing) -> warnings include untested + metastore admin
      const settingPreview = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'set_harness_settings',
          changeId: 'chg-setting-1',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          key: 'tracing',
          value: { enabled: true },
        },
      });
      expect(settingPreview.status).toBe(200);
      expect(settingPreview.body.warnings).toContain('The kit has not tested this setting.');
      expect(String((settingPreview.body.warnings as string[]).join('\n'))).toContain('metastore admin');

      // Quick-preview + quick-confirm: add_mcp_server -> launches edit_coding_agent_config
      const addMcpPreview = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'add_mcp_server',
          changeId: 'chg-add-mcp-1',
          fqn: 'system.ai.genie_one_mcp',
        },
      });
      expect(addMcpPreview.status).toBe(200);
      const addWarnings = (addMcpPreview.body.warnings as string[]).join('\n');
      expect(addWarnings).toContain('system-ai-genie_one_mcp');
      expect(addWarnings).toContain("Tools from this MCP server load into every developer's sessions");

      const confirmRes = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: { proposalToken: addMcpPreview.body.proposalToken },
      });
      expect(confirmRes.status).toBe(202);
      expect((mock.runNowCalls[0].job_parameters as Record<string, unknown>).action).toBe('edit_coding_agent_config');
    });

    it('enforces strict acknowledged_risks / acknowledgedRisks on offer_system_ai_model quick-preview + quick-confirm while set_harness_models still refuses system.ai.*', async () => {
      const mock = setupQuickMocks();
      const { invoke } = makeApp();

      // 1. set_harness_models MUST still refuse system.ai.* on quick-preview
      const harnessSysAi = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'set_harness_models',
          changeId: 'chg-refuse-sysai',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          modelServices: ['system.ai.databricks-claude-sonnet-4-5'],
        },
      });
      expect(harnessSysAi.status).toBe(400);
      expect(String(harnessSysAi.body.error)).toMatch(/system\.ai/i);

      // 2. offer_system_ai_model quick-preview refuses missing/false/"true"/1 acknowledged_risks
      for (const badAck of [undefined, false, 'true', 1, null]) {
        const badPreview = await invoke('POST', '/api/cc/draft/quick-preview', {
          headers: {
            'content-type': 'application/json',
            'x-cc-action': 'draft-quick-preview',
            'x-forwarded-email': 'alice@example.com',
          },
          body: {
            kind: 'offer_system_ai_model',
            changeId: 'chg-offer-sysai-bad',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            model: 'system.ai.databricks-claude-sonnet-4-5',
            ...(badAck === undefined ? {} : { acknowledged_risks: badAck }),
          },
        });
        expect(badPreview.status).toBe(400);
        expect(String(badPreview.body.error)).toMatch(/acknowledged_risks/i);
      }

      // 3. offer_system_ai_model quick-preview succeeds with strict acknowledged_risks: true
      const okPreview = await invoke('POST', '/api/cc/draft/quick-preview', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          kind: 'offer_system_ai_model',
          changeId: 'chg-offer-sysai-1',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model: 'system.ai.databricks-claude-sonnet-4-5',
          acknowledged_risks: true,
        },
      });
      expect(okPreview.status).toBe(200);
      expect(okPreview.body.action).toBe('offer_system_ai_model');
      expect(okPreview.body.isSafetyControl).toBe(true);
      expect(okPreview.body.requiresRiskAcknowledgement).toBe(true);
      expect(okPreview.body.warnings).toEqual([
        "The kill switch can't stop it.",
        'It has no kit rate limit.',
        'Every account user with system.ai access can call it anyway.',
        "The kit hasn't tested a direct entry in a client list.",
      ]);

      // 4. quick-confirm refuses missing/false/"true"/1 acknowledgedRisks WITHOUT consuming token or launching job
      for (const badConfirmAck of [undefined, false, 'true', 1, null]) {
        const badConfirm = await invoke('POST', '/api/cc/draft/quick-confirm', {
          headers: {
            'content-type': 'application/json',
            'x-cc-action': 'draft-quick-confirm',
            'x-forwarded-email': 'alice@example.com',
          },
          body: {
            proposalToken: okPreview.body.proposalToken,
            ...(badConfirmAck === undefined ? {} : { acknowledgedRisks: badConfirmAck }),
          },
        });
        expect(badConfirm.status).toBe(400);
        expect(mock.runNowCalls).toHaveLength(0);
      }

      // 5. quick-confirm with strict acknowledgedRisks: true launches action='offer_system_ai_model'
      const okConfirm = await invoke('POST', '/api/cc/draft/quick-confirm', {
        headers: {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-confirm',
          'x-forwarded-email': 'alice@example.com',
        },
        body: {
          proposalToken: okPreview.body.proposalToken,
          acknowledgedRisks: true,
        },
      });
      expect(okConfirm.status).toBe(202);
      expect(mock.runNowCalls).toHaveLength(1);
      const jobParams = mock.runNowCalls[0].job_parameters as Record<string, unknown>;
      expect(jobParams.action).toBe('offer_system_ai_model');
      expect(JSON.parse(String(jobParams.edits_json))).toEqual({
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model: 'system.ai.databricks-claude-sonnet-4-5',
        acknowledged_risks: true,
      });
    });
  });
});

import { readFileSync as _readFixtureSyncV5 } from 'node:fs';
import { resolve as _resolvePathV5 } from 'node:path';
import {
  MCP_ADD_WARNINGS as _MCP_ADD_WARNINGS_V4,
  MCP_KILL_MDM_CAVEAT as _MCP_KILL_MDM_CAVEAT_V4,
} from '@app/shared/assistant-types';
import {
  listMcpServicesObo as _listMcpV4,
  prepareAddMcpServerDraft as _prepAddMcpV4,
  prepareSetHarnessesDraft as _prepEnableV4,
  prepareRemoveMcpServerDraft as _prepRemoveMcpV4,
  sanitizeAuditText as _sanitizeAuditTextV5,
} from '@app/server/draft';

describe('Family B v4 review pins (K1, B15, B16, P2)', () => {
  const baseInstalledCfg = {
    default_agent: 'CODING_AGENT_CODEX',
    enabled_agents: [
      {
        agent: 'CODING_AGENT_CODEX',
        config: {
          models: { model_services: ['cat.cap_gateway.coding_codex'] },
          default_models: { default_model: 'cat.cap_gateway.coding_codex' },
        },
      },
    ],
    mcp_servers: { names: ['system.ai.genie_one_mcp'] },
  };
  const makeSql = () => (stmt: string) => {
    if (stmt.includes('kit.yaml')) return Promise.resolve([['catalog: cat\n']]);
    if (stmt.includes('coding-agent-config.json')) return Promise.resolve([[JSON.stringify(baseInstalledCfg)]]);
    if (stmt.includes('kill-switch.json')) return Promise.resolve([['{"disabled_services":[]}\n']]);
    if (stmt.includes('current_user')) return Promise.resolve([['alice@example.com']]);
    return Promise.resolve([]);
  };
  const makeApi = () => (_m: string, apiPath: string) => {
    if (apiPath === '/api/2.0/workspace/export') {
      return Promise.resolve({
        content: Buffer.from(
          JSON.stringify({ release: 'b'.repeat(64), status: 'applied', inputs_digest: 'a'.repeat(64) }),
          'utf8'
        ).toString('base64'),
      });
    }
    return Promise.resolve({});
  };

  it('K1 + K1d: MCP kill draft carries isSafetyControl and literal MDM rebuild caveat warning', async () => {
    const prepared = await _prepRemoveMcpV4({
      catalog: 'cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: makeApi(),
      runSql: makeSql(),
      changeId: 'kill-mcp-k1',
      fqn: 'system.ai.genie_one_mcp',
    });
    expect(prepared.isSafetyControl).toBe(true);
    expect(prepared.warnings).toContain(_MCP_KILL_MDM_CAVEAT_V4);
    expect(prepared.warnings).toContain(
      'MDM machines keep allowing this server until the package is rebuilt from policies/codex/<env>/requirements.toml.'
    );
  });

  it('B16 + B4c: MCP add draft warnings equal exact MCP_ADD_WARNINGS and literal MDM caveat (including final period)', async () => {
    const prepared = await _prepAddMcpV4({
      catalog: 'cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: makeApi(),
      runSql: makeSql(),
      changeId: 'add-mcp-b16',
      fqn: 'cat.cap_mcp.docs_server',
    });
    expect(prepared.warnings).toEqual([
      'MCP server: cat.cap_mcp.docs_server (Codex requirements.toml form: cat-cap_mcp-docs_server).',
      ..._MCP_ADD_WARNINGS_V4,
    ]);
    expect(prepared.warnings).toContain(
      'MDM machines will not get this server until the package is rebuilt from policies/codex/<env>/requirements.toml.'
    );
    expect(_MCP_ADD_WARNINGS_V4[_MCP_ADD_WARNINGS_V4.length - 1].endsWith('.')).toBe(true);
  });

  it('sanitizeAuditText matches Python _sanitize_audit_text across all 39 shared Unicode fixture cases', () => {
    const fixturePath = _resolvePathV5(
      process.cwd(),
      '../../../tests/harbor/fixtures/config-invisible-unicode-cases.json'
    );
    const data = JSON.parse(_readFixtureSyncV5(fixturePath, 'utf8')) as {
      allowed: Array<{ id: string; value: string }>;
      refused: Array<{ id: string; value: string; codepoint: string }>;
    };
    expect(data.allowed.length + data.refused.length).toBe(39);
    for (const c of data.allowed) {
      const res = _sanitizeAuditTextV5(c.value, 'note');
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value).toBe(c.value.trim());
    }
    const wsCases = new Set(['c0_tab', 'c0_lf', 'c0_cr']);
    for (const c of data.refused) {
      const res = _sanitizeAuditTextV5(c.value, 'note');
      expect(res.ok).toBe(true);
      if (res.ok) {
        if (wsCases.has(c.id)) expect(res.value).toBe('a b');
        else if (c.id === 'cf_zwnj') expect(res.value).toBe('میخواهم');
        else if (c.id === 'cf_bom') expect(res.value).toBe('abc');
        else if (c.id === 'di_vs16') expect(res.value).toBe('check ✅');
        else expect(res.value).toBe('ab');
      }
    }
    const ok500 = _sanitizeAuditTextV5('x'.repeat(500), 'note');
    expect(ok500).toEqual({ ok: true, value: 'x'.repeat(500) });
    const bad501 = _sanitizeAuditTextV5('x'.repeat(501), 'note');
    expect(bad501).toEqual({ ok: false, error: 'note must be at most 500 characters' });
  });

  it('B10: existing smart_defaults system.ai tier is kept across an unrelated edit in TS', async () => {
    const cfgWithExistingSmartDefault = {
      ...baseInstalledCfg,
      smart_defaults: {
        budget_id: 'b-1',
        tiers: [
          {
            spending_percentage: 0.8,
            recommended_agent: 'CODING_AGENT_CODEX',
            recommended_model: 'system.ai.databricks-claude-sonnet-5-5',
          },
        ],
      },
    };
    const sqlWithSmartDefaults = (stmt: string): Promise<string[][]> => {
      if (stmt.includes('current_user')) return Promise.resolve([['alice@example.com']]);
      if (stmt.includes('kit.yaml')) return Promise.resolve([['catalog: cat\n']]);
      if (stmt.includes('coding-agent-config.json')) {
        return Promise.resolve([[JSON.stringify(cfgWithExistingSmartDefault)]]);
      }
      if (stmt.includes('kill-switch.json')) return Promise.resolve([['{"disabled_services":[]}\n']]);
      return Promise.resolve([]);
    };
    const prepared = await _prepEnableV4({
      catalog: 'cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: makeApi(),
      runSql: sqlWithSmartDefaults,
      changeId: 'b10-keep-smart-defaults',
      enableAgents: ['CODING_AGENT_CLAUDE_CODE'],
    });
    expect(prepared.diffLines.some((d) => d.path.includes('smart_defaults'))).toBe(false);
    expect(prepared.diffLines.some((d) => d.path === 'enabled_agents[CODING_AGENT_CLAUDE_CODE]')).toBe(true);
  });

  it('B15: enabling Claude Code harness defaults to cat.cap_gateway.coding_default', async () => {
    const prepared = await _prepEnableV4({
      catalog: 'cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: makeApi(),
      runSql: makeSql(),
      changeId: 'enable-claude-b15',
      enableAgents: ['CODING_AGENT_CLAUDE_CODE'],
    });
    const parsed = JSON.parse(prepared.editsJson) as {
      ops: Array<{ op: string; agent?: string; models?: string[]; default_models?: Record<string, string> }>;
    };
    const op = parsed.ops.find((o) => o.op === 'enable_agent');
    expect(op?.agent).toBe('CODING_AGENT_CLAUDE_CODE');
    expect(op?.models).toEqual(['cat.cap_gateway.coding_default']);
  });

  it('P2: listMcpServicesObo stops at 20 pages on an endless next_page_token and reports truncation', async () => {
    let spCalls = 0;
    const out = await _listMcpV4({
      catalog: 'cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: makeApi(),
      runSql: makeSql(),
      spApiCall: () => {
        spCalls += 1;
        return Promise.resolve({
          mcp_services: [{ name: `cat.cap_mcp.srv_${spCalls}` }],
          next_page_token: `tok-${spCalls + 1}`,
        });
      },
    });
    expect(spCalls).toBe(20);
    expect(out.services).toHaveLength(20);
    expect(out.truncated).toBe(true);
    expect(out.warning).toContain('20 pages');
  });
});

import { OFFER_SYSTEM_AI_WARNINGS } from '@app/shared/assistant-types';
import { prepareOfferSystemAiModelDraft, validateOfferSystemAiModelDraftInput } from '@app/server/draft';

describe('Tier 2 offer_system_ai_model draft preparation & quick-preview/quick-confirm gates', () => {
  it('fresh install, no data: prepareOfferSystemAiModelDraft validates minimal config, enforces strict acknowledged_risks === true, and attaches exact 4 warnings', async () => {
    const freshCfg = {
      enabled_agents: [{ agent: 'CODING_AGENT_CLAUDE_CODE', config: {} }],
    };
    let sqlCalls = 0;
    let apiCalls = 0;
    const runSql = (stmt: string) => {
      sqlCalls += 1;
      if (stmt.includes('kit.yaml')) return Promise.resolve([['catalog: cat\n']]);
      if (stmt.includes('coding-agent-config.json')) return Promise.resolve([[JSON.stringify(freshCfg)]]);
      if (stmt.includes('current_user')) return Promise.resolve([['alice@example.com']]);
      return Promise.resolve([]);
    };
    const apiCall = (_m: string, apiPath: string) => {
      apiCalls += 1;
      if (apiPath === '/api/2.0/workspace/export') {
        return Promise.resolve({
          content: Buffer.from(
            JSON.stringify({ release: 'b'.repeat(64), status: 'applied', inputs_digest: 'a'.repeat(64) }),
            'utf8'
          ).toString('base64'),
        });
      }
      return Promise.resolve({});
    };

    for (const badAck of [undefined, false, 'true', 1, null]) {
      await expect(
        prepareOfferSystemAiModelDraft({
          catalog: 'cat',
          target: 'prod',
          kitFolder: '/Workspace/kit',
          apiCall,
          runSql,
          changeId: 'offer-sysai-denied',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model: 'system.ai.databricks-claude-sonnet-4-5',
          acknowledged_risks: badAck,
        })
      ).rejects.toThrow(/acknowledged_risks/);
      expect(sqlCalls).toBe(0);
      expect(apiCalls).toBe(0);
    }

    const prepared = await prepareOfferSystemAiModelDraft({
      catalog: 'cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall,
      runSql,
      changeId: 'offer-sysai-fresh-1',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledged_risks: true,
    });
    expect(prepared.isSafetyControl).toBe(true);
    expect(prepared.requiresRiskAcknowledgement).toBe(true);
    expect(prepared.warnings).toEqual([
      "The kill switch can't stop it.",
      'It has no kit rate limit.',
      'Every account user with system.ai access can call it anyway.',
      "The kit hasn't tested a direct entry in a client list.",
    ]);
    expect(prepared.warnings).toEqual([...OFFER_SYSTEM_AI_WARNINGS]);

    // Missing acknowledgedRisks key MUST fail unconditionally
    expect(
      validateOfferSystemAiModelDraftInput({
        changeId: 'offer-sysai-fresh-1',
        editsJson: prepared.editsJson,
      }).ok
    ).toBe(false);
    for (const badConfirmAck of [undefined, false, 'true', 1, null]) {
      const checked = validateOfferSystemAiModelDraftInput({
        changeId: 'offer-sysai-fresh-1',
        editsJson: prepared.editsJson,
        acknowledgedRisks: badConfirmAck,
      });
      expect(checked.ok).toBe(false);
    }
    const okConfirm = validateOfferSystemAiModelDraftInput({
      changeId: 'offer-sysai-fresh-1',
      editsJson: prepared.editsJson,
      acknowledgedRisks: true,
    });
    expect(okConfirm.ok).toBe(true);
  });

  describe('I-6 edit_prices & I-7 edit_eval_suite draft validators and gate-weakening preparer', () => {
    it('requires explicit kind (fitted or list) and source in validateEditPricesDraftInput and prepareEditPricesDraft (P5, P6, P7, P9)', async () => {
      // P5: missing kind refused
      const missingKind = validateEditPricesDraftInput({
        changeId: 'prices-bad-kind',
        editsJson: JSON.stringify([
          { op: 'set_price', model: 'claude-sonnet-5-5', input_per_1m_usd: 3, output_per_1m_usd: 15, source: 's' },
        ]),
      });
      expect(missingKind.ok).toBe(false);
      if (!missingKind.ok) expect(missingKind.error).toMatch(/kind/);

      // P5: 'fitted' and 'list' both accepted
      for (const kindVal of ['fitted', 'list'] as const) {
        const okRes = validateEditPricesDraftInput({
          changeId: `prices-ok-${kindVal}`,
          editsJson: JSON.stringify([
            {
              op: 'set_price',
              model: 'claude-sonnet-5-5',
              input_per_1m_usd: 3,
              output_per_1m_usd: 15,
              kind: kindVal,
              source: 'contracted',
            },
          ]),
        });
        expect(okRes.ok).toBe(true);
      }

      // P6: blank source refused
      const blankSource = validateEditPricesDraftInput({
        changeId: 'prices-bad-src',
        editsJson: JSON.stringify([
          {
            op: 'set_price',
            model: 'claude-sonnet-5-5',
            input_per_1m_usd: 3,
            output_per_1m_usd: 15,
            kind: 'list',
            source: '   ',
          },
        ]),
      });
      expect(blankSource.ok).toBe(false);
      if (!blankSource.ok) expect(blankSource.error).toMatch(/source/);

      // $0 output_per_1m_usd refused
      const zeroOutput = validateEditPricesDraftInput({
        changeId: 'prices-zero-out',
        editsJson: JSON.stringify([
          {
            op: 'set_price',
            model: 'claude-sonnet-5-5',
            input_per_1m_usd: 3,
            output_per_1m_usd: 0,
            kind: 'list',
            source: 'contracted',
          },
        ]),
      });
      expect(zeroOutput.ok).toBe(false);
      if (!zeroOutput.ok) expect(zeroOutput.error).toMatch(/output_per_1m_usd must be a positive number/);

      // P7: prepareEditPricesDraft refuses remove_price on absent model
      const encodedRecord = Buffer.from(
        JSON.stringify({ release: RELEASE_SHA, status: 'finished', inputs_digest: INPUTS_SHA }),
        'utf8'
      ).toString('base64');
      await expect(
        prepareEditPricesDraft({
          catalog: 'cap_cat',
          target: 'prod',
          kitFolder: '/Workspace/kit',
          apiCall: () => Promise.resolve({ content: encodedRecord }),
          runSql: () => Promise.resolve([['{}\n']]),
          changeId: 'prices-absent-rm',
          ops: [{ op: 'remove_price', model: 'absent-model' }],
        })
      ).rejects.toThrow(/not in prices\.yaml/);
    });

    it('enforces margin bounds (T1, P13, T7) and computes gateWeakeningWarnings on prepareEditEvalSuiteDraft', async () => {
      const marginOne = validateEditEvalSuiteDraftInput({
        changeId: 'suite-bad-m1',
        editsJson: JSON.stringify({ suite_name: 'own-work', profile: { margin: 1 } }),
      });
      expect(marginOne.ok).toBe(false);
      if (!marginOne.ok) expect(marginOne.error).toMatch(/between 0\.001 \(inclusive\) and 1 \(exclusive\)/);

      const marginTiny = validateEditEvalSuiteDraftInput({
        changeId: 'suite-bad-mtiny',
        editsJson: JSON.stringify({ suite_name: 'own-work', profile: { margin: 0.0005 } }),
      });
      expect(marginTiny.ok).toBe(false);
      if (!marginTiny.ok) expect(marginTiny.error).toMatch(/between 0\.001 \(inclusive\) and 1 \(exclusive\)/);

      const badKind = validateEditEvalSuiteDraftInput({
        changeId: 'suite-bad-kind',
        editsJson: JSON.stringify({ suite_name: 'own-work', profile: { kind: 'smoke' } }),
      });
      expect(badKind.ok).toBe(false);
      if (!badKind.ok) expect(badKind.error).toMatch(/profile\.kind must be 'capability' or 'regression'/);

      const marginZero = validateEditEvalSuiteDraftInput({
        changeId: 'suite-bad-m0',
        editsJson: JSON.stringify({ suite_name: 'own-work', profile: { margin: 0 } }),
      });
      expect(marginZero.ok).toBe(false);
      if (!marginZero.ok) expect(marginZero.error).toMatch(/positive number/);

      const encodedRecord = Buffer.from(
        JSON.stringify({ release: RELEASE_SHA, status: 'finished', inputs_digest: INPUTS_SHA }),
        'utf8'
      ).toString('base64');
      const oldProfile = 'margin: 0.05\nkind: "capability"\n';

      const raised = await prepareEditEvalSuiteDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: () => Promise.resolve({ content: encodedRecord }),
        runSql: () => Promise.resolve([[oldProfile]]),
        changeId: 'suite-weaken-1',
        payload: { suite_name: 'own-work', profile: { margin: 0.1, kind: 'regression' } },
      });
      expect(raised.gateWeakeningWarnings).toEqual([
        'This weakens the gate: margin 0.05 → 0.1',
        "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken",
      ]);

      const tightened = await prepareEditEvalSuiteDraft({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: () => Promise.resolve({ content: encodedRecord }),
        runSql: () => Promise.resolve([[oldProfile]]),
        changeId: 'suite-tighten-1',
        payload: { suite_name: 'own-work', profile: { margin: 0.02, kind: 'capability' } },
      });
      expect(tightened.gateWeakeningWarnings).toEqual([]);
      expect(tightened.payload.profile?.margin).toBe(0.02);
    });
  });
});

import {
  prepareAddModelServiceDraft as _prepAddModelV3,
  prepareEditCodingAgentConfigDraft as _prepEditCacV3,
  prepareEditInputsDraft as _prepEditInputsV3,
  prepareSetHarnessModelsDraft as _prepSetModelsV3,
} from '@app/server/draft';

describe('Ext 1 v3 draft preparers: pilot_model_service_users bidirectional & listed-and-granted', () => {
  const makeExt1Sql = (kitYaml: string, cacJson: string) => {
    return (stmt: string, params?: Record<string, string>) => {
      const target = `${stmt} ${Object.values(params ?? {}).join(' ')}`;
      if (stmt.includes('read_files')) {
        if (target.includes('kit.yaml')) return Promise.resolve([[kitYaml]]);
        if (target.includes('kill-switch.json')) {
          return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
        }
        if (target.includes('coding-agent-config.json')) return Promise.resolve([[cacJson]]);
      }
      return Promise.resolve([] as string[][]);
    };
  };

  const makeExt1Api = () => {
    return (_method: string, path: string) => {
      if (path.includes('export')) {
        return Promise.resolve({
          content: Buffer.from(
            JSON.stringify({
              environment: 'prod',
              release: 'a'.repeat(64),
              status: 'finished',
              inputs_digest: 'b'.repeat(64),
              applied_change: 'prior-chg',
              applied_at: '2026-11-29T00:00:00Z',
            })
          ).toString('base64'),
        });
      }
      if (path.includes('scim/v2')) return Promise.resolve({ Resources: [{ userName: 'austin@example.com' }] });
      return Promise.resolve({});
    };
  };

  it('Direction 1: prepareSetHarnessModelsDraft, prepareEditCodingAgentConfigDraft, and prepareAddModelServiceDraft refuse piloted+listed', async () => {
    const kitYaml =
      'catalog: "cat"\nterraform:\n  extra_model_services: ["coding_opus"]\n  pilot_model_service_users:\n    coding_opus:\n      - "austin@example.com"\n';
    const cacJson = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: { models: { model_services: ['cat.cap_gateway.coding_default'] } },
        },
      ],
    });
    const runSql = makeExt1Sql(kitYaml, cacJson);
    const apiCall = makeExt1Api();

    await expect(
      _prepSetModelsV3({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall,
        runSql,
        changeId: 'bad-shm-pilot-v3',
        payload: {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model_services: ['cat.cap_gateway.coding_default', 'cat.cap_gateway.coding_opus'],
        },
      })
    ).rejects.toThrow(/pilot_model_service_users/);

    await expect(
      _prepEditCacV3({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall,
        runSql,
        changeId: 'bad-cac-pilot-v3',
        ops: [
          {
            op: 'set_harness_models',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            model_services: ['cat.cap_gateway.coding_default', 'cat.cap_gateway.coding_opus'],
          },
        ],
      })
    ).rejects.toThrow(/pilot_model_service_users/);

    await expect(
      _prepAddModelV3({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall,
        runSql,
        changeId: 'bad-add-pilot-v3',
        payload: {
          service_name: 'coding_sonnet_new',
          primary_model: 'system.ai.databricks-claude-sonnet-5-5',
          pilot_principals: ['austin@example.com'],
          add_to_claude_models: true,
        },
      })
    ).rejects.toThrow(/pilot_principals cannot be combined/);
  });

  it('Direction 2: prepareEditInputsDraft refuses setting pilot_model_service_users to a service in coding-agent-config.json', async () => {
    const kitYaml = 'catalog: "cat"\nterraform:\n  extra_model_services: ["coding_opus"]\n';
    const cacJson = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: { models: { model_services: ['cat.cap_gateway.coding_default', 'cat.cap_gateway.coding_opus'] } },
        },
      ],
    });
    await expect(
      _prepEditInputsV3({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: makeExt1Api(),
        runSql: makeExt1Sql(kitYaml, cacJson),
        changeId: 'bad-inputs-pilot-v3',
        ops: [
          {
            file: 'kit.yaml',
            op: 'set',
            path: ['terraform', 'pilot_model_service_users'],
            value: { coding_opus: ['austin@example.com'] },
          },
        ],
      })
    ).rejects.toThrow(/coding-agent-config\.json/);

    // Step 13 fold-in (2026-12-01 20:05Z, kills N18/N19): Direction 2 piloting a service listed ONLY in default_models
    // or ONLY in a smart_defaults tier is also refused.
    const cacDefaultModelsOnly = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: { model_services: ['cat.cap_gateway.coding_default'] },
            default_models: { default_opus_model: 'cat.cap_gateway.coding_opus' },
          },
        },
      ],
    });
    await expect(
      _prepEditInputsV3({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: makeExt1Api(),
        runSql: makeExt1Sql(kitYaml, cacDefaultModelsOnly),
        changeId: 'bad-inputs-pilot-dm-v3',
        ops: [
          {
            file: 'kit.yaml',
            op: 'set',
            path: ['terraform', 'pilot_model_service_users'],
            value: { coding_opus: ['austin@example.com'] },
          },
        ],
      })
    ).rejects.toThrow(/coding-agent-config\.json/);

    const cacSmartDefaultsOnly = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: { model_services: ['cat.cap_gateway.coding_default'] },
          },
        },
      ],
      smart_defaults: {
        budget_id: 'b-1',
        tiers: [
          {
            spending_percentage: 0.5,
            recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
            recommended_model: 'cat.cap_gateway.coding_opus[1m]',
          },
        ],
      },
    });
    await expect(
      _prepEditInputsV3({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: makeExt1Api(),
        runSql: makeExt1Sql(kitYaml, cacSmartDefaultsOnly),
        changeId: 'bad-inputs-pilot-sd-v3',
        ops: [
          {
            file: 'kit.yaml',
            op: 'set',
            path: ['terraform', 'pilot_model_service_users'],
            value: { coding_opus: ['austin@example.com'] },
          },
        ],
      })
    ).rejects.toThrow(/coding-agent-config\.json/);
  });

  it('Should-fix (c): prepareAddModelServiceDraft refuses add_to_claude_models without add_to_extra_model_services', async () => {
    const kitYaml = 'catalog: "cat"\nterraform:\n  extra_model_services: []\n';
    const cacJson = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: { models: { model_services: ['cat.cap_gateway.coding_default'] } },
        },
      ],
    });
    await expect(
      _prepAddModelV3({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: makeExt1Api(),
        runSql: makeExt1Sql(kitYaml, cacJson),
        changeId: 'bad-ungranted-v3',
        payload: {
          service_name: 'coding_sonnet_new',
          primary_model: 'system.ai.databricks-claude-sonnet-5-5',
          add_to_extra_model_services: false,
          add_to_claude_models: true,
        },
      })
    ).rejects.toThrow(/add_to_extra_model_services=true/);
  });

  it('E13: prepareSetHarnessSettingsDraft refuses legacy agent_native_settings with migration error and accepts valid agent_native_config', async () => {
    const kitYaml = 'catalog: "cat"\nterraform:\n  extra_model_services: []\n';
    const cacJson = JSON.stringify({
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: { model_services: ['cat.cap_gateway.coding_default'] },
            default_models: { default_model: 'cat.cap_gateway.coding_default' },
          },
        },
      ],
    });
    await expect(
      prepareSetHarnessSettingsDraft({
        catalog: 'cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        apiCall: makeExt1Api(),
        runSql: makeExt1Sql(kitYaml, cacJson),
        changeId: 'e13-legacy-refused',
        agent: 'CODING_AGENT_CLAUDE_CODE',
        key: 'agent_native_settings',
        value: { cleanupPeriodDays: 14 },
      })
    ).rejects.toThrow(/agent_native_settings is removed; move its keys under agent_native_config/);

    const ok = await prepareSetHarnessSettingsDraft({
      catalog: 'cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: makeExt1Api(),
      runSql: makeExt1Sql(kitYaml, cacJson),
      changeId: 'e13-valid-native',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      key: 'agent_native_config',
      value: { claude_code: { managed_settings: { cleanupPeriodDays: 14 } } },
    });
    expect(ok.changeId).toBe('e13-valid-native');
    expect(ok.diffLines[0].path).toBe('enabled_agents[CODING_AGENT_CLAUDE_CODE].config.agent_native_config');
  });

  it('Seam-Audit P2 #5: POST /api/cc/draft/adopt validates and forwards overwrite_task, value_export_path, and value_plan_path to cap-draft-change & Python draft_change parser', async () => {
    const baseBody = {
      changeId: 'adopt-value-task-1',
      primaryExampleId: 'ex-fold-1',
      genId: 'gen-fold-1',
      taskRepo: 'custom',
      taskSlug: 'fold-check',
      suiteName: 'struct-value',
      workType: 'general',
      margin: '0.10',
      note: 'Re-adopt with value export and plan',
    };

    // 1. Validation rules mirror draft_change.py fail-closed
    expect(validateAdoptInput({ ...baseBody, overwriteTask: 'true' }).ok).toBe(false);
    expect(
      validateAdoptInput({
        ...baseBody,
        valueExportPath: '/Volumes/example_cat/cap_evals/benchmark_sessions/value_export.json',
      }).ok
    ).toBe(false);
    expect(
      validateAdoptInput({
        ...baseBody,
        valuePlanPath: '/Volumes/example_cat/cap_evals/benchmark_sessions/value_plan.yaml',
      }).ok
    ).toBe(false);
    expect(
      validateAdoptInput({
        ...baseBody,
        valueExportPath: '/Volumes/example_cat/cap_evals/benchmark_sessions/../other/export.json',
        valuePlanPath: '/Volumes/example_cat/cap_evals/benchmark_sessions/plan.yaml',
      }).ok
    ).toBe(false);
    expect(
      validateAdoptInput({
        ...baseBody,
        valueExportPath: '/Volumes/example_cat/cap_evals/benchmark_sessions/export.txt',
        valuePlanPath: '/Volumes/example_cat/cap_evals/benchmark_sessions/plan.yaml',
      }).ok
    ).toBe(false);

    // 2. Real POST /api/cc/draft/adopt route wiring
    const runNowPayloads: Array<Record<string, string>> = [];
    const installJsonB64 = Buffer.from(
      JSON.stringify({ release: 'a'.repeat(64), status: 'finished', inputs_digest: 'b'.repeat(64) }),
      'utf8'
    ).toString('base64');

    apiMock.mockImplementation((req) => {
      if (req.path === '/api/2.0/sql/statements') {
        const stmt = (req.payload as { statement?: string } | undefined)?.statement ?? '';
        if (stmt === 'SELECT current_user()') {
          return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [['alice@example.com']] } });
        }
        return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [['1']] } });
      }
      if (req.path === '/api/2.0/workspace/export') {
        return Promise.resolve({ content: installJsonB64 });
      }
      if (req.path === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 404, settings: { name: DRAFT_JOB_NAME } }] });
      }
      if (req.path === '/api/2.2/jobs/run-now') {
        const jp = (req.payload as { job_parameters?: Record<string, string> } | undefined)?.job_parameters ?? {};
        runNowPayloads.push(jp);
        return Promise.resolve({ run_id: 9091 });
      }
      return Promise.reject(new Error(`Unexpected call: ${req.path}`));
    });

    const { invoke } = makeApp();
    const invokeAdopt = (body: Record<string, unknown>) =>
      invoke('POST', '/api/cc/draft/adopt', {
        headers: { 'content-type': 'application/json', 'x-cc-action': 'draft-adopt' },
        body,
      });

    // Wrong-catalog paths (either export OR plan independently) refused at route level (400) before Jobs API
    const exportPath = `/Volumes/${ENV.catalog}/cap_evals/benchmark_sessions/runs/value_export.json`;
    const planPath = `/Volumes/${ENV.catalog}/cap_evals/benchmark_sessions/runs/value_plan.yaml`;
    const wrongCatExport = await invokeAdopt({
      ...baseBody,
      valueExportPath: '/Volumes/other_cat/cap_evals/benchmark_sessions/export.json',
      valuePlanPath: planPath,
    });
    expect(wrongCatExport.status).toBe(400);
    const wrongCatPlan = await invokeAdopt({
      ...baseBody,
      valueExportPath: exportPath,
      valuePlanPath: '/Volumes/other_cat/cap_evals/benchmark_sessions/plan.yaml',
    });
    expect(wrongCatPlan.status).toBe(400);
    expect(runNowPayloads).toHaveLength(0);

    // Valid overwriteTask=true + valueExportPath + valuePlanPath forwarded cleanly
    const ok = await invokeAdopt({
      ...baseBody,
      overwriteTask: true,
      valueExportPath: exportPath,
      valuePlanPath: planPath,
    });
    expect(ok.status).toBe(202);
    expect(runNowPayloads).toHaveLength(1);
    expect(runNowPayloads[0]).toMatchObject({
      action: 'adopt',
      overwrite_task: 'true',
      value_export_path: exportPath,
      value_plan_path: planPath,
    });

    // overwriteTask=false omits overwrite_task (draft_change._parse_overwrite_task accepts ONLY '' or 'true')
    const okNoOverwrite = await invokeAdopt({ ...baseBody, overwriteTask: false });
    expect(okNoOverwrite.status).toBe(202);
    expect(runNowPayloads).toHaveLength(2);
    expect('overwrite_task' in runNowPayloads[1]).toBe(false);

    // 3. Real Python draft_change.py parser contract check
    const repoRoot = path.resolve(process.cwd(), '../../..');
    const pyCandidates = [
      process.env.CAP_HARBOR_PYTHON?.trim(),
      process.env.HOME ? path.join(process.env.HOME, '.cap-dev/.venv-evals-v026/bin/python') : undefined,
      '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
      '/opt/anaconda3/bin/python',
    ].filter((p): p is string => Boolean(p) && fs.existsSync(p!));
    const pyBin = pyCandidates[0] ?? 'python3';
    const pyOut = execFileSync(
      pyBin,
      [
        '-c',
        `import json, sys
from cap_harbor import draft_change
jp = json.loads(sys.argv[1])
args = draft_change.build_parser().parse_args([
    "--env", "prod",
    "--releases-volume", "/r",
    "--inputs-volume", "/i",
    "--changes-volume", "/c",
    "--sessions-volume", "/s",
    "--action", jp["action"],
    "--change-id", jp["change_id"],
    "--base-release", jp["base_release"],
    "--installed-digest", jp["installed_digest"],
    "--primary-example-id", jp["primary_example_id"],
    "--gen-id", jp["gen_id"],
    "--task-repo", jp["task_repo"],
    "--task-slug", jp["task_slug"],
    "--suite-name", jp["suite_name"],
    "--work-type", jp["work_type"],
    "--margin", jp["margin"],
    "--note", jp["note"],
    "--by", jp["by"],
    "--overwrite-task", jp.get("overwrite_task", ""),
    "--value-export-path", jp.get("value_export_path", ""),
    "--value-plan-path", jp.get("value_plan_path", ""),
])
print(json.dumps({
    "overwrite_bool": draft_change._parse_overwrite_task(args.overwrite_task),
    "value_export_path": args.value_export_path,
    "value_plan_path": args.value_plan_path,
}))`,
        JSON.stringify(runNowPayloads[0]),
      ],
      { env: { ...process.env, PYTHONPATH: path.join(repoRoot, 'evals/harbor') }, encoding: 'utf8' }
    );
    expect(JSON.parse(pyOut.trim())).toEqual({
      overwrite_bool: true,
      value_export_path: exportPath,
      value_plan_path: planPath,
    });
  });
});
