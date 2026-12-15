// Parallel confirms against a stateful fake (regression x2 + codex at once, single & multi-instance).
import type { Application, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import type { AppActionsEnv, KitEnv } from '@app/server/kit';
import { ActionConfirmStore } from '@app/server/actions/confirm';
import { registerActionRoutes } from '@app/server/actions/routes';

const EVAL_APP_ID = '11111111-2222-3333-4444-555555555555';

const ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  kitFolder: '/Workspace/kit',
  target: 'dev',
  probeAppId: 'probe-1',
  evalAppId: EVAL_APP_ID,
  workspaceUrl: 'https://example.databricks.com',
  warehouse: 'wh-123',
  workspaceId: '123',
};

const PRICES = [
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

type Handler = (req: Request, res: Response) => unknown;
const tick = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 6)));

function world(opts: { priced: boolean }) {
  const rows: Array<{ status: string; cost: number | null }> = [];
  const runNow: Record<string, number> = {};
  const oboRunSql: SqlRunner = async (statement, params = {}) => {
    await tick();
    if (/current_user\(\)/i.test(statement)) return [['approver@example.com']];
    if (/is_account_group_member/i.test(statement)) return [['true']];
    if (/is_account_group_member/i.test(statement)) return [['true']];
    if (/read_files\(/i.test(statement)) {
      if (statement.includes('prices.yaml') && opts.priced) return [[PRICES]];
      if (statement.includes('kill-switch.json')) return [[JSON.stringify({ killed_model_services: [] })]];
      throw Object.assign(new Error('PATH_NOT_FOUND'), { errorCode: 'PATH_NOT_FOUND' });
    }
    if (/^INSERT/i.test(statement.trim())) {
      rows.push({
        status: params.status,
        cost: params.estimated_cost_usd === '' ? null : Number(params.estimated_cost_usd),
      });
      return [];
    }
    if (/FROM IDENTIFIER\(:tbl\)/i.test(statement)) {
      const max = Number(params.max_launch_usd);
      const sum = rows.filter((r) => r.status === 'started').reduce((a, r) => a + Math.max(r.cost ?? max, 0), 0);
      return [[String(sum)]];
    }
    return [];
  };
  const oboApiCall: ApiCall = async (_m, p) => {
    await tick();
    if (p === '/api/2.0/workspace/export') {
      return {
        content: Buffer.from(
          JSON.stringify({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) })
        ).toString('base64'),
      };
    }
    throw new Error(`unexpected obo ${p}`);
  };
  const spApiCall: ApiCall = async (_m, p, q, payload) => {
    await tick();
    if (p.startsWith('/api/2.1/unity-catalog/model-services/')) {
      return {
        config: {
          routing: {
            destinations: [{ name: `models/${p.includes('coding_codex') ? 'gpt-6-1-sol' : 'claude-sonnet-5-5'}` }],
          },
        },
      };
    }
    if (p === '/api/2.2/jobs/list') {
      const name = q?.name ?? '';
      return { jobs: [{ job_id: name === 'cap-harbor-codex' ? 22222 : 11111, settings: { name } }] };
    }
    if (p === '/api/2.2/jobs/get') {
      const id = Number(q?.job_id);
      return {
        job_id: id,
        settings: {
          name: id === 22222 ? 'cap-harbor-codex' : 'cap-harbor-regression',
          run_as: { service_principal_name: EVAL_APP_ID },
        },
      };
    }
    if (p === '/api/2.2/jobs/runs/list') {
      const n = runNow[String(q?.job_id)] ?? 0;
      return { runs: n > 0 ? [{ run_id: 1, state: { life_cycle_state: 'RUNNING' } }] : [] };
    }
    if (p === '/api/2.2/jobs/run-now') {
      const id = String((payload as { job_id: number }).job_id);
      runNow[id] = (runNow[id] ?? 0) + 1;
      return { run_id: 900 + Object.values(runNow).reduce((a, b) => a + b, 0) };
    }
    throw new Error(`unexpected ${p}`);
  };
  return { rows, runNow, oboRunSql, oboApiCall, spApiCall };
}

