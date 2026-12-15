// Hardening tests for server/changes.ts (PR-I2b): OBO gating on GET /runs/:run, record() error differentiation,
// POST /plan & POST /apply approver eligibility, approve deadlock recovery, CHANGE_ID path-traversal guard,
// GET /change-sets resilience, and actionable nextAction fields across refusals.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application, Request, Response } from 'express';
import type { ChangeRef } from '@app/server/change-binding';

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

import { registerChanges } from '@app/server/changes';

interface PlanCase {
  name: string;
  run: Record<string, unknown>;
  output: Record<string, unknown>;
}

const fixture = JSON.parse(
  readFileSync(new URL('../../ops/fixtures/plan-run-cases.json', import.meta.url), 'utf8')
) as { job_id: number; run_id: number; now_ms: number; change: ChangeRef; cases: PlanCase[] };

const ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: '',
  workspaceUrl: 'https://example.invalid',
  warehouse: 'wh-1',
};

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
  registerChanges(appStub as Application, asUserImpl ?? defaultAsUser, ENV);

  async function invoke(
    method: 'GET' | 'POST',
    route: string,
    opts: { params?: Record<string, string>; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const handler = routes.get(`${method} ${route}`);
    if (!handler) throw new Error(`route not registered: ${method} ${route}`);
    const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const reqStub = {
      params: opts.params ?? {},
      body: opts.body,
      header: (name: string) => headers[name.toLowerCase()],
      is: (type: string) => (headers['content-type'] ?? 'application/json').includes(type),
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

const VALID_CHANGE_JSON = JSON.stringify({
  format: 1,
  id: 'chg',
  env: 'prod',
  base: fixture.change.base,
  tree: fixture.change.tree,
  note: 'update pins',
});

const VALID_RECORD = {
  environment: 'prod',
  release: fixture.change.base.release,
  status: 'finished',
  inputs_digest: fixture.change.base.inputs,
  applied_change: null,
  applied_at: null,
};

function makePlanRun() {
  return {
    ...fixture.cases[0].run,
    end_time: Date.now() - 60_000,
  };
}
const PLAN_OUTPUT = fixture.cases[0].output;
const ENVELOPE_SHA = 'f7b1f3d5fc37e861441913d08ab423e34fd93cdbdca1acfc89d28c9cb4d44e00';

function mockStandardDatabricks(
  opts: {
    user?: string | null;
    recordError?: Error;
    recordMissing?: boolean;
    approvalRows?: string[][];
    historyRows?: string[][];
    readBackCount?: number;
    approvers?: string[] | null;
    listRows?: string[][];
    readFilesRows?: string[][];
    failBindRunId?: number;
    runGetOutput?: Record<string, unknown>;
  } = {}
) {
  const currentUser = opts.user === undefined ? 'admin@example.invalid' : opts.user;
  const planLogs =
    opts.approvers === undefined
      ? String(PLAN_OUTPUT.logs)
      : String(PLAN_OUTPUT.logs).replace(
          '"approvers": ["admin@example.invalid"]',
          `"approvers": ${JSON.stringify(opts.approvers)}`
        );
  const runNowCalls: Array<Record<string, unknown>> = [];
  const jobsApiCalls: Array<{ path: string; asUser: boolean }> = [];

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
      return Promise.resolve(b64Json(VALID_RECORD));
    }
    if (req.path === '/api/2.0/sql/statements') {
      const payload = (req.payload ?? {}) as { statement?: string };
      const stmt = payload.statement ?? '';
      if (stmt.includes('SELECT current_user()')) {
        return Promise.resolve(sqlOk(currentUser !== null ? [[currentUser]] : []));
      }
      if (stmt.startsWith('LIST ')) {
        return Promise.resolve(sqlOk(opts.listRows ?? [['/Volumes/cap_cat/cap_ops/changes/chg/', 'chg/', '0', '0']]));
      }
      if (stmt.includes("read_files('/Volumes/cap_cat/cap_ops/changes/*/change.json'")) {
        return Promise.resolve(
          sqlOk(opts.readFilesRows ?? [['/Volumes/cap_cat/cap_ops/changes/chg/change.json', VALID_CHANGE_JSON]])
        );
      }
      if (stmt.includes("read_files('/Volumes/cap_cat/cap_ops/changes/")) {
        return Promise.resolve(sqlOk([[VALID_CHANGE_JSON]]));
      }
      if (stmt.includes('DESCRIBE HISTORY')) {
        return Promise.resolve(sqlOk(opts.historyRows ?? []));
      }
      if (stmt.includes('SELECT change_id, envelope_sha256')) {
        return Promise.resolve(sqlOk(opts.approvalRows ?? []));
      }
      if (stmt.startsWith('INSERT INTO')) {
        return Promise.resolve(sqlOk([]));
      }
      if (stmt.includes('SELECT count(*)')) {
        return Promise.resolve(sqlOk([[String(opts.readBackCount ?? 1)]]));
      }
      return Promise.reject(new Error(`unexpected SQL: ${stmt}`));
    }
    if (req.path === '/api/2.2/jobs/list') {
      return Promise.resolve({ jobs: [{ job_id: fixture.job_id, settings: { tags: { cap_kit: 'bootstrap' } } }] });
    }
    if (req.path === '/api/2.2/jobs/get') {
      return Promise.resolve({
        settings: {
          tasks: [{ python_wheel_task: { parameters: ['--release', fixture.change.tree.release] } }],
        },
      });
    }
    if (req.path === '/api/2.2/jobs/runs/list') {
      return Promise.resolve({ runs: [makePlanRun()] });
    }
    if (req.path === '/api/2.2/jobs/runs/get') {
      if (opts.failBindRunId !== undefined && req.query?.run_id === String(opts.failBindRunId)) {
        return Promise.reject(new Error('500 internal jobs API error'));
      }
      return Promise.resolve(makePlanRun());
    }
    if (req.path === '/api/2.2/jobs/runs/get-output') {
      return Promise.resolve(opts.runGetOutput ?? { logs: planLogs, logs_truncated: false });
    }
    if (req.path === '/api/2.2/jobs/run-now') {
      runNowCalls.push((req.payload ?? {}) as Record<string, unknown>);
      return Promise.resolve({ run_id: 9999 });
    }
    return Promise.reject(new Error(`unexpected API call: ${req.method} ${req.path}`));
  });

  return { runNowCalls, jobsApiCalls };
}

