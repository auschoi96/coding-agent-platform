import type { Application, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RejudgeStatusResponse } from '@app/shared/action-types';
import {
  nextMeasureWatchPollDelayMs,
  nextShortRunPollDelayMs,
  SHORT_RUN_BACKOFF_STEP_MS,
  SHORT_RUN_INITIAL_POLL_MS,
  SHORT_RUN_RUNNING_POLL_MS,
} from '@app/shared/poll-backoff';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import type { AppActionsEnv, KitEnv } from '@app/server/kit';
import { WATCH_TOKEN_HEADER, WATCH_TOKEN_REJECTED_CODE } from '@app/server/watch-token';
import { registerActionRoutes } from '@app/server/actions/routes';

const SYNTHETIC_EVAL_APP_ID = '11111111-2222-3333-4444-555555555555';
const SYNTHETIC_WORKSPACE_ID = '1234567890123456';

const BASE_ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  kitFolder: '/Users/cap/kit',
  target: 'prod',
  probeAppId: 'probe-1',
  workspaceUrl: 'https://example.databricks.com',
  warehouse: '0000111122223333',
  workspaceId: SYNTHETIC_WORKSPACE_ID,
  evalAppId: SYNTHETIC_EVAL_APP_ID,
};

const BASE_ACTIONS_ENV: AppActionsEnv = {
  allowEvalLaunchRaw: 'true',
  maxLaunchUsdRaw: '50',
  dailyUsdCapRaw: '200',
};

type RouteHandler = (req: Request, res: Response) => void | Promise<void>;

interface RegisteredRoute {
  method: string;
  path: string;
  handler: RouteHandler;
}

function createFakeApp() {
  const routes: RegisteredRoute[] = [];
  const register = (method: string) => (path: string, handler: RouteHandler) => {
    routes.push({ method, path, handler });
  };
  const appPartial: Partial<Application> = {};
  const app = appPartial as Application;
  Object.defineProperty(appPartial, 'get', { value: register('GET') });
  Object.defineProperty(appPartial, 'post', { value: register('POST') });

  async function dispatch(
    method: string,
    path: string,
    opts: {
      params?: Record<string, string>;
      query?: Record<string, unknown>;
      headers?: Record<string, string>;
      body?: unknown;
    } = {}
  ): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
    const route = routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`Route not found: ${method} ${path}`);

    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      lowerHeaders[k.toLowerCase()] = v;
    }

    const reqPartial: Partial<Request> = {
      params: opts.params ?? {},
      query: (opts.query ?? {}) as Request['query'],
      body: opts.body,
      headers: lowerHeaders,
      header: ((name: string) => lowerHeaders[name.toLowerCase()]) as Request['header'],
      is: ((type: string) => ((lowerHeaders['content-type'] ?? '').includes(type) ? type : false)) as Request['is'],
    };
    const req = reqPartial as Request;

    let statusCode = 200;
    let body: unknown = null;
    const resHeaders: Record<string, string> = {};
    const resPartial: Partial<Response> = {};
    const res = resPartial as Response;
    resPartial.status = (code: number) => {
      statusCode = code;
      return res;
    };
    resPartial.setHeader = (name: string, value: string | number | readonly string[]) => {
      resHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
      return res;
    };
    resPartial.json = (payload: unknown) => {
      body = payload;
      return res;
    };

    await route.handler(req, res);
    return { status: statusCode, body, headers: resHeaders };
  }

  return { app, dispatch };
}

function makeRunningEvalRun(runId = 9001001, lifeCycle = 'RUNNING', resultState: string | null = null) {
  return {
    run_id: runId,
    job_id: 55001,
    run_name: 'cap-harbor-regression',
    run_page_url: `https://example.databricks.com/jobs/55001/runs/${runId}`,
    start_time: 1_765_000_005_000,
    end_time: lifeCycle === 'TERMINATED' ? 1_765_000_700_000 : null,
    state: { life_cycle_state: lifeCycle, result_state: resultState, state_message: '' },
    tasks: [
      {
        task_key: 'harbor',
        run_id: runId + 1,
        state: { life_cycle_state: lifeCycle, result_state: resultState },
      },
      {
        task_key: 'gate',
        run_id: runId + 2,
        start_time: 1000,
        attempt_number: 0,
        state: { life_cycle_state: lifeCycle, result_state: resultState },
      },
    ],
  };
}

function makeEvalJob() {
  return {
    job_id: 55001,
    settings: {
      name: 'cap-harbor-regression',
      run_as: { service_principal_name: SYNTHETIC_EVAL_APP_ID },
      tasks: [{ task_key: 'harbor' }, { task_key: 'gate' }],
    },
  };
}