function instance(w: ReturnType<typeof world>, caps: AppActionsEnv) {
  const routes = new Map<string, Handler>();
  const rawApp: unknown = {
    get: (p: string, h: Handler) => routes.set(`GET ${p}`, h),
    post: (p: string, h: Handler) => routes.set(`POST ${p}`, h),
  };
  const asUser: AsUser = async (_req, fn) => fn();
  registerActionRoutes(rawApp as Application, asUser, ENV, {
    actionsEnv: () => caps,
    oboRunSql: w.oboRunSql,
    oboApiCall: w.oboApiCall,
    spApiCall: w.spApiCall,
    confirmStore: new ActionConfirmStore(),
  });
  return async (p: string, body: unknown) => {
    let status = 200;
    let json: Record<string, unknown> = {};
    const rawReq: unknown = {
      body,
      header: (n: string) => ({ 'content-type': 'application/json', 'x-cap-request': '1' })[n.toLowerCase()],
      is: () => true,
    };
    const rawRes: unknown = {
      status(c: number) {
        status = c;
        return this;
      },
      json(d: Record<string, unknown>) {
        json = d;
        return this;
      },
    };
    await routes.get(`POST ${p}`)!(rawReq as Request, rawRes as Response);
    return { status, body: json };
  };
}

const body = (job_key: string) => ({
  action_name: 'launch_eval_run',
  params: { job_key, suite: 'suites/calibrated.yaml', arms: [], attempts: 3, n_concurrent: 2 },
});

async function prepConfirmAll(calls: Array<{ post: ReturnType<typeof instance>; job: string }>, ack: boolean) {
  const tokens = [];
  for (const c of calls) {
    const prep = await c.post('/api/cc/actions/prepare', body(c.job));
    expect(prep.status).toBe(200);
    tokens.push({ post: c.post, token: prep.body.confirm_token });
  }
  return Promise.all(
    tokens.map((t) =>
      t.post('/api/cc/actions/confirm', { confirm_token: t.token, ...(ack ? { acknowledge_unknown_cost: true } : {}) })
    )
  );
}

describe('parallel confirms: 3 tokens confirmed at once', () => {
  it('S1: one instance, same job, priced: exactly one run-now', async () => {
    const w = world({ priced: true });
    const post = instance(w, { allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '25', dailyUsdCapRaw: '30' });
    await prepConfirmAll(
      [
        { post, job: 'cap_harbor_regression' },
        { post, job: 'cap_harbor_regression' },
        { post, job: 'cap_harbor_regression' },
      ],
      false
    );
    expect(Object.values(w.runNow).reduce((a, b) => a + b, 0)).toBe(1);
    expect(w.rows.filter((r) => r.status === 'started')).toHaveLength(1);
  });

  it('S2: one instance, unknown cost $25/$30: regression x2 + codex at once launches 1 run and records <= $30', async () => {
    const w = world({ priced: false });
    const post = instance(w, { allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '25', dailyUsdCapRaw: '30' });
    const out = await prepConfirmAll(
      [
        { post, job: 'cap_harbor_regression' },
        { post, job: 'cap_harbor_regression' },
        { post, job: 'cap_harbor_codex' },
      ],
      true
    );
    const launched = Object.values(w.runNow).reduce((a, b) => a + b, 0);
    const startedRows = w.rows.filter((r) => r.status === 'started');
    expect(launched).toBe(1);
    expect(startedRows).toHaveLength(1);
    expect(startedRows.length * 25).toBeLessThanOrEqual(30);
    expect(out.filter((o) => o.status === 200)).toHaveLength(1);
    expect(out.filter((o) => o.status === 409)).toHaveLength(2);
  });

  it('S3: three instances (no shared lock), same job, unknown cost $25/$30 stays under daily cap', async () => {
    const w = world({ priced: false });
    const caps = { allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '25', dailyUsdCapRaw: '30' };
    const [a, b, c] = [instance(w, caps), instance(w, caps), instance(w, caps)];
    await prepConfirmAll(
      [
        { post: a, job: 'cap_harbor_regression' },
        { post: b, job: 'cap_harbor_regression' },
        { post: c, job: 'cap_harbor_regression' },
      ],
      true
    );
    const launched = Object.values(w.runNow).reduce((x, y) => x + y, 0);
    expect(launched * 25).toBeLessThanOrEqual(30);
  });

  it('S4: three instances, same job, priced (~$2.63 each): stays within daily cap', async () => {
    const w = world({ priced: true });
    const caps = { allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '25', dailyUsdCapRaw: '30' };
    const [a, b, c] = [instance(w, caps), instance(w, caps), instance(w, caps)];
    await prepConfirmAll(
      [
        { post: a, job: 'cap_harbor_regression' },
        { post: b, job: 'cap_harbor_regression' },
        { post: c, job: 'cap_harbor_regression' },
      ],
      false
    );
    const launched = Object.values(w.runNow).reduce((x, y) => x + y, 0);
    expect(launched).toBeGreaterThanOrEqual(1);
    expect(launched * 2.63).toBeLessThanOrEqual(30);
  });
});