beforeEach(() => {
  apiMock.mockReset();
  inAsUser = false;
});

describe('OBO authz & error differentiation in changes.ts', () => {
  it('GET /runs/:run gates on asUser (OBO) first and NEVER falls back to SP when OBO fails', async () => {
    const { jobsApiCalls } = mockStandardDatabricks();
    const { invoke } = makeApp(() =>
      Promise.reject(
        Object.assign(new Error('PERMISSION_DENIED: User lacks READ_VOLUME on cap_ops.changes'), {
          statusCode: 403,
          errorCode: 'PERMISSION_DENIED',
        })
      )
    );
    const res = await invoke('GET', '/api/cc/change-sets/:id/runs/:run', { params: { id: 'chg', run: '4242' } });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/PERMISSION_DENIED/);
    expect(String(res.body.nextAction)).toMatch(/READ_VOLUME/);
    expect(jobsApiCalls).toHaveLength(0);
  });

  it('GET /runs/:run rejects null current_user() with 403 and NEVER calls Jobs API', async () => {
    const { jobsApiCalls } = mockStandardDatabricks({ user: null });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/change-sets/:id/runs/:run', { params: { id: 'chg', run: '4242' } });
    expect(res.status).toBe(403);
    expect(String(res.body.nextAction)).toMatch(/Sign out/i);
    expect(jobsApiCalls).toHaveLength(0);
  });

  it('GET /runs/:run returns steps including refused step when OBO succeeds', async () => {
    mockStandardDatabricks({
      runGetOutput: {
        logs: '{"step": "start", "t": 0.1}\n{"step": "refused", "t": 0.2, "reason": "approval expired"}\n',
      },
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/change-sets/:id/runs/:run', { params: { id: 'chg', run: '4242' } });
    expect(res.status).toBe(200);
    expect(res.body.steps).toEqual([
      { step: 'start', t: 0.1 },
      { step: 'refused', t: 0.2, reason: 'approval expired' },
    ]);
  });

  it('record() does NOT swallow PERMISSION_DENIED as null (even if message contains "not found")', async () => {
    mockStandardDatabricks({
      recordError: Object.assign(new Error('PERMISSION_DENIED: workspace object not found or user not authorized'), {
        statusCode: 403,
        errorCode: 'PERMISSION_DENIED',
      }),
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/change-sets/:id', { params: { id: 'chg' } });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/permission denied/i);
    expect(String(res.body.nextAction)).toMatch(/CAN_READ/);
  });

  it('record() returns null cleanly when install.json is genuinely RESOURCE_DOES_NOT_EXIST', async () => {
    mockStandardDatabricks({ recordMissing: true });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/change-sets/:id', { params: { id: 'chg' } });
    expect(res.status).toBe(200);
    expect(res.body.record).toBeNull();
  });

  it('POST /plan allows signed-in non-approver and starts cap-deploy', async () => {
    const { runNowCalls } = mockStandardDatabricks({ user: 'viewer@example.invalid' });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/plan', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'plan' },
      body: {},
    });
    expect(res.status).toBe(200);
    expect(res.body.run).toBe(9999);
    expect(runNowCalls).toHaveLength(1);
  });

  it('POST /plan refuses null/unauthenticated user with 403 + nextAction and never starts cap-deploy', async () => {
    const { runNowCalls } = mockStandardDatabricks({ user: null });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/plan', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'plan' },
      body: {},
    });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/identity couldn't be read/);
    expect(String(res.body.nextAction)).toMatch(/Sign out/i);
    expect(runNowCalls).toHaveLength(0);
  });

  it('POST /approve refuses non-approver with 403 + nextAction', async () => {
    mockStandardDatabricks({ user: 'viewer@example.invalid' });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/approve', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'approve' },
      body: { plan_run: String(fixture.run_id), sha256: ENVELOPE_SHA },
    });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/aren't a direct member/);
    expect(String(res.body.nextAction)).toMatch(/cap-approvers/);
  });

  it('POST /apply refuses non-approver with 403 + nextAction even when change is approved', async () => {
    const nowMs = Date.now();
    const { runNowCalls } = mockStandardDatabricks({
      user: 'viewer@example.invalid',
      approvalRows: [['chg', ENVELOPE_SHA, '2']],
      historyRows: [['2', 'admin@example.invalid', String(nowMs - 60_000)]],
    });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/apply', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'apply' },
      body: { plan_run: String(fixture.run_id) },
    });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/aren't a direct member/);
    expect(String(res.body.nextAction)).toMatch(/cap-approvers/);
    expect(runNowCalls).toHaveLength(0);
  });

  it('POST /apply refuses when card approvers could not be read (approvers: null)', async () => {
    const nowMs = Date.now();
    const { runNowCalls } = mockStandardDatabricks({
      user: 'admin@example.invalid',
      approvers: null,
      approvalRows: [['chg', ENVELOPE_SHA, '2']],
      historyRows: [['2', 'admin@example.invalid', String(nowMs - 60_000)]],
    });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/apply', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'apply' },
      body: { plan_run: String(fixture.run_id) },
    });
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/couldn't read the approvers/i);
    expect(String(res.body.nextAction)).toMatch(/bootstrap notebook/i);
    expect(runNowCalls).toHaveLength(0);
  });

  it('POST /apply succeeds for an eligible approver on an approved change', async () => {
    const nowMs = Date.now();
    const { runNowCalls } = mockStandardDatabricks({
      user: 'admin@example.invalid',
      approvalRows: [['chg', ENVELOPE_SHA, '2']],
      historyRows: [['2', 'admin@example.invalid', String(nowMs - 60_000)]],
    });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/apply', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'apply' },
      body: { plan_run: String(fixture.run_id) },
    });
    expect(res.status).toBe(200);
    expect(res.body.run).toBe(9999);
    expect(runNowCalls).toHaveLength(1);
  });
});