describe('poll keep-alive: 10-minute simulated OBO SQL budget & security', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps Measure status polling at <= 2 OBO SQL calls over 10 simulated minutes, re-verifies after 10 min, and detects TERMINATED/SUCCESS', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T09:00:00Z'));

    let oboSqlCalls = 0;
    let jobsRunsGetCalls = 0;
    let currentLifeCycle = 'RUNNING';
    let currentResult: string | null = null;
    const seenWatchTokens: string[] = [];
    let lastCacheControl = '';
    const bodies: RejudgeStatusResponse[] = [];

    const oboRunSql: SqlRunner = (statement) => {
      oboSqlCalls += 1;
      if (statement.includes('current_user()')) return Promise.resolve([['alice@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
      return Promise.resolve([]);
    };

    const spApiCall: ApiCall = (_method, path) => {
      if (path === '/api/2.2/jobs/runs/get') {
        jobsRunsGetCalls += 1;
        return Promise.resolve(makeRunningEvalRun(9001001, currentLifeCycle, currentResult));
      }
      if (path === '/api/2.2/jobs/get') {
        return Promise.resolve(makeEvalJob());
      }
      return Promise.reject(new Error(`Unexpected SP API call: ${path}`));
    };

    const asUser: AsUser = async (_req, fn) => fn();
    const { app, dispatch } = createFakeApp();
    registerActionRoutes(app, asUser, BASE_ENV, {
      spApiCall,
      oboRunSql,
      actionsEnv: () => BASE_ACTIONS_ENV,
      now: () => Date.now(),
    });

    let activeToken: string | null = null;
    let runningPolls = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const pollOnce = async () => {
      if (stopped) return;
      const headers: Record<string, string> = {
        'x-forwarded-email': 'alice@example.com',
        'x-forwarded-access-token': 'tok-alice-001',
      };
      if (activeToken) headers[WATCH_TOKEN_HEADER] = activeToken;
      const res = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
        params: { runId: '9001001' },
        headers,
      });
      expect(res.status).toBe(200);
      lastCacheControl = res.headers['cache-control'] ?? '';
      const body = res.body as RejudgeStatusResponse;
      bodies.push(body);
      if (body.watch_token) {
        activeToken = body.watch_token;
        seenWatchTokens.push(body.watch_token);
      }
      if (!body.done && !stopped) {
        runningPolls = body.life_cycle_state === 'RUNNING' ? runningPolls + 1 : 0;
        timer = setTimeout(() => {
          void pollOnce();
        }, nextMeasureWatchPollDelayMs(runningPolls));
      }
    };

    timer = setTimeout(() => {
      void pollOnce();
    }, 1_000);

    // Simulate 10 full minutes of RUNNING polls (with 20s -> 30s -> 60s adaptive backoff).
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(jobsRunsGetCalls).toBeGreaterThanOrEqual(10);
    expect(oboSqlCalls).toBe(2);
    expect(oboSqlCalls).toBeLessThanOrEqual(2);
    expect(seenWatchTokens).toHaveLength(1);
    expect(lastCacheControl).toBe('no-store');
    expect(bodies[bodies.length - 1]?.life_cycle_state).toBe('RUNNING');

    // Advance past the 10-minute watch_token TTL -> server transparently re-verifies OBO SQL (+2 = 4) and mints a fresh token.
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(oboSqlCalls).toBe(4);
    expect(seenWatchTokens).toHaveLength(2);
    expect(seenWatchTokens[1]).not.toBe(seenWatchTokens[0]);

    // Subsequent poll within the renewed 10-minute window incurs 0 additional SQL calls and detects TERMINATED/SUCCESS.
    currentLifeCycle = 'TERMINATED';
    currentResult = 'SUCCESS';
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(oboSqlCalls).toBe(4);
    expect(bodies[bodies.length - 1]?.life_cycle_state).toBe('TERMINATED');
    expect(bodies[bodies.length - 1]?.result_state).toBe('SUCCESS');
    expect(bodies[bodies.length - 1]?.succeeded).toBe(true);

    stopped = true;
    if (timer !== null) clearTimeout(timer);
  });

  it('refuses cross-user, wrong-run, tampered, and missing-header watch tokens with 403 and never caches negative auth', async () => {
    let nowMs = 1_765_000_000_000;
    let oboSqlCalls = 0;
    let jobsRunsGetCalls = 0;
    let isApprover = false;

    const oboRunSql: SqlRunner = (statement) => {
      oboSqlCalls += 1;
      if (statement.includes('current_user()')) return Promise.resolve([['alice@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([[isApprover ? 'true' : 'false']]);
      return Promise.resolve([]);
    };

    const spApiCall: ApiCall = (_method, path, query) => {
      if (path === '/api/2.2/jobs/runs/get') {
        jobsRunsGetCalls += 1;
        return Promise.resolve(makeRunningEvalRun(Number(query?.run_id ?? 9001001), 'RUNNING', null));
      }
      if (path === '/api/2.2/jobs/get') return Promise.resolve(makeEvalJob());
      return Promise.reject(new Error(`Unexpected SP API call: ${path}`));
    };

    const asUser: AsUser = async (_req, fn) => fn();
    const { app, dispatch } = createFakeApp();
    registerActionRoutes(app, asUser, BASE_ENV, {
      spApiCall,
      oboRunSql,
      actionsEnv: () => BASE_ACTIONS_ENV,
      now: () => nowMs,
    });

    const aliceHeaders = {
      'x-forwarded-email': 'alice@example.com',
      'x-forwarded-access-token': 'tok-alice-1',
    };

    // 1. Negative auth is NEVER cached: denied call mints no token and subsequent retries always hit OBO SQL.
    const denied1 = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001001' },
      headers: aliceHeaders,
    });
    expect(denied1.status).toBe(403);
    expect((denied1.body as { watch_token?: string }).watch_token).toBeUndefined();
    expect(oboSqlCalls).toBe(2);
    expect(jobsRunsGetCalls).toBe(0);

    const denied2 = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001001' },
      headers: aliceHeaders,
    });
    expect(denied2.status).toBe(403);
    expect(oboSqlCalls).toBe(4);
    expect(jobsRunsGetCalls).toBe(0);

    // Grant approver membership -> immediate retry succeeds (proving no negative cache).
    isApprover = true;
    const allowed = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001001' },
      headers: aliceHeaders,
    });
    expect(allowed.status).toBe(200);
    const aliceToken = (allowed.body as RejudgeStatusResponse).watch_token;
    expect(typeof aliceToken).toBe('string');
    expect(oboSqlCalls).toBe(6);
    expect(jobsRunsGetCalls).toBe(1);

    // 2. Caller switch (alice -> bob) with alice's watch_token -> immediate 403, 0 SQL, 0 Jobs API.
    const bobReplay = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001001' },
      headers: {
        'x-forwarded-email': 'bob@example.com',
        'x-forwarded-access-token': 'tok-bob-1',
        [WATCH_TOKEN_HEADER]: aliceToken!,
      },
    });
    expect(bobReplay.status).toBe(403);
    expect((bobReplay.body as { code?: string }).code).toBe(WATCH_TOKEN_REJECTED_CODE);
    expect(oboSqlCalls).toBe(6);
    expect(jobsRunsGetCalls).toBe(1);

    // 3. Missing forwarded caller headers with watch_token -> immediate 403, 0 Jobs API.
    const noHeadersReplay = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001001' },
      headers: { [WATCH_TOKEN_HEADER]: aliceToken! },
    });
    expect(noHeadersReplay.status).toBe(403);
    expect(jobsRunsGetCalls).toBe(1);

    // 4. Wrong run_id -> immediate 403, 0 Jobs API.
    const wrongRun = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001002' },
      headers: { ...aliceHeaders, [WATCH_TOKEN_HEADER]: aliceToken! },
    });
    expect(wrongRun.status).toBe(403);
    expect(jobsRunsGetCalls).toBe(1);

    // 5. Tampered signature -> immediate 403, 0 Jobs API.
    const tampered = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001001' },
      headers: { ...aliceHeaders, [WATCH_TOKEN_HEADER]: `${aliceToken}x` },
    });
    expect(tampered.status).toBe(403);
    expect(jobsRunsGetCalls).toBe(1);

    // 6. Mid-watch revocation: after 10 min expiry, revoking approver causes 403 on recheck and 0 Jobs API calls.
    isApprover = false;
    nowMs += 10 * 60 * 1000;
    const revokedRecheck = await dispatch('GET', '/api/cc/actions/rejudge/:runId/status', {
      params: { runId: '9001001' },
      headers: { ...aliceHeaders, [WATCH_TOKEN_HEADER]: aliceToken! },
    });
    expect(revokedRecheck.status).toBe(403);
    expect((revokedRecheck.body as { code?: string }).code).toBeUndefined();
    expect(oboSqlCalls).toBe(8);
    expect(jobsRunsGetCalls).toBe(1);
  });

  it('steps short-run adaptive backoff cleanly (5s -> 15s -> 30s)', () => {
    expect(nextShortRunPollDelayMs('PENDING', 60_000)).toBe(SHORT_RUN_INITIAL_POLL_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 0)).toBe(SHORT_RUN_INITIAL_POLL_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 29_999)).toBe(SHORT_RUN_INITIAL_POLL_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 30_000)).toBe(SHORT_RUN_BACKOFF_STEP_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 44_999)).toBe(SHORT_RUN_BACKOFF_STEP_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 45_000)).toBe(SHORT_RUN_RUNNING_POLL_MS);
  });
});
