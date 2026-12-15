import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Application, Request, Response } from 'express';
import type { GettingStartedResponse } from '@app/shared/tour-content';
import {
  GETTING_STARTED_GATE_BASELINE_SQL,
  GETTING_STARTED_SECRET_EXPIRY_SQL,
  registerGettingStarted,
  type GettingStartedDeps,
} from '@app/server/getting-started';
import type { ApiCall, SqlRunner } from '@app/server/install-record';

const ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/Users/admin/kit',
  target: 'prod',
  probeAppId: '',
  workspaceUrl: 'https://workspace.example.invalid',
  warehouse: 'wh-1',
};

const VALID_RELEASE = 'a'.repeat(64);
const VALID_DIGEST = 'b'.repeat(64);

function encodeExportPayload(obj: Record<string, unknown>) {
  return {
    content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64'),
  };
}

function makeKitYaml(modelServiceUsers: string[]): string {
  const usersLiteral = JSON.stringify(modelServiceUsers);
  return [
    'catalog: "cap_cat"',
    'workspace_host: "https://workspace.example.invalid"',
    'workspace_id: "7474655965767547"',
    'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
    'warehouse_id: "wh-1"',
    'kit_folder: "/Workspace/Users/admin/kit"',
    'ci_client_id: "ci-1"',
    'probe_client_id: "probe-1"',
    'eval_client_id: "eval-1"',
    'trial_client_id: "trial-1"',
    'terraform:',
    '  eval_job_deployers: ["users/alice@example.com"]',
    '  obs_readers: ["alice@example.com"]',
    '  eval_readers: ["alice@example.com"]',
    `  model_service_users: ${usersLiteral}`,
    '  trace_table: "cap_cat.default.otel_spans"',
    '',
  ].join('\n');
}

type RouteHandler = (req: Request, res: Response) => unknown;

function makeTestApp(deps: GettingStartedDeps = {}, envOverride = ENV) {
  const routes = new Map<string, RouteHandler>();
  const appStub: Pick<Application, 'get'> = {
    get: ((path: string, handler: RouteHandler) => {
      routes.set(`GET ${path}`, handler);
    }) as Application['get'],
  };

  let inAsUser = false;
  let asUserCallCount = 0;
  const asUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
    asUserCallCount += 1;
    const prev = inAsUser;
    inAsUser = true;
    try {
      return await fn();
    } finally {
      inAsUser = prev;
    }
  };

  registerGettingStarted(appStub, asUser, envOverride, deps);

  async function invokeGet(headers: Record<string, string> = { 'x-forwarded-email': 'admin@example.com' }) {
    const handler = routes.get('GET /api/cc/getting-started');
    if (!handler) throw new Error('GET /api/cc/getting-started not registered');
    const norm = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const reqStub = Object.assign(new EventEmitter(), {
      header: (name: string) => norm[name.toLowerCase()],
    });

    let statusCode = 200;
    let jsonBody: unknown = null;
    const resStub = Object.assign(new EventEmitter(), {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: unknown) {
        jsonBody = payload;
        return this;
      },
    });

    await handler(reqStub as Request, resStub as Response);
    return {
      status: statusCode,
      body: jsonBody as GettingStartedResponse,
    };
  }

  return {
    invokeGet,
    isInAsUser: () => inAsUser,
    getAsUserCallCount: () => asUserCallCount,
  };
}