describe('Approve deadlock recovery, CHANGE_ID traversal guard, and GET /change-sets resilience', () => {
  it('POST /approve succeeds on a fresh plan after an expired prior approval and verifies count incremented', async () => {
    const expiredMs = Date.now() - 30 * 3600 * 1000;
    mockStandardDatabricks({
      approvalRows: [['chg', ENVELOPE_SHA, '1']],
      historyRows: [['1', 'admin@example.invalid', String(expiredMs)]],
      readBackCount: 2,
    });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/approve', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'approve' },
      body: { plan_run: String(fixture.run_id), sha256: ENVELOPE_SHA },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ approved: 'chg', plan_run: fixture.run_id, sha256: ENVELOPE_SHA, verdict: null });
  });

  it('POST /approve fails 502 if read-back count did not increase past the prior expired row', async () => {
    const expiredMs = Date.now() - 30 * 3600 * 1000;
    mockStandardDatabricks({
      approvalRows: [['chg', ENVELOPE_SHA, '1']],
      historyRows: [['1', 'admin@example.invalid', String(expiredMs)]],
      readBackCount: 1,
    });
    const { invoke } = makeApp();
    const res = await invoke('POST', '/api/cc/change-sets/:id/approve', {
      params: { id: 'chg' },
      headers: { 'x-cc-action': 'approve' },
      body: { plan_run: String(fixture.run_id), sha256: ENVELOPE_SHA },
    });
    expect(res.status).toBe(502);
    expect(String(res.body.nextAction)).toMatch(/Reload the page/);
  });

  it('rejects CHANGE_ID traversal payloads with 400 + nextAction before any Databricks API call', async () => {
    mockStandardDatabricks();
    const { invoke } = makeApp();
    for (const badId of ['..', '.', 'a..b', '.hidden', '-bad']) {
      const r1 = await invoke('GET', '/api/cc/change-sets/:id', { params: { id: badId } });
      expect(r1.status).toBe(400);
      expect(typeof r1.body.nextAction).toBe('string');

      const r2 = await invoke('POST', '/api/cc/change-sets/:id/plan', {
        params: { id: badId },
        headers: { 'x-cc-action': 'plan' },
        body: {},
      });
      expect(r2.status).toBe(400);
      expect(typeof r2.body.nextAction).toBe('string');

      const r3 = await invoke('GET', '/api/cc/change-sets/:id/runs/:run', { params: { id: badId, run: '123' } });
      expect(r3.status).toBe(400);
      expect(typeof r3.body.nextAction).toBe('string');
    }
    expect(apiMock).not.toHaveBeenCalled();
  });

  it('GET /change-sets ignores non-change entries, surfaces corrupt drafts as unreadable, and tolerates single bind() failure', async () => {
    const validChg2 = JSON.stringify({
      format: 1,
      id: 'chg2',
      env: 'prod',
      base: fixture.change.base,
      tree: fixture.change.tree,
      note: 'second change',
    });
    mockStandardDatabricks({
      listRows: [
        ['/Volumes/cap_cat/cap_ops/changes/.DS_Store', '.DS_Store', '10', '0'],
        ['/Volumes/cap_cat/cap_ops/changes/README.md', 'README.md', '50', '0'],
        ['/Volumes/cap_cat/cap_ops/changes/chg/', 'chg/', '0', '0'],
        ['/Volumes/cap_cat/cap_ops/changes/corrupt/', 'corrupt/', '0', '0'],
        ['/Volumes/cap_cat/cap_ops/changes/chg2/', 'chg2/', '0', '0'],
      ],
      readFilesRows: [
        ['/Volumes/cap_cat/cap_ops/changes/chg/change.json', VALID_CHANGE_JSON],
        ['/Volumes/cap_cat/cap_ops/changes/corrupt/change.json', '{not valid json'],
        ['/Volumes/cap_cat/cap_ops/changes/chg2/change.json', validChg2],
      ],
      failBindRunId: fixture.run_id, // bind() fails for 'chg' only
    });
    const { invoke } = makeApp();
    const res = await invoke('GET', '/api/cc/change-sets');
    expect(res.status).toBe(200);
    const changes = res.body.changes as Array<{ id: string; status: string; detail: string; nextAction?: string }>;
    expect(changes.map((c) => c.id)).toEqual(['chg', 'corrupt', 'chg2']);

    // chg had a bind() error -> per-change problem surfaced, list did NOT 500
    expect(changes[0].status).toBe('not_approvable');
    expect(changes[0].detail).toMatch(/couldn't read plan run 4242/);
    expect(typeof changes[0].nextAction).toBe('string');

    // corrupt draft -> surfaced as unreadable with nextAction
    expect(changes[1].status).toBe('unreadable');
    expect(typeof changes[1].nextAction).toBe('string');

    // sibling chg2 -> completely unaffected
    expect(changes[2].status).toBe('drafted');
  });
});
