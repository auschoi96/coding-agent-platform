// Tests for server/install-record.ts and GET /api/cc/workspace-status (Clean Room 4a Follow-up 1 + Move 5).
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
  classifyDatabricksError,
  nextActionForPermission,
  readDeployJobSchedule,
  readInstallRecord,
  readRecentApprovals,
  registerWorkspaceStatus,
} from '@app/server/install-record';

const ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: '',
  workspaceUrl: 'https://example.invalid',
  warehouse: 'wh-1',
};

function b64Json(obj: unknown): { content: string } {
  return { content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') };
}

function sqlOk(rows: string[][]) {
  return { status: { state: 'SUCCEEDED' }, result: { data_array: rows } };
}

type RouteHandler = (req: Request, res: Response) => unknown;

function makeWorkspaceStatusApp() {
  const routes = new Map<string, RouteHandler>();
  const appStub = {
    get: (path: string, handler: RouteHandler) => {
      routes.set(`GET ${path}`, handler);
    },
  };
  const asUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
    const prev = inAsUser;
    inAsUser = true;
    try {
      return await fn();
    } finally {
      inAsUser = prev;
    }
  };
  registerWorkspaceStatus(appStub as Application, asUser, ENV);

  return async () => {
    const handler = routes.get('GET /api/cc/workspace-status');
    if (!handler) throw new Error('workspace-status route not registered');
    let statusCode = 200;
    let body: Record<string, unknown> = {};
    const resStub = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: Record<string, unknown>) {
        body = payload;
        return this;
      },
    };
    await handler({} as Request, resStub as Response);
    return { status: statusCode, body };
  };
}

beforeEach(() => {
  apiMock.mockReset();
  inAsUser = false;
});

describe('classifyDatabricksError', () => {
  it('classifies permission errors before not-found errors even when text mentions "not found"', () => {
    expect(classifyDatabricksError(new Error('PERMISSION_DENIED: path not found or forbidden'))).toBe(
      'permission_denied'
    );
    expect(classifyDatabricksError({ statusCode: 403, message: 'does not exist' })).toBe('permission_denied');
    expect(classifyDatabricksError({ errorCode: 'INSUFFICIENT_PRIVILEGES', message: 'denied' })).toBe(
      'permission_denied'
    );
    expect(classifyDatabricksError({ statusCode: 404, message: 'PERMISSION_DENIED on object' })).toBe(
      'permission_denied'
    );
  });

  it('classifies genuine PATH_NOT_FOUND / RESOURCE_DOES_NOT_EXIST as not_found', () => {
    expect(classifyDatabricksError(new Error('RESOURCE_DOES_NOT_EXIST: Path does not exist'))).toBe('not_found');
    expect(classifyDatabricksError({ statusCode: 404, errorCode: 'PATH_NOT_FOUND', message: 'missing' })).toBe(
      'not_found'
    );
    expect(classifyDatabricksError(new Error('TABLE_OR_VIEW_NOT_FOUND: cap_obs.change_approvals_v1'))).toBe(
      'not_found'
    );
  });

  it('classifies generic transport failures as other', () => {
    expect(classifyDatabricksError(new Error('503 Service Unavailable'))).toBe('other');
  });
});

