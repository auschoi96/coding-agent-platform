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
  readInstallRecord,
  readRecentApprovals,
  registerWorkspaceStatus,
} from './install-record';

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
    expect(seenContexts.length).toBeGreaterThan(0);
    expect(seenContexts.every(Boolean)).toBe(true); // 100% OBO
  });

  it('returns ci mode cleanly when install.json and change_approvals_v1 do not exist', async () => {
    apiMock.mockImplementation((req) => {
      if (req.path === '/api/2.0/workspace/export') {
        return Promise.reject(new Error('RESOURCE_DOES_NOT_EXIST: missing'));
      }
      return Promise.reject(new Error('TABLE_OR_VIEW_NOT_FOUND: missing'));
    });
    const invoke = makeWorkspaceStatusApp();
    const res = await invoke();
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('ci');
    expect(res.body.record).toBeNull();
    expect(res.body.approvals).toEqual([]);
  });

  it('returns 403 with actionable nextAction when both install.json and approvals table deny permission', async () => {
    apiMock.mockImplementation(() =>
      Promise.reject(Object.assign(new Error('PERMISSION_DENIED: forbidden'), { statusCode: 403 }))
    );
    const invoke = makeWorkspaceStatusApp();
    const res = await invoke();
    expect(res.status).toBe(403);
    expect(String(res.body.error)).toMatch(/permission denied/i);
    expect(String(res.body.nextAction)).toMatch(/CAN_READ/);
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

  it('omits upgrade hint on cap_ops.inputs 403 when installRelease matches CAP_RELEASE', () => {
    const prev = process.env.CAP_RELEASE;
    process.env.CAP_RELEASE = 'rel-current';
    try {
      const hint = nextActionForPermission(new Error('PERMISSION_DENIED: READ_VOLUME on cap_ops.inputs'), {
        catalog: 'cap_cat',
        kitFolder: '/Workspace/Users/sp/kit',
        installRelease: 'rel-current',
      });
      expect(hint).toContain('READ_VOLUME on cap_cat.cap_ops.inputs');
      expect(hint).not.toMatch(/predates this release|upgrade/i);
    } finally {
      if (prev === undefined) delete process.env.CAP_RELEASE;
      else process.env.CAP_RELEASE = prev;
    }
  });

  it('omits upgrade hint on cap_ops.changes 403 (I3: only cap_ops.inputs gets the hint)', () => {
    const hint = nextActionForPermission(new Error('PERMISSION_DENIED: READ_VOLUME on cap_ops.changes'), {
      catalog: 'cap_cat',
      kitFolder: '/Workspace/Users/sp/kit',
    });
    expect(hint).toContain('READ_VOLUME on cap_cat.cap_ops.changes');
    expect(hint).not.toMatch(/predates this release|upgrade/i);
  });
});