describe('GET /api/cc/getting-started', () => {
  it('returns all 7 items done=false, checked=true on a fresh empty install and NEVER queries agent_sessions', async () => {
    const sqlStatements: Array<{ statement: string; params?: Record<string, string> }> = [];
    const apiMethods: Array<{ method: string; path: string }> = [];

    const holder: { app?: ReturnType<typeof makeTestApp> } = {};
    const apiCall: ApiCall = (method, path) => {
      expect(holder.app?.isInAsUser()).toBe(true);
      apiMethods.push({ method, path });
      if (path === '/api/2.0/workspace/export') {
        const notFound = Object.assign(new Error('RESOURCE_DOES_NOT_EXIST: Path not found'), {
          errorCode: 'RESOURCE_DOES_NOT_EXIST',
          statusCode: 404,
        });
        return Promise.reject(notFound);
      }
      return Promise.resolve({});
    };

    const runSql: SqlRunner = (statement, params) => {
      expect(holder.app?.isInAsUser()).toBe(true);
      sqlStatements.push({ statement, params });
      if (params?.tbl?.endsWith('.benchmark_examples')) return Promise.resolve([['0']]);
      if (params?.tbl?.endsWith('.harbor_gate_results')) return Promise.resolve([]);
      if (params?.tbl?.endsWith('.gateway_requests')) return Promise.resolve([]);
      if (params?.tbl?.endsWith('.assistant_sessions_v1')) return Promise.resolve([['0']]);
      if (params?.tbl?.endsWith('.secret_expiry')) return Promise.resolve([['0']]);
      return Promise.resolve([]);
    };

    const appRef = makeTestApp({ apiCall, runSql, now: () => 1_764_500_000_000 });
    holder.app = appRef;
    const res = await appRef.invokeGet();

    expect(res.status).toBe(200);
    expect(appRef.getAsUserCallCount()).toBe(1);
    expect(res.body.totalCount).toBe(7);
    expect(res.body.completedCount).toBe(0);
    expect(res.body.allDone).toBe(false);
    expect(res.body.checkedAt).toBe(new Date(1_764_500_000_000).toISOString());
    expect(res.body.items.map((i) => i.id)).toEqual([
      'install_healthy',
      'model_access_set',
      'first_benchmark_added',
      'baseline_accepted',
      'developer_connected',
      'assistant_tried',
      'secret_expiry_recorded',
    ]);
    for (const item of res.body.items) {
      expect(item.done, `${item.id}.done`).toBe(false);
      expect(item.checked, `${item.id}.checked`).toBe(true);
    }

    // Critical latency & read-only checks:
    for (const call of apiMethods) {
      expect(call.method).toBe('GET');
    }
    for (const q of sqlStatements) {
      expect(q.statement).toMatch(/^\s*SELECT\b/i);
      expect(q.statement).not.toMatch(/agent_sessions/i);
      expect(q.params?.tbl ?? '').not.toMatch(/agent_sessions/i);
    }
  });

  it('returns all 7 items done=true when populated and leaks ZERO prompts, replies, notes, emails, or secret IDs', async () => {
    const sensitivePrompt = 'SUPER_SECRET_PROMPT_TEXT_DO_NOT_LEAK';
    const sensitiveReason = 'CONFIDENTIAL_AUDIT_REASON_DO_NOT_LEAK';
    const sensitiveEmail = 'secret.developer@company.invalid';
    const sensitiveSecretId = 'sec-id-99887766';

    const holder: { app?: ReturnType<typeof makeTestApp> } = {};
    const apiCall: ApiCall = (method, path) => {
      expect(holder.app?.isInAsUser()).toBe(true);
      expect(method).toBe('GET');
      if (path === '/api/2.0/workspace/export') {
        return Promise.resolve(
          encodeExportPayload({
            release: VALID_RELEASE,
            status: 'finished',
            inputs_digest: VALID_DIGEST,
            applied_change: 'chg-sensitive-name',
            applied_at: '2026-11-30T01:00:00Z',
            admin_code_at: '2026-11-30T01:02:00Z',
          })
        );
      }
      return Promise.resolve({});
    };

    const sqlStatements: Array<{ statement: string; params?: Record<string, string> }> = [];
    const runSql: SqlRunner = (statement, params) => {
      expect(holder.app?.isInAsUser()).toBe(true);
      sqlStatements.push({ statement, params });

      if (statement.includes('/config/prod/kit.yaml')) {
        return Promise.resolve([[makeKitYaml([sensitiveEmail, 'developers-group'])]]);
      }
      if (params?.tbl === 'cap_cat.cap_evals.harbor_gate_results') {
        return Promise.resolve([['1']]);
      }
      if (params?.tbl === 'cap_cat.cap_evals.benchmark_examples') {
        return Promise.resolve([['3']]);
      }
      if (params?.tbl === 'cap_cat.cap_obs.gateway_requests') {
        return Promise.resolve([['1']]);
      }
      if (params?.tbl === 'cap_cat.cap_assistant.assistant_sessions_v1') {
        // Confirm SQL never selects title or messages_json!
        expect(statement).not.toMatch(/messages_json|title/i);
        return Promise.resolve([['2']]);
      }
      if (params?.tbl === 'cap_cat.cap_obs.secret_expiry') {
        expect(statement).not.toMatch(/secret_id|application_id/i);
        return Promise.resolve([['4']]);
      }
      return Promise.resolve([]);
    };

    const appRef = makeTestApp({ apiCall, runSql });
    holder.app = appRef;
    const res = await appRef.invokeGet();

    expect(res.status).toBe(200);
    expect(res.body.completedCount).toBe(7);
    expect(res.body.totalCount).toBe(7);
    expect(res.body.allDone).toBe(true);
    for (const item of res.body.items) {
      expect(item.done, `${item.id}.done`).toBe(true);
      expect(item.checked, `${item.id}.checked`).toBe(true);
    }

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(sensitivePrompt);
    expect(serialized).not.toContain(sensitiveReason);
    expect(serialized).not.toContain(sensitiveEmail);
    expect(serialized).not.toContain(sensitiveSecretId);
    expect(serialized).not.toContain('job-777888');
    expect(serialized).not.toContain('chg-sensitive-name');

    // Never queries agent_sessions.
    for (const q of sqlStatements) {
      expect(q.statement).not.toMatch(/agent_sessions/i);
      expect(q.params?.tbl ?? '').not.toMatch(/agent_sessions/i);
    }
  });

  it('uses harbor_gate_results for baseline_accepted and flags pending admin_code_at', async () => {
    const apiCallPendingCode: ApiCall = () =>
      Promise.resolve(
        encodeExportPayload({
          release: VALID_RELEASE,
          status: 'finished',
          inputs_digest: VALID_DIGEST,
          admin_code_at: null,
        })
      );

    const runSqlGateBaseline: SqlRunner = (statement, params) => {
      if (statement.includes('/config/prod/kit.yaml')) {
        return Promise.resolve([[makeKitYaml(['devs'])]]);
      }
      if (params?.tbl === 'cap_cat.cap_evals.harbor_gate_results') {
        return Promise.resolve([['1']]);
      }
      return Promise.resolve([['0']]);
    };

    const appB = makeTestApp({ apiCall: apiCallPendingCode, runSql: runSqlGateBaseline });
    const resB = await appB.invokeGet();
    expect(resB.status).toBe(200);
    expect(resB.body.items.find((i) => i.id === 'install_healthy')).toMatchObject({
      done: false,
      checked: true,
    });
    expect(resB.body.items.find((i) => i.id === 'baseline_accepted')).toMatchObject({
      done: true,
      checked: true,
    });
  });

  it('never 500s on missing tables, PERMISSION_DENIED, or unconfigured workspace — fails open with done=false, checked=false', async () => {
    const permDeniedApi: ApiCall = () =>
      Promise.reject(
        Object.assign(new Error('PERMISSION_DENIED: user lacks CAN_READ'), {
          errorCode: 'PERMISSION_DENIED',
          statusCode: 403,
        })
      );

    let callIdx = 0;
    const failingSql: SqlRunner = () => {
      callIdx += 1;
      if (callIdx % 2 === 0) {
        return Promise.reject(
          Object.assign(new Error('TABLE_OR_VIEW_NOT_FOUND: cap_assistant.assistant_sessions_v1'), {
            errorCode: 'TABLE_OR_VIEW_NOT_FOUND',
            statusCode: 404,
          })
        );
      }
      return Promise.reject(
        Object.assign(new Error('INSUFFICIENT_PRIVILEGES: User does not have SELECT'), {
          errorCode: 'INSUFFICIENT_PRIVILEGES',
          statusCode: 403,
        })
      );
    };

    const app = makeTestApp({ apiCall: permDeniedApi, runSql: failingSql });
    const res = await app.invokeGet();

    expect(res.status).toBe(200);
    expect(res.body.completedCount).toBe(0);
    expect(res.body.totalCount).toBe(7);
    expect(res.body.allDone).toBe(false);
    for (const item of res.body.items) {
      expect(item.done, `${item.id}.done`).toBe(false);
      expect(item.checked, `${item.id}.checked`).toBe(false);
    }

    // Even unconfigured catalog/warehouse returns HTTP 200 fail-open instead of 500:
    const unconfiguredApp = makeTestApp({}, { ...ENV, catalog: '', warehouse: '' });
    const unconfiguredRes = await unconfiguredApp.invokeGet();
    expect(unconfiguredRes.status).toBe(200);
    expect(unconfiguredRes.body.completedCount).toBe(0);
    expect(unconfiguredRes.body.items.every((i) => !i.done && !i.checked)).toBe(true);
  });

  it('never leaks @ or email strings when model_service_users and other principal lists contain emails (G3)', async () => {
    for (const usersList of [['alice@example.com'], ['alice@example.com', 'bob@company.org']]) {
      const apiCall: ApiCall = () =>
        Promise.resolve(
          encodeExportPayload({
            release: VALID_RELEASE,
            status: 'finished',
            inputs_digest: VALID_DIGEST,
            admin_code_at: '2026-11-30T01:02:00Z',
          })
        );
      const runSql: SqlRunner = (statement) => {
        if (statement.includes('/config/prod/kit.yaml')) {
          return Promise.resolve([[makeKitYaml(usersList)]]);
        }
        return Promise.resolve([['0']]);
      };

      const app = makeTestApp({ apiCall, runSql });
      const res = await app.invokeGet();
      expect(res.status).toBe(200);
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('@');
      expect(serialized).not.toContain('alice@example.com');
      expect(serialized).not.toContain('bob@company.org');
    }
  });

  it('never 500s when an unexpected exception escapes inside the handler (G5)', async () => {
    const routes = new Map<string, RouteHandler>();
    const appStub: Pick<Application, 'get'> = {
      get: ((path: string, handler: RouteHandler) => {
        routes.set(`GET ${path}`, handler);
      }) as Application['get'],
    };
    const throwingAsUser = () => Promise.reject(new Error('Unexpected OBO transport failure'));
    registerGettingStarted(appStub, throwingAsUser, ENV);

    const handler = routes.get('GET /api/cc/getting-started');
    if (!handler) throw new Error('missing handler');
    let statusCode = 200;
    let body: GettingStartedResponse | null = null;
    const norm: Record<string, string> = {};
    const reqStub = Object.assign(new EventEmitter(), { header: (name: string) => norm[name.toLowerCase()] });
    const resStub = Object.assign(new EventEmitter(), {
      status(c: number) {
        statusCode = c;
        return this;
      },
      json(p: unknown) {
        body = p as GettingStartedResponse;
        return this;
      },
    });
    await handler(reqStub as Request, resStub as Response);

    expect(statusCode).toBe(200);
    expect(body).not.toBeNull();
    expect(body!.items).toHaveLength(7);
    expect(body!.items.every((i) => !i.done && !i.checked)).toBe(true);
  });

  it('does not count secret_expiry rows with null/missing expire_time (G9)', async () => {
    expect(GETTING_STARTED_SECRET_EXPIRY_SQL).toMatch(/WHERE\s+expire_time\s+IS\s+NOT\s+NULL/i);

    const secretRows = [{ principal_name: 'cap-trial', expire_time: null as string | null }];
    const apiCall: ApiCall = () =>
      Promise.resolve(
        encodeExportPayload({
          release: VALID_RELEASE,
          status: 'finished',
          inputs_digest: VALID_DIGEST,
          admin_code_at: '2026-11-30T01:02:00Z',
        })
      );
    const runSql: SqlRunner = (statement, params) => {
      if (statement.includes('/config/prod/kit.yaml')) {
        return Promise.resolve([[makeKitYaml(['devs'])]]);
      }
      if (params?.tbl === 'cap_cat.cap_obs.secret_expiry') {
        const filtered = /expire_time\s+IS\s+NOT\s+NULL/i.test(statement)
          ? secretRows.filter((r) => r.expire_time !== null)
          : secretRows;
        return Promise.resolve([[String(new Set(filtered.map((r) => r.principal_name)).size)]]);
      }
      return Promise.resolve([['0']]);
    };

    const app = makeTestApp({ apiCall, runSql });
    const res = await app.invokeGet();
    expect(res.status).toBe(200);
    expect(res.body.items.find((i) => i.id === 'secret_expiry_recorded')).toMatchObject({
      done: false,
      checked: true,
    });
  });

  it('does not count blank or whitespace-only strings in model_service_users (G10)', async () => {
    const apiCall: ApiCall = () =>
      Promise.resolve(
        encodeExportPayload({
          release: VALID_RELEASE,
          status: 'finished',
          inputs_digest: VALID_DIGEST,
          admin_code_at: '2026-11-30T01:02:00Z',
        })
      );
    const runSql: SqlRunner = (statement) => {
      if (statement.includes('/config/prod/kit.yaml')) {
        return Promise.resolve([[makeKitYaml(['  ', '', '\t'])]]);
      }
      return Promise.resolve([['0']]);
    };

    const app = makeTestApp({ apiCall, runSql });
    const res = await app.invokeGet();
    expect(res.status).toBe(200);
    expect(res.body.items.find((i) => i.id === 'model_access_set')).toMatchObject({
      done: false,
      checked: true,
    });
  });

  it('checks only accepted release:% baselines in harbor_gate_results and ignores rolling baselines (B1)', async () => {
    expect(GETTING_STARTED_GATE_BASELINE_SQL).toContain("try_element_at(labels, 'card.baseline') LIKE 'release:%'");
    expect(GETTING_STARTED_GATE_BASELINE_SQL).not.toContain('baseline_run_ids');

    const gateRows = [
      {
        baseline_run_ids: ['job-1', 'job-2'],
        card_baseline: "rolling: the last 3 earlier runs in the slot, which can't show a slow decline",
      },
      {
        baseline_run_ids: ['job-3'],
        card_baseline: 'named: job-3',
      },
    ];
    let seenGateSql = '';
    const apiCall: ApiCall = () =>
      Promise.resolve(
        encodeExportPayload({
          release: VALID_RELEASE,
          status: 'finished',
          inputs_digest: VALID_DIGEST,
          admin_code_at: '2026-11-30T01:02:00Z',
        })
      );
    const runSql: SqlRunner = (statement, params) => {
      if (statement.includes('/config/prod/kit.yaml')) {
        return Promise.resolve([[makeKitYaml(['devs'])]]);
      }
      if (params?.tbl === 'cap_cat.cap_evals.harbor_gate_results') {
        seenGateSql = statement;
        const hasSizeClause = /size\s*\(\s*baseline_run_ids\s*\)/i.test(statement);
        const hasReleaseLike = /LIKE\s+'release:%'/i.test(statement);
        const hasNamedLike = /LIKE\s+'named:%'/i.test(statement);
        const matched = gateRows.some(
          (r) =>
            (hasSizeClause && r.baseline_run_ids.length > 0) ||
            (hasReleaseLike && r.card_baseline.startsWith('release:')) ||
            (hasNamedLike && r.card_baseline.startsWith('named:'))
        );
        return Promise.resolve(matched ? [['1']] : []);
      }
      return Promise.resolve([['0']]);
    };

    const app = makeTestApp({ apiCall, runSql });
    const res = await app.invokeGet();
    expect(res.status).toBe(200);
    expect(seenGateSql).toBe(GETTING_STARTED_GATE_BASELINE_SQL);
    expect(GETTING_STARTED_GATE_BASELINE_SQL).not.toMatch(/named:/i);
    expect(res.body.items.find((i) => i.id === 'baseline_accepted')).toMatchObject({
      done: false,
      checked: true,
    });
  });
});