describe('readInstallRecord and readRecentApprovals', () => {
  it('readInstallRecord differentiates PATH_NOT_FOUND (null) from PERMISSION_DENIED (403 + nextAction)', async () => {
    const missing = await readInstallRecord(
      () => Promise.reject(new Error('PATH_NOT_FOUND: /Workspace/kit/.cap-deploy/install.json does not exist')),
      '/Workspace/kit',
      'cap_cat'
    );
    expect(missing).toEqual({ ok: true, record: null });

    const denied = await readInstallRecord(
      () =>
        Promise.reject(Object.assign(new Error('PERMISSION_DENIED: User does not have CAN_READ'), { statusCode: 403 })),
      '/Workspace/kit',
      'cap_cat'
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.kind).toBe('permission_denied');
      expect(denied.status).toBe(403);
      expect(denied.nextAction).toMatch(/CAN_READ/);
    }
  });

  it('readRecentApprovals joins history, sorts newest commit first, and handles missing table', async () => {
    const res = await readRecentApprovals(
      (stmt) => {
        if (stmt.includes('DESCRIBE HISTORY')) {
          return Promise.resolve([
            ['2', 'alice@example.invalid', '1795000000000'],
            ['5', 'bob@example.invalid', '1795003600000'],
          ]);
        }
        return Promise.resolve([
          ['chg-old', 'prod', 'a'.repeat(64), 'first note', '2'],
          ['chg-new', 'prod', 'b'.repeat(64), 'second note', '5'],
        ]);
      },
      'cap_cat',
      'prod'
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.tableMissing).toBe(false);
      expect(res.approvals.map((a) => a.changeId)).toEqual(['chg-new', 'chg-old']);
      expect(res.approvals[0].approver).toBe('bob@example.invalid');
      expect(res.approvals[1].approver).toBe('alice@example.invalid');
    }

    const missing = await readRecentApprovals(
      () => Promise.reject(new Error('TABLE_OR_VIEW_NOT_FOUND: cap_cat.cap_obs.change_approvals_v1')),
      'cap_cat',
      'prod'
    );
    expect(missing).toEqual({ ok: true, approvals: [], tableMissing: true });
  });
});

describe('GET /api/cc/workspace-status', () => {
  it('returns workspace mode with live install record and recent approvals strictly inside asUser (OBO)', async () => {
    const seenContexts: boolean[] = [];
    apiMock.mockImplementation((req, isUser) => {
      seenContexts.push(isUser);
      if (req.path === '/api/2.0/workspace/export') {
        return Promise.resolve(
          b64Json({
            release: 'a'.repeat(64),
            status: 'finished',
            inputs_digest: 'b'.repeat(64),
            applied_change: 'chg-7',
            applied_at: '2026-11-29T18:00:00Z',
            admin_code_at: '2026-11-29T18:02:00Z',
          })
        );
      }
      if (req.path === '/api/2.0/sql/statements') {
        const stmt = ((req.payload ?? {}) as { statement?: string }).statement ?? '';
        if (stmt.includes('DESCRIBE HISTORY')) {
          return Promise.resolve(sqlOk([['3', 'admin@example.invalid', '1795000000000']]));
        }
        return Promise.resolve(sqlOk([['chg-7', 'prod', 'c'.repeat(64), 'plan run 42', '3']]));
      }
      if (req.path === '/api/2.2/jobs/list') {
        return Promise.resolve({
          jobs: [{ job_id: 77, settings: { name: 'cap-deploy-prod', tags: { cap_kit: 'bootstrap' } } }],
        });
      }
      if (req.path === '/api/2.2/jobs/get') {
        return Promise.resolve({
          job_id: 77,
          settings: {
            schedule: { quartz_cron_expression: '0 30 3 * * ?', timezone_id: 'UTC', pause_status: 'PAUSED' },
          },
        });
      }
      return Promise.reject(new Error(`unexpected call: ${req.path}`));
    });

    const invoke = makeWorkspaceStatusApp();
    const res = await invoke();
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('workspace');
    expect(res.body.record).toMatchObject({
      release: 'a'.repeat(64),
      status: 'finished',
      appliedChange: 'chg-7',
    });
    expect(res.body.approvals).toHaveLength(1);
    expect(res.body.driftCheckSchedule).toEqual({
      state: 'paused',
      jobId: 77,
      cron: '0 30 3 * * ?',
      timezone: 'UTC',
      error: null,
    });
    expect(seenContexts.length).toBeGreaterThan(0);
    // OBO calls (workspace/export, sql/statements) run 100% inside asUser; SP calls (jobs/list, jobs/get) run outside asUser after OBO gate
    expect(seenContexts.slice(0, -2).every(Boolean)).toBe(true);
    expect(seenContexts.slice(-2)).toEqual([false, false]);
  });

  it('returns ci mode cleanly when install.json and change_approvals_v1 do not exist', async () => {
    apiMock.mockImplementation((req) => {
      if (req.path === '/api/2.0/workspace/export') {
        return Promise.reject(new Error('RESOURCE_DOES_NOT_EXIST: missing'));
      }
      if (req.path === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [] });
      }
      return Promise.reject(new Error('TABLE_OR_VIEW_NOT_FOUND: missing'));
    });
    const invoke = makeWorkspaceStatusApp();
    const res = await invoke();
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('ci');
    expect(res.body.record).toBeNull();
    expect(res.body.approvals).toEqual([]);
    expect(res.body.driftCheckSchedule).toEqual({
      state: 'no_job',
      jobId: null,
      cron: null,
      timezone: null,
      error: null,
    });
  });

  it('returns 403 with actionable nextAction when both install.json and approvals table deny permission (and never calls SP jobs API)', async () => {
    const calledPaths: string[] = [];
    apiMock.mockImplementation((req) => {
      calledPaths.push(req.path);
      return Promise.reject(Object.assign(new Error('PERMISSION_DENIED: forbidden'), { statusCode: 403 }));
    });
    const invoke = makeWorkspaceStatusApp();
    const res = await invoke();
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/permission denied/i);
    expect(String(res.body.nextAction)).toMatch(/CAN_READ/);
    expect(calledPaths.some((p) => p.includes('/jobs/'))).toBe(false);
  });

  it('returns partial data plus actionable recordNextAction when install.json is denied but approvals are readable', async () => {
    apiMock.mockImplementation((req) => {
      if (req.path === '/api/2.0/workspace/export') {
        return Promise.reject(
          Object.assign(new Error('PERMISSION_DENIED: no read on install.json'), { statusCode: 403 })
        );
      }
      const stmt = ((req.payload ?? {}) as { statement?: string }).statement ?? '';
      if (stmt.includes('DESCRIBE HISTORY')) return Promise.resolve(sqlOk([]));
      return Promise.resolve(sqlOk([]));
    });
    const invoke = makeWorkspaceStatusApp();
    const res = await invoke();
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('unknown');
    expect(String(res.body.recordError)).toMatch(/permission denied/i);
    expect(String(res.body.recordNextAction)).toMatch(/CAN_READ/);
  });

  it('includes honest no-membership-claim upgrade hint for cap_ops.inputs 403 without release letters or gap numbers', () => {
    const hint = nextActionForPermission(new Error('PERMISSION_DENIED: READ_VOLUME on cap_ops.inputs'), {
      catalog: 'cap_cat',
      kitFolder: '/Workspace/Users/sp/kit',
    });
    expect(hint).toContain('READ_VOLUME on cap_cat.cap_ops.inputs');
    expect(hint).toContain(
      "If your install predates this release, a workspace admin runs the notebook's upgrade once."
    );
    expect(hint).not.toMatch(/already in the approvers group/i);
    expect(hint).not.toMatch(/Release [A-Z]\b|\bgap\s+\d+/i);
  });

  it('omits upgrade hint on cap_ops.changes 403 and other non-inputs 403s (I3: only cap_ops.inputs gets the hint)', () => {
    const changesHint = nextActionForPermission(new Error('PERMISSION_DENIED: READ_VOLUME on cap_ops.changes'), {
      catalog: 'cap_cat',
      kitFolder: '/Workspace/Users/sp/kit',
    });
    expect(changesHint).toContain('READ_VOLUME on cap_cat.cap_ops.changes');
    expect(changesHint).not.toMatch(/predates this release|upgrade/i);

    const changesResourceHint = nextActionForPermission(new Error('PERMISSION_DENIED: READ_VOLUME'), {
      catalog: 'cap_cat',
      kitFolder: '/Workspace/Users/sp/kit',
      resource: 'cap_ops/changes',
    });
    expect(changesResourceHint).toContain('READ_VOLUME on cap_cat.cap_ops.changes');
    expect(changesResourceHint).not.toMatch(/predates this release|upgrade/i);

    const installHint = nextActionForPermission(new Error('PERMISSION_DENIED: install.json'), {
      catalog: 'cap_cat',
      kitFolder: '/Workspace/Users/sp/kit',
      resource: 'install.json',
    });
    expect(installHint).not.toMatch(/predates this release|upgrade/i);
  });

  it('readDeployJobSchedule reads PAUSED, UNPAUSED, no schedule (not_set_up), no job, strict exact job name, and fails closed to unknown', async () => {
    const paused = await readDeployJobSchedule((_m, p) => {
      if (p === '/api/2.2/jobs/list') {
        return Promise.resolve({
          jobs: [{ job_id: 11, settings: { name: 'cap-deploy-prod', tags: { cap_kit: 'bootstrap' } } }],
        });
      }
      return Promise.resolve({
        settings: { schedule: { quartz_cron_expression: '0 30 3 * * ?', timezone_id: 'UTC', pause_status: 'PAUSED' } },
      });
    }, 'prod');
    expect(paused).toEqual({ state: 'paused', jobId: 11, cron: '0 30 3 * * ?', timezone: 'UTC', error: null });

    const unpaused = await readDeployJobSchedule((_m, p) => {
      if (p === '/api/2.2/jobs/list') {
        return Promise.resolve({
          jobs: [{ job_id: 11, settings: { name: 'cap-deploy-prod', tags: { cap_kit: 'bootstrap' } } }],
        });
      }
      return Promise.resolve({
        settings: {
          schedule: { quartz_cron_expression: '0 30 3 * * ?', timezone_id: 'UTC', pause_status: 'UNPAUSED' },
        },
      });
    }, 'prod');
    expect(unpaused).toEqual({ state: 'unpaused', jobId: 11, cron: '0 30 3 * * ?', timezone: 'UTC', error: null });

    const notSetUp = await readDeployJobSchedule((_m, p) => {
      if (p === '/api/2.2/jobs/list') {
        return Promise.resolve({
          jobs: [{ job_id: 11, settings: { name: 'cap-deploy-prod', tags: { cap_kit: 'bootstrap' } } }],
        });
      }
      return Promise.resolve({ settings: { name: 'cap-deploy-prod' } });
    }, 'prod');
    expect(notSetUp).toEqual({ state: 'not_set_up', jobId: 11, cron: null, timezone: null, error: null });

    const noJob = await readDeployJobSchedule(() => Promise.resolve({ jobs: [] }), 'prod');
    expect(noJob).toEqual({ state: 'no_job', jobId: null, cron: null, timezone: null, error: null });

    // Substring match returned by jobs/list?name=cap-deploy-prod (e.g. cap-deploy-prod-copy) is strictly ignored without calling jobs/get
    const decoyCalls: string[] = [];
    const decoyIgnored = await readDeployJobSchedule((_m, p) => {
      decoyCalls.push(p);
      if (p === '/api/2.2/jobs/list') {
        return Promise.resolve({
          jobs: [{ job_id: 99, settings: { name: 'cap-deploy-prod-copy', tags: { cap_kit: 'bootstrap' } } }],
        });
      }
      return Promise.reject(new Error('jobs/get must not be called for non-exact job names'));
    }, 'prod');
    expect(decoyIgnored).toEqual({ state: 'no_job', jobId: null, cron: null, timezone: null, error: null });
    expect(decoyCalls).toEqual(['/api/2.2/jobs/list']);

    const denied = await readDeployJobSchedule(() => Promise.reject(new Error('PERMISSION_DENIED')), 'prod');
    expect(denied.state).toBe('unknown');
    expect(denied.error).toContain('PERMISSION_DENIED');
  });

  it('returns not_kit_job when a Job named cap-deploy-<env> exists without the cap_kit bootstrap tag', async () => {
    const spApiCall = vi.fn((_m: string, apiPath: string) => {
      if (apiPath === '/api/2.2/jobs/list') {
        return Promise.resolve({
          jobs: [{ job_id: 99, settings: { name: 'cap-deploy-prod', tags: { owner: 'manual' } } }],
        });
      }
      return Promise.reject(new Error(`unexpected call ${apiPath}`));
    });
    const out = await readDeployJobSchedule(spApiCall, 'prod');
    expect(out).toEqual({
      state: 'not_kit_job',
      jobId: null,
      cron: null,
      timezone: null,
      error: null,
    });
    expect(spApiCall).toHaveBeenCalledTimes(1);
  });
});
