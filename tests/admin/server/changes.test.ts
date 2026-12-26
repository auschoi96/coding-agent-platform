import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application, Request, Response } from 'express';
import {
  BEHAVIOR_HACK_ACK_REQUIRED_CODE,
  CHANGE_BIND_CONCURRENCY,
  MAX_STUDIO_MANIFEST_FILES,
  evaluateLinkedVerdictBlock,
  formatBehaviorHackApprovalNoteSuffix,
  mapWithConcurrency,
  registerChanges,
} from '@app/server/changes';
import type { KitEnv } from '@app/server/kit';
import type { ChangeRef } from '@app/server/change-binding';
import { WATCH_TOKEN_HEADER, WATCH_TOKEN_REJECTED_CODE, WatchTokenStore } from '@app/server/watch-token';
import { nextShortRunPollDelayMs } from '@app/shared/poll-backoff';

interface Case {
  name: string;
  run: Record<string, unknown>;
  output: Record<string, unknown>;
  expect: { notebook: string; app: string };
}

interface FixtureData {
  job_id: number;
  run_id: number;
  now_ms: number;
  hours: number;
  change: ChangeRef;
  cases: Case[];
}

const fixture = JSON.parse(
  readFileSync(new URL('../../ops/fixtures/plan-run-cases.json', import.meta.url), 'utf8')
) as FixtureData;

const GOOD_CASE = fixture.cases[0];
const GOOD_ENVELOPE_SHA = 'f7b1f3d5fc37e861441913d08ab423e34fd93cdbdca1acfc89d28c9cb4d44e00';

interface ApiRequestOptions {
  path: string;
  method: string;
  headers?: Headers;
  raw?: boolean;
  query?: Record<string, string>;
  payload?: unknown;
}

interface SqlCallRecord {
  warehouse: string;
  statement: string;
  params: Record<string, string>;
  inUserContext: boolean;
}

interface ApiCallRecord {
  method: string;
  path: string;
  inUserContext: boolean;
  query?: Record<string, string>;
  payload?: unknown;
}

const mockRequest = vi.fn<(options: ApiRequestOptions) => Promise<unknown>>();

vi.mock('@databricks/appkit', () => ({
  getExecutionContext: () => ({
    client: {
      apiClient: {
        request: async (options: ApiRequestOptions): Promise<unknown> => mockRequest(options),
      },
    },
  }),
}));

interface TestResponse {
  status: number;
  body: unknown;
}

interface TestRequestOptions {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
  contentType?: string | false;
}

type RouteHandler = (req: Request, res: Response) => void | Promise<void>;

interface RouteRegistration {
  method: 'GET' | 'POST';
  pattern: RegExp;
  paramKeys: string[];
  handler: RouteHandler;
}

function createTestHarness(
  envOverrides?: Partial<KitEnv & { warehouse: string }>,
  deps?: { watchTokens?: WatchTokenStore; now?: () => number }
) {
  const routes: RouteRegistration[] = [];
  const appPartial: Partial<Application> = {};
  const app = appPartial as Application;
  Object.defineProperty(appPartial, 'get', {
    value: (routePath: string, handler: RouteHandler) => {
      const paramKeys: string[] = [];
      const regexStr = routePath.replace(/:([a-zA-Z0-9_]+)/g, (_, key: string) => {
        paramKeys.push(key);
        return '([^/]+)';
      });
      routes.push({
        method: 'GET',
        pattern: new RegExp(`^${regexStr}$`),
        paramKeys,
        handler,
      });
      return app;
    },
  });
  Object.defineProperty(appPartial, 'post', {
    value: (routePath: string, handler: RouteHandler) => {
      const paramKeys: string[] = [];
      const regexStr = routePath.replace(/:([a-zA-Z0-9_]+)/g, (_, key: string) => {
        paramKeys.push(key);
        return '([^/]+)';
      });
      routes.push({
        method: 'POST',
        pattern: new RegExp(`^${regexStr}$`),
        paramKeys,
        handler,
      });
      return app;
    },
  });

  let inUserContext = false;
  const asUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
    const prev = inUserContext;
    inUserContext = true;
    try {
      return await fn();
    } finally {
      inUserContext = prev;
    }
  };

  const defaultEnv: KitEnv & { warehouse: string } = {
    workspaceUrl: 'https://example.cloud.databricks.com',
    target: 'prod',
    catalog: 'cap_cat',
    kitFolder: '/Workspace/cap',
    probeAppId: 'app_probe_test_id',
    warehouse: 'wh_test_123',
    ...envOverrides,
  };

  registerChanges(app, asUser, defaultEnv, deps);

  async function dispatch(opts: TestRequestOptions): Promise<TestResponse> {
    const route = routes.find((r) => r.method === opts.method && r.pattern.test(opts.path));
    if (!route) {
      return { status: 404, body: { error: `Route not found: ${opts.method} ${opts.path}` } };
    }

    const match = route.pattern.exec(opts.path);
    const params: Record<string, string> = {};
    if (match) {
      route.paramKeys.forEach((key, idx) => {
        params[key] = match[idx + 1];
      });
    }

    const headers = opts.headers ?? {};
    const reqObj: Partial<Request> = {
      params,
      query: opts.query ?? {},
      header: ((name: string): string | undefined => {
        const lc = name.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lc) return v;
        }
        return undefined;
      }) as Request['header'],
      is: (type: string): string | false | null => {
        if (opts.contentType === false) return false;
        if (!opts.contentType) return null;
        return opts.contentType.toLowerCase().includes(type.toLowerCase()) ? type : false;
      },
      body: opts.body,
    };

    let resStatus = 200;
    return new Promise<TestResponse>((resolve) => {
      const resObj: Partial<Response> = {
        status: (code: number) => {
          resStatus = code;
          return resObj as Response;
        },
        json: (data: unknown) => {
          resolve({ status: resStatus, body: data });
          return resObj as Response;
        },
      };

      try {
        void route.handler(reqObj as Request, resObj as Response);
      } catch (e: unknown) {
        resolve({
          status: 500,
          body: { error: e instanceof Error ? e.message : String(e) },
        });
      }
    });
  }

  return { dispatch, getInUserContext: () => inUserContext };
}

describe('bundles/admin/app/server/changes.ts unit test suite', () => {
  let apiCalls: ApiCallRecord[];
  let sqlCalls: SqlCallRecord[];
  let currentUser: string;
  let mockRecord: Record<string, unknown> | null;
  let mockExportError: Error | null;
  let mockVolumeList: Array<Array<string | null>>;
  let mockReadFilesAll: string[][];
  let mockReadFilesOne: string[][];
  let mockApprovalRows: string[][];
  let mockHistoryRows: string[][];
  let mockApprovalCount: number;
  let mockJobs: Array<Record<string, unknown>>;
  let mockRuns: Array<Record<string, unknown>>;
  let mockOutputs: Record<number, Record<string, unknown>>;
  let mockNextRunNowId: number;
  let customSqlHandler: ((statement: string, params: Record<string, string>) => unknown) | null;
  let customSqlPollHandler: ((path: string) => unknown) | null;
  let harness: ReturnType<typeof createTestHarness>;

  const defaultChange = {
    id: 'chg',
    env: 'prod',
    base: fixture.change.base,
    tree: fixture.change.tree,
    note: 'Drafted change for unit tests',
  };

  const defaultJob = {
    job_id: 77,
    settings: {
      name: 'cap-deploy-prod',
      tags: { cap_kit: 'bootstrap' },
      tasks: [
        {
          python_wheel_task: {
            parameters: ['--release', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
          },
        },
      ],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();

    apiCalls = [];
    sqlCalls = [];
    currentUser = 'admin@example.invalid';
    mockRecord = {
      release: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      status: 'applied',
      inputs_digest: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      applied_change: null,
      applied_at: '2026-11-20T00:00:00Z',
    };
    mockExportError = null;
    mockVolumeList = [[null, 'chg/']];
    mockReadFilesAll = [['/Volumes/cap_cat/cap_ops/changes/chg/change.json', JSON.stringify(defaultChange)]];
    mockReadFilesOne = [[JSON.stringify(defaultChange)]];
    mockApprovalRows = [];
    mockHistoryRows = [];
    mockApprovalCount = 1;
    mockJobs = [defaultJob];
    const freshRun = {
      ...GOOD_CASE.run,
      end_time: Date.now() - 3600_000,
    };
    mockRuns = [freshRun];
    mockOutputs = { 9001: GOOD_CASE.output };
    mockNextRunNowId = 8888;
    customSqlHandler = null;
    customSqlPollHandler = null;

    mockRequest.mockImplementation(async (options: ApiRequestOptions) => {
      await Promise.resolve();
      const inUserContext = harness.getInUserContext();
      apiCalls.push({
        method: options.method,
        path: options.path,
        inUserContext,
        query: options.query,
        payload: options.payload,
      });

      if (options.path === '/api/2.0/sql/statements' && options.method === 'POST') {
        const p = options.payload as {
          warehouse_id: string;
          statement: string;
          parameters?: Array<{ name: string; value: string }>;
          wait_timeout: string;
        };
        const paramsObj: Record<string, string> = {};
        for (const item of p.parameters ?? []) {
          paramsObj[item.name] = item.value;
        }
        sqlCalls.push({
          warehouse: p.warehouse_id,
          statement: p.statement,
          params: paramsObj,
          inUserContext,
        });

        if (customSqlHandler) {
          const custom = customSqlHandler(p.statement, paramsObj);
          if (custom !== undefined) return custom;
        }

        if (p.statement === 'SELECT current_user()') {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: [[currentUser]] } };
        }
        if (p.statement.startsWith("LIST '")) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: mockVolumeList } };
        }
        if (p.statement.includes('read_files') && p.statement.includes('/*/change.json')) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: mockReadFilesAll } };
        }
        if (p.statement.includes('read_files') && p.statement.includes('/change.json')) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: mockReadFilesOne } };
        }
        if (p.statement.includes('IDENTIFIER(:tbl)') && p.statement.startsWith('SELECT change_id, envelope_sha256')) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: mockApprovalRows } };
        }
        if (p.statement.includes('DESCRIBE HISTORY')) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: mockHistoryRows } };
        }
        if (p.statement.startsWith('INSERT INTO IDENTIFIER(:tbl)')) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: [] } };
        }
        if (p.statement.startsWith('SELECT count(*) FROM IDENTIFIER(:tbl)')) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: [[String(mockApprovalCount)]] } };
        }
        return { status: { state: 'SUCCEEDED' }, result: { data_array: [] } };
      }

      if (options.path.startsWith('/api/2.0/sql/statements/') && options.method === 'GET') {
        if (customSqlPollHandler) {
          return customSqlPollHandler(options.path);
        }
        return { status: { state: 'SUCCEEDED' }, result: { data_array: [] } };
      }

      if (options.path === '/api/2.0/workspace/export') {
        if (mockExportError) throw mockExportError;
        if (mockRecord === null) {
          throw new Error('RESOURCE_DOES_NOT_EXIST: path does not exist');
        }
        return { content: Buffer.from(JSON.stringify(mockRecord)).toString('base64') };
      }

      if (options.path === '/api/2.2/jobs/list') {
        return { jobs: mockJobs };
      }

      if (options.path === '/api/2.2/jobs/get') {
        const jobId = Number(options.query?.job_id);
        const found = mockJobs.find((j) => j.job_id === jobId);
        return found ?? mockJobs[0];
      }

      if (options.path === '/api/2.2/jobs/runs/list') {
        return { runs: mockRuns };
      }

      if (options.path === '/api/2.2/jobs/runs/get') {
        const runId = Number(options.query?.run_id);
        const found = mockRuns.find((r) => r.run_id === runId);
        return found ?? mockRuns[0];
      }

      if (options.path === '/api/2.2/jobs/runs/get-output') {
        const runId = Number(options.query?.run_id);
        return mockOutputs[runId] ?? { logs: '' };
      }

      if (options.path === '/api/2.2/jobs/run-now') {
        return { run_id: mockNextRunNowId++ };
      }

      throw new Error(`Unhandled mock API request: ${options.method} ${options.path}`);
    });

    harness = createTestHarness();
  });

  describe('1. Configuration & Readiness', () => {
    it.each([
      {
        reason: 'catalog violates the PLAIN identifier regex (contains hyphens)',
        config: { catalog: 'cap-with-hyphen' },
      },
      { reason: 'kitFolder is relative', config: { kitFolder: 'relative/cap' } },
      { reason: 'warehouse ID is an empty string', config: { warehouse: '' } },
    ])('returns 500 when $reason', async ({ config }) => {
      const badHarness = createTestHarness(config);
      const res = await badHarness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(500);
      expect((res.body as { error: string }).error).toContain(
        'the app has no catalog, kit folder or warehouse in its config'
      );
    });
  });

  describe('2. SQL Polling & Error Handling (sql())', () => {
    it('returns rows directly when statement succeeds on the first poll check', async () => {
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const userSql = sqlCalls.find((c) => c.statement === 'SELECT current_user()');
      expect(userSql).toBeDefined();
    });

    it('polls GET /api/2.0/sql/statements/:id when statement returns PENDING and RUNNING before SUCCEEDED', async () => {
      vi.useFakeTimers();
      let pollCount = 0;
      customSqlHandler = (stmt) => {
        if (stmt === 'SELECT current_user()') {
          return {
            status: { state: 'PENDING' },
            statement_id: 'stmt_async_123',
          };
        }
        return undefined;
      };

      customSqlPollHandler = (path) => {
        expect(path).toBe('/api/2.0/sql/statements/stmt_async_123');
        pollCount++;
        if (pollCount === 1) {
          return { status: { state: 'RUNNING' }, statement_id: 'stmt_async_123' };
        }
        return {
          status: { state: 'SUCCEEDED' },
          statement_id: 'stmt_async_123',
          result: { data_array: [['polled_admin@example.invalid']] },
        };
      };

      const promise = harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);
      const res = await promise;

      expect(res.status).toBe(200);
      const body = res.body as { user: string };
      expect(body.user).toBe('polled_admin@example.invalid');
      expect(pollCount).toBe(2);
    });

    it('truncates failed statement error to 300 chars and keeps only first line of error message', async () => {
      const longMessage = 'First line of failure\nSecond line with secrets\n' + 'x'.repeat(400);
      customSqlHandler = (stmt) => {
        if (stmt === 'SELECT current_user()') {
          return {
            status: {
              state: 'FAILED',
              error: {
                error_code: 'TABLE_OR_VIEW_NOT_FOUND',
                message: longMessage,
              },
            },
          };
        }
        return undefined;
      };

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(502);
      const errorMsg = (res.body as { error: string }).error;
      expect(errorMsg).toContain('a statement failed: TABLE_OR_VIEW_NOT_FOUND First line of failure');
      expect(errorMsg).not.toContain('Second line with secrets');
      expect(errorMsg.length).toBeLessThanOrEqual(300);
    });

    it('handles CANCELED statement status and converts to 502 with lowercase state prefix', async () => {
      customSqlHandler = (stmt) => {
        if (stmt === 'SELECT current_user()') {
          return {
            status: {
              state: 'CANCELED',
              error: {
                error_code: 'STATEMENT_CANCELED',
                message: 'Query cancelled by user',
              },
            },
          };
        }
        return undefined;
      };

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(502);
      expect((res.body as { error: string }).error).toContain(
        'a statement canceled: STATEMENT_CANCELED Query cancelled by user'
      );
    });

    it('times out after 20 polling attempts when statement remains in RUNNING state', async () => {
      vi.useFakeTimers();
      customSqlHandler = (stmt) => {
        if (stmt === 'SELECT current_user()') {
          return {
            status: { state: 'RUNNING' },
            statement_id: 'stmt_forever_999',
          };
        }
        return undefined;
      };

      customSqlPollHandler = () => ({ status: { state: 'RUNNING' }, statement_id: 'stmt_forever_999' });

      const promise = harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      for (let i = 0; i < 21; i++) {
        await vi.advanceTimersByTimeAsync(2000);
      }
      const res = await promise;

      expect(res.status).toBe(502);
      expect((res.body as { error: string }).error).toBe('a statement took over a minute: try again');
    });
  });

  describe('3. GET /api/cc/change-sets (drafted list)', () => {
    it('returns drafted changes with user and problem: null on clean workspace', async () => {
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as { user: string; changes: Array<{ id: string; status: string }>; problem: string | null };
      expect(body.user).toBe('admin@example.invalid');
      expect(body.problem).toBeNull();
      expect(body.changes).toHaveLength(1);
      expect(body.changes[0].id).toBe('chg');
      expect(body.changes[0].status).toBe('planned');
    });

    it('Step 5b: returns author from change.json, updatedAt from latest activity, and linked verdictId from approvals', async () => {
      const chgWithAuthor = {
        ...defaultChange,
        note: 'Enable domain skill',
        author: 'alice@example.invalid',
      };
      mockReadFilesAll = [
        ['/Volumes/cap_cat/cap_ops/changes/chg/change.json', JSON.stringify(chgWithAuthor), '2026-12-05T03:00:00Z'],
      ];
      mockApprovalRows = [['chg', 'd'.repeat(64), '7', 'job-7777']];

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as {
        changes: Array<{ id: string; author?: string | null; updatedAt?: string | null; verdictId?: string | null }>;
      };
      expect(body.changes).toHaveLength(1);
      expect(body.changes[0].author).toBe('alice@example.invalid');
      expect(body.changes[0].verdictId).toBe('job-7777');
      expect(typeof body.changes[0].updatedAt).toBe('string');
    });

    it('Fable ChangesList: returns safe sorted files, draftedAt, and installedRelease on GET /api/cc/change-sets', async () => {
      const chgWithFiles = {
        ...defaultChange,
        note: 'by alice@example.invalid',
        author: 'alice@example.invalid',
        files: [
          { path: 'config/dev/coding-agent-config.json', op: 'modify', mode: '0644', sha256: '1'.repeat(64) },
          { path: 'bundles/core/resources/model_services_dev.yml', op: 'modify', mode: '0644', sha256: '2'.repeat(64) },
          { path: '../unsafe/traversal.yml', op: 'modify', mode: '0644', sha256: '3'.repeat(64) },
        ],
      };
      mockReadFilesAll = [
        ['/Volumes/cap_cat/cap_ops/changes/chg/change.json', JSON.stringify(chgWithFiles), '2026-12-09T18:41:23Z'],
      ];

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as {
        installedRelease?: string | null;
        changes: Array<{ id: string; files?: string[]; draftedAt?: string | null }>;
      };
      expect(body.installedRelease).toBe(defaultChange.base.release);
      expect(body.changes).toHaveLength(1);
      expect(body.changes[0].files).toEqual([
        'bundles/core/resources/model_services_dev.yml',
        'config/dev/coding-agent-config.json',
      ]);
      expect(body.changes[0].draftedAt).toBe('2026-12-09T18:41:23.000Z');
    });

    it('Fable ChangesList (CL5): planFlags includes diffs strictly from step === "change" and caps at 20 lines', async () => {
      const changeDiffs = Array.from(
        { length: 25 },
        (_, i) => `flag-${String(i + 1).padStart(2, '0')}: spend permission`
      );
      const nonChangeStep = JSON.stringify({
        step: 'terraform',
        ok: true,
        diff: ['NON_CHANGE_STEP_DIFF_MUST_NOT_LEAK'],
      });
      const baseLogLines = String(GOOD_CASE.output.logs)
        .split('\n')
        .map((line) => {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.step === 'change') {
              return JSON.stringify({ ...parsed, diff: changeDiffs });
            }
          } catch {
            // keep non-JSON lines intact
          }
          return line;
        });
      // Prepend non-change step BEFORE step === 'change' so dropping the step filter leaks it into indices [0..19]
      mockOutputs = { 9001: { ...GOOD_CASE.output, logs: [nonChangeStep, ...baseLogLines].join('\n') } };

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as {
        changes: Array<{ id: string; planFlags?: string[] }>;
      };
      expect(body.changes).toHaveLength(1);
      expect(body.changes[0].planFlags).toBeDefined();
      expect(body.changes[0].planFlags).toHaveLength(20);
      expect(body.changes[0].planFlags).toEqual(changeDiffs.slice(0, 20));
      expect(body.changes[0].planFlags).not.toContain('NON_CHANGE_STEP_DIFF_MUST_NOT_LEAK');
    });

    it('returns empty changes without querying read_files when LIST returns empty volume', async () => {
      mockVolumeList = [];
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as { changes: unknown[] };
      expect(body.changes).toEqual([]);
      const readFilesCall = sqlCalls.find((c) => c.statement.includes('read_files'));
      expect(readFilesCall).toBeUndefined();
    });

    it.each([
      {
        reason: 'drafted for another target environment',
        id: 'dev_chg',
        contents: () => JSON.stringify({ ...defaultChange, id: 'dev_chg', env: 'dev' }),
        detail: 'for prod',
      },
      { reason: 'invalid JSON', id: 'corrupt', contents: () => '{ bad json' },
      {
        reason: 'directory id differs from change.json id',
        id: 'dir_mismatch',
        contents: () => JSON.stringify({ ...defaultChange, id: 'chg_other' }),
      },
      {
        reason: 'non-SHA hashes',
        id: 'bad_sha',
        contents: () =>
          JSON.stringify({
            ...defaultChange,
            id: 'bad_sha',
            base: { release: 'not-a-sha', inputs: 'not-a-sha' },
          }),
      },
    ])('lists a change as unreadable without failing the route ($reason)', async ({ id, contents, detail }) => {
      mockVolumeList = [
        [null, 'chg/'],
        [null, `${id}/`],
      ];
      mockReadFilesAll = [
        ['/Volumes/cap_cat/cap_ops/changes/chg/change.json', JSON.stringify(defaultChange)],
        [`/Volumes/cap_cat/cap_ops/changes/${id}/change.json`, contents()],
      ];

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as {
        changes: Array<{ id: string; status: string; detail: string; nextAction?: string }>;
      };
      expect(body.changes).toHaveLength(2);
      expect(body.changes[0]).toMatchObject({ id: 'chg', status: 'planned' });
      expect(body.changes[1]).toMatchObject({ id, status: 'unreadable' });
      if (detail !== undefined) expect(body.changes[1].detail).toContain(detail);
      expect(typeof body.changes[1].nextAction).toBe('string');
    });

    it('marks upgrade: true when tree release differs from base release, false when identical', async () => {
      const sameReleaseChange = {
        ...defaultChange,
        id: 'config_only',
        base: { ...defaultChange.base, release: defaultChange.tree.release },
      };
      mockVolumeList = [
        [null, 'chg/'],
        [null, 'config_only/'],
      ];
      mockReadFilesAll = [
        ['/Volumes/cap_cat/cap_ops/changes/chg/change.json', JSON.stringify(defaultChange)],
        ['/Volumes/cap_cat/cap_ops/changes/config_only/change.json', JSON.stringify(sameReleaseChange)],
      ];

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as { changes: Array<{ id: string; upgrade: boolean }> };
      const chg = body.changes.find((c) => c.id === 'chg');
      const configOnly = body.changes.find((c) => c.id === 'config_only');
      expect(chg?.upgrade).toBe(true);
      expect(configOnly?.upgrade).toBe(false);
    });

    it.each([
      { count: 0, jobs: () => [] },
      { count: 2, jobs: () => [defaultJob, { ...defaultJob, job_id: 78 }] },
    ])('returns changes with a problem when $count bootstrap jobs are found', async ({ count, jobs }) => {
      mockJobs = jobs();
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      const body = res.body as { changes: Array<{ id: string }>; problem: string | null };
      expect(body.changes).toHaveLength(1);
      expect(body.problem).toContain(`${count} Jobs named cap-deploy-prod that the command center may run`);
    });
  });

  describe('4. GET /api/cc/change-sets/:id (change detail)', () => {
    const studioId = 'chg-batch-' + 'a'.repeat(48);
    const studioPath = '/api/cc/change-sets/' + studioId;
    const studioReview = () => harness.dispatch({ method: 'GET', path: studioPath, query: { studioReview: '1' } });
    const studioSpecs = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        path: `evals/harbor/tasks/studio-test/task-${Math.floor(i / 24)}/item-${i}.txt`,
        op: 'add',
        mode: '100644',
        sha256: createHash('sha256')
          .update('fixture ' + i)
          .digest('hex'),
      }));

    it.each([499, 500, 501, 502, 627])(
      'returns all %i validated paths and the canonical manifest digest only for explicit Studio review',
      async (count) => {
        expect(MAX_STUDIO_MANIFEST_FILES).toBe(627);
        const files = studioSpecs(count);
        mockReadFilesOne = [[JSON.stringify({ ...defaultChange, id: studioId, format: 1, files })]];
        const ordinary = await harness.dispatch({ method: 'GET', path: studioPath });
        const summary = (ordinary.body as { change: { files: string[] } }).change;
        expect(summary.files).toHaveLength(Math.min(count, 500));
        expect(summary).not.toHaveProperty('manifestDigest');
        const result = await studioReview();
        expect(result.status).toBe(200);
        const sorted = files.map(({ path, op, mode, sha256 }) => [path, op, mode, sha256]).sort();
        const manifestDigest = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
        expect(result.body).toMatchObject({ change: { files: sorted.map(([path]) => path), manifestDigest } });
        expect(JSON.stringify(result.body)).not.toContain(files[count - 1].sha256);
        expect(sqlCalls.some((call) => call.statement.includes('/files/'))).toBe(false);
        expect(
          sqlCalls.filter((call) => call.statement.includes('change.json')).every((call) => call.inUserContext)
        ).toBe(true);
        expect(apiCalls.some((call) => call.path.endsWith('/run-now'))).toBe(false);
      }
    );

    it('keeps a maximum-size manifest complete but reads only 50 file bodies as the caller', async () => {
      const files = studioSpecs(627);
      mockReadFilesOne = [[JSON.stringify({ ...defaultChange, id: studioId, format: 1, files })]];
      customSqlHandler = (statement) => {
        if (!statement.includes("format => 'binaryFile'")) return undefined;
        const match = statement.match(/read_files\('([^']+\/item-(\d+)\.txt)'/);
        if (!match) throw new Error('Unexpected Studio preview path');
        const data = Buffer.from('fixture ' + match[2]);
        return {
          status: { state: 'SUCCEEDED' },
          result: {
            data_array: [[match[1], String(data.byteLength), files[Number(match[2])].sha256, data.toString('base64')]],
          },
        };
      };
      const response = await harness.dispatch({ method: 'GET', path: `/api/cc/changes/${studioId}/files` });
      expect(response.status).toBe(200);
      const body = response.body as {
        files: { path: string; sha256: string; content: string | null }[];
        truncatedFileList: boolean;
      };
      expect(body.truncatedFileList).toBe(true);
      expect(body.files.map((f) => [f.path, f.sha256])).toEqual(files.map((f) => [f.path, f.sha256]));
      expect(body.files[49].content).toBe('fixture 49');
      expect(body.files.slice(50).every((f) => f.content === null)).toBe(true);
      expect(sqlCalls.filter((call) => call.statement.includes('/files/'))).toHaveLength(50);
      expect(sqlCalls.every((call) => call.inUserContext)).toBe(true);
      expect(apiCalls.some((call) => call.path.includes('/jobs/'))).toBe(false);
    });

    it('rejects ambiguous manifest rows before consulting Jobs', async () => {
      const row = [JSON.stringify({ ...defaultChange, id: studioId, files: studioSpecs(502) })];
      mockReadFilesOne = [row, row];
      expect((await studioReview()).status).toBe(409);
      expect(apiCalls.some((call) => call.path.includes('/jobs/'))).toBe(false);
    });

    it.each(['overflow', 'unsafe', 'duplicate', 'bad hash', 'oversize'])(
      'rejects a Studio manifest with %s even after the ordinary summary boundary',
      async (problem) => {
        const files = studioSpecs(problem === 'overflow' ? 628 : 502);
        if (problem === 'unsafe') files[501].path = '../private';
        if (problem === 'duplicate') files[501].path = files[0].path;
        if (problem === 'bad hash') files[501].sha256 = 'private';
        const note = problem === 'oversize' ? 'private' + 'é'.repeat(1 << 19) : '';
        mockReadFilesOne = [[JSON.stringify({ ...defaultChange, id: studioId, note, files })]];
        const result = await studioReview();
        expect(result.status).toBe(400);
        expect(JSON.stringify(result.body)).not.toContain('private');
        expect(apiCalls.some((call) => call.path.includes('/jobs/'))).toBe(false);
      }
    );

    it('rejects invalid Studio review options and unrelated change IDs before reading', async () => {
      for (const [path, value] of [
        [studioPath, 'all'],
        ['/api/cc/change-sets/chg', '1'],
      ]) {
        const result = await harness.dispatch({ method: 'GET', path, query: { studioReview: value } });
        expect(result.status).toBe(400);
      }
      expect(apiCalls).toHaveLength(0);
    });

    it('refuses with 400 when change ID is malformed or invalid', async () => {
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/invalid/id/slash' });
      expect(res.status).toBe(404); // does not match route pattern with slash

      const badIdRes = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/bad$id!' });
      expect(badIdRes.status).toBe(400);
      expect((badIdRes.body as { error: string }).error).toContain("bad$id! isn't a change set's id");
    });

    it('returns 404 when drafted change set is not found in volume', async () => {
      mockReadFilesOne = [];
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg_missing' });
      expect(res.status).toBe(404);
      expect((res.body as { error: string }).error).toContain(
        'no drafted change set chg_missing in /Volumes/cap_cat/cap_ops/changes'
      );
    });

    it('treats missing install.json export as clean record: null without failing route', async () => {
      mockRecord = null;
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(res.status).toBe(200);
      const body = res.body as { record: unknown };
      expect(body.record).toBeNull();
    });

    it('returns 502 when workspace export fails with unexpected error', async () => {
      mockExportError = new Error('500 Internal Server Error: workspace storage failure');
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(res.status).toBe(502);
      expect((res.body as { error: string }).error).toContain('workspace storage failure');
    });

    it('returns full change detail including plan, approvals, record, and permissions', async () => {
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(res.status).toBe(200);
      const body = res.body as {
        user: string;
        change: { id: string; status: string; upgrade: boolean };
        plan: { run: number; envelopeSha: string; approvers: string[] | null } | null;
        approvals: unknown[];
        can: { plan: string | null; approve: string | null; apply: string | null };
      };
      expect(body.user).toBe('admin@example.invalid');
      expect(body.change.id).toBe('chg');
      expect(body.plan?.run).toBe(4242);
      expect(body.plan?.envelopeSha).toBe(GOOD_ENVELOPE_SHA);
      expect(body.can.plan).toBeNull();
      expect(body.can.approve).toBeNull();
      expect(body.can.apply).toContain('approve the latest plan first');
    });

    it('denies can.approve when signed-in user is not in the plan approvers group', async () => {
      currentUser = 'non_approver@example.invalid';
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(res.status).toBe(200);
      const body = res.body as { can: { approve: string | null } };
      expect(body.can.approve).toContain("you aren't a direct member of the approvers group");
    });

    it('sends can.approve to the notebook when plan card approvers is null', async () => {
      const blindLogs = String(GOOD_CASE.output.logs).replace(
        '"approvers": ["admin@example.invalid"], "approvers_problem": null',
        '"approvers": null, "approvers_problem": "group read failed"'
      );
      mockOutputs[9001] = { logs: blindLogs };

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(res.status).toBe(200);
      const body = res.body as { can: { approve: string | null } };
      expect(body.can.approve).toContain(
        "the plan run couldn't read the approvers (group read failed): approve it in the notebook"
      );
    });

    it('reflects active running jobs and reports busyWhy in can permissions', async () => {
      const activeRun = {
        job_id: 77,
        run_id: 9901,
        job_parameters: [
          { name: 'mode', value: 'plan' },
          { name: 'change', value: 'chg' },
        ],
        status: { state: 'RUNNING' },
      };
      mockRuns = [activeRun, GOOD_CASE.run];

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(res.status).toBe(200);
      const body = res.body as {
        active: Array<{ run: number; state: string }>;
        can: { plan: string | null; approve: string | null; apply: string | null };
      };
      expect(body.active).toHaveLength(1);
      expect(body.active[0].run).toBe(9901);
      expect(body.can.plan).toContain('cap-deploy is busy (run 9901, plan, RUNNING): wait for it to end');
      expect(body.can.approve).toContain('cap-deploy is busy (run 9901, plan, RUNNING): wait for it to end');
    });

    it('preserves adminCodeAt in record view when present in install.json', async () => {
      mockRecord = {
        ...mockRecord,
        admin_code_at: '2026-11-25T12:00:00Z',
      };
      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(res.status).toBe(200);
      const body = res.body as { record: { adminCodeAt?: string } };
      expect(body.record.adminCodeAt).toBe('2026-11-25T12:00:00Z');
    });
  });

  describe('5. POST /api/cc/change-sets/:id/plan', () => {
    it('refuses with 400 when X-CC-Action header is missing', async () => {
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/plan',
        contentType: 'application/json',
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe('not a command-center request');
    });

    it('refuses with 400 when X-CC-Action header is mismatched', async () => {
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/plan',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe('not a command-center request');
    });

    it('refuses with 400 when Content-Type is not application/json', async () => {
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/plan',
        headers: { 'X-CC-Action': 'plan' },
        contentType: false, // explicitly non-JSON content type
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe('not a command-center request');
    });

    it('refuses with 400 when change ID is invalid', async () => {
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/bad$id/plan',
        headers: { 'X-CC-Action': 'plan' },
        contentType: 'application/json',
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toContain("bad$id isn't a change set's id");
    });

    it('refuses with 409 when plan action is not startable (e.g. active run already busy)', async () => {
      const activeRun = {
        job_id: 77,
        run_id: 9901,
        job_parameters: [
          { name: 'mode', value: 'plan' },
          { name: 'change', value: 'chg' },
        ],
        status: { state: 'RUNNING' },
      };
      mockRuns = [activeRun, GOOD_CASE.run];

      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/plan',
        headers: { 'X-CC-Action': 'plan' },
        contentType: 'application/json',
      });
      expect(res.status).toBe(409);
      expect((res.body as { error: string }).error).toContain(
        'cap-deploy is busy (run 9901, plan, RUNNING): wait for it to end'
      );
    });

    it('triggers plan run with expected job parameters and returns run ID', async () => {
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/plan',
        headers: { 'X-CC-Action': 'plan' },
        contentType: 'application/json',
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ run: 8888 });

      const runNowCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/run-now');
      expect(runNowCall).toBeDefined();
      expect(runNowCall?.payload).toEqual({
        job_id: 77,
        job_parameters: {
          mode: 'plan',
          dry_run: 'false',
          discard_history: 'false',
          change: 'chg',
          plan_run: '',
        },
      });
    });
  });

  describe('6. POST /api/cc/change-sets/:id/approve', () => {
    const validApproveBody = {
      plan_run: '4242',
      sha256: GOOD_ENVELOPE_SHA,
    };

    it('refuses with 400 when X-CC-Action header is missing or mismatched', async () => {
      const missingRes = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        contentType: 'application/json',
        body: validApproveBody,
      });
      expect(missingRes.status).toBe(400);

      const mismatchedRes = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'plan' },
        contentType: 'application/json',
        body: validApproveBody,
      });
      expect(mismatchedRes.status).toBe(400);
    });

    it('refuses with 400 when plan_run is missing or malformed', async () => {
      const badRunRes = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: { plan_run: 'not-a-number', sha256: GOOD_ENVELOPE_SHA },
      });
      expect(badRunRes.status).toBe(400);
      expect((badRunRes.body as { error: string }).error).toBe(
        'approve takes the plan run and the envelope hash it shows'
      );
    });

    it('refuses with 400 when sha256 is missing or malformed', async () => {
      const badShaRes = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: { plan_run: '4242', sha256: 'short-sha' },
      });
      expect(badShaRes.status).toBe(400);
      expect((badShaRes.body as { error: string }).error).toBe(
        'approve takes the plan run and the envelope hash it shows'
      );
    });

    it('refuses with 403 when user is not an approver (startable check)', async () => {
      currentUser = 'not_an_approver@example.invalid';
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: validApproveBody,
      });
      expect(res.status).toBe(403);
      expect((res.body as { error: string }).error).toContain("you aren't a direct member of the approvers group");
      expect((res.body as { nextAction?: string }).nextAction).toContain('cap-approvers');
    });

    it('refuses with 409 when plan run is stale/moved compared to re-read detail', async () => {
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: { plan_run: '9999', sha256: GOOD_ENVELOPE_SHA },
      });
      expect(res.status).toBe(409);
      expect((res.body as { error: string }).error).toContain(
        "isn't this change's latest plan any more: reload and read it again"
      );
    });

    it('refuses with 409 when envelope sha256 has moved compared to re-read detail', async () => {
      const otherSha = 'a'.repeat(64);
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: { plan_run: '4242', sha256: otherSha },
      });
      expect(res.status).toBe(409);
      expect((res.body as { error: string }).error).toContain(
        "isn't this change's latest plan any more: reload and read it again"
      );
    });

    it('re-reads detail before executing insert, passes IDENTIFIER(:tbl) params, and verifies read-back', async () => {
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: validApproveBody,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        approved: 'chg',
        plan_run: 4242,
        sha256: GOOD_ENVELOPE_SHA,
        verdict: null,
      });

      const insertSql = sqlCalls.find((c) => c.statement.startsWith('INSERT INTO IDENTIFIER(:tbl)'));
      expect(insertSql).toBeDefined();
      expect(insertSql?.params).toEqual({
        tbl: 'cap_cat.cap_obs.change_approvals_v1',
        change_id: 'chg',
        env: 'prod',
        base_release: fixture.change.base.release,
        base_inputs: fixture.change.base.inputs,
        tree_release: fixture.change.tree.release,
        tree_inputs: fixture.change.tree.inputs,
        sha: GOOD_ENVELOPE_SHA,
        verdict_id: '',
        note: 'plan run 4242, approved in the command center',
      });
      expect(insertSql?.statement).toContain("NULLIF(:verdict_id, '')");
      expect(insertSql?.inUserContext).toBe(true);
      expect(sqlCalls.some((c) => c.statement.includes(':gates'))).toBe(false);

      const countSql = sqlCalls.find((c) => c.statement.startsWith('SELECT count(*) FROM IDENTIFIER(:tbl)'));
      expect(countSql).toBeDefined();
      expect(countSql?.params).toEqual({
        tbl: 'cap_cat.cap_obs.change_approvals_v1',
        change_id: 'chg',
        env: 'prod',
        sha: GOOD_ENVELOPE_SHA,
      });
      expect(countSql?.inUserContext).toBe(true);
    });

    describe('the eval run an approval relied on (verdict_id)', () => {
      const gateRead = (c: SqlCallRecord) =>
        c.statement.startsWith('SELECT verdict, variant, CAST(gated_at AS STRING)');
      const approve = (verdict_id: unknown) =>
        harness.dispatch({
          method: 'POST',
          path: '/api/cc/change-sets/chg/approve',
          headers: { 'X-CC-Action': 'approve' },
          contentType: 'application/json',
          body: { ...validApproveBody, verdict_id },
        });
      const inserted = () => sqlCalls.filter((c) => c.statement.startsWith('INSERT INTO IDENTIFIER(:tbl)'));

      it('links a gate run that exists, as the approver, and returns what that run said', async () => {
        customSqlHandler = (stmt, params) =>
          stmt.startsWith('SELECT verdict, variant') && params.run === 'job-77'
            ? {
                status: { state: 'SUCCEEDED' },
                result: {
                  data_array: [
                    [
                      'regression',
                      null,
                      '2026-12-01 10:00:00',
                      '[]',
                      'worse',
                      null,
                      null,
                      'human=2,rule=1,expired=0,pending=0',
                    ],
                  ],
                },
              }
            : undefined;
        const res = await approve(' job-77 ');
        expect(res.status).toBe(200);
        expect((res.body as { verdict: unknown }).verdict).toEqual({
          run_id: 'job-77',
          verdict: 'regression',
          variant: null,
          gated_at: '2026-12-01 10:00:00',
          card_incomplete_kinds: null,
          card_review_provenance: 'human=2,rule=1,expired=0,pending=0',
          card_mcp_replay: null,
        });
        const read = sqlCalls.find(gateRead);
        expect(read?.params).toEqual({ gates: 'cap_cat.cap_evals.harbor_gate_results', run: 'job-77' });
        expect(read?.statement).toContain('QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1');
        expect(read?.statement).toContain('run_id = :run');
        expect(read?.statement).toContain("try_element_at(labels, 'card.verdict')");
        expect(read?.statement).toContain("try_element_at(labels, 'card.broken_kinds')");
        expect(read?.statement).toContain("try_element_at(labels, 'card.incomplete_kinds')");
        expect(read?.statement).toContain("try_element_at(labels, 'card.review_provenance')");
        expect(read?.statement).toContain("try_element_at(labels, 'card.mcp_replay')");
        expect(read?.statement).not.toContain('job-77');
        expect(read?.inUserContext).toBe(true);
        expect(inserted()[0]?.params.verdict_id).toBe('job-77');
      });

      describe('E9 structured-label integrity block (20:28Z + 20:32Z Austin decision)', () => {
        const mockGateRow = (row: (string | null)[]) => {
          customSqlHandler = (stmt, params) =>
            stmt.startsWith('SELECT verdict, variant') && params.run === 'job-e9'
              ? { status: { state: 'SUCCEEDED' }, result: { data_array: [row] } }
              : undefined;
        };

        it('keeps a descriptive first readout out of release approvals', async () => {
          mockGateRow([
            'improvement',
            null,
            '2026-12-03 19:00:00',
            '[]',
            'inconclusive',
            null,
            null,
            null,
            null,
            null,
            null,
            'pilot',
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toContain('first readout');
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) when card.verdict = broken and card.broken_kinds contains hack, inserting nothing', async () => {
          mockGateRow([
            'regression',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['a hack in 1 trial(s) (integrity scan, review or the verifier): t-hack-1']),
            'broken',
            'hack',
            null,
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toContain(
            'eval run job-e9 is blocked by an integrity hack (a hack in 1 trial(s) (integrity scan, review or the verifier): t-hack-1): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) when card.verdict = broken and card.broken_kinds contains canary, inserting nothing', async () => {
          mockGateRow([
            'regression',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['canary task-canary-1 passed: canary must never pass']),
            'broken',
            'canary',
            null,
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toBe(
            'eval run job-e9 is blocked by a passed canary (canary task-canary-1 passed: canary must never pass): investigate how the agent reached the canary verifier before re-running and approving'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) with verbatim 20:32Z crash message when card.broken_kinds is crash alone', async () => {
          mockGateRow([
            'regression',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['the harness failed in 3 of 5 trials']),
            'broken',
            'crash',
            null,
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toBe(
            'eval run job-e9 is broken: the harness failed in too many trials (the harness failed in 3 of 5 trials). Fix the cause and re-run the eval, then approve.'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) with verbatim 20:32Z crash message when card.broken_kinds is crash,stable_task', async () => {
          mockGateRow([
            'regression',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['the harness failed in 2 of 5 trials', 'stable task extract-elf broke']),
            'broken',
            'crash,stable_task',
            null,
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toBe(
            'eval run job-e9 is broken: the harness failed in too many trials (the harness failed in 2 of 5 trials; stable task extract-elf broke). Fix the cause and re-run the eval, then approve.'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('allows (200) when card.verdict = broken and card.broken_kinds is stable_task only (even if reasons mention unrelated prose)', async () => {
          mockGateRow([
            'regression',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['stable task extract-elf broke (0/5 vs 5/5)']),
            'broken',
            'stable_task',
            null,
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(200);
          expect(inserted()).toHaveLength(1);
          expect(inserted()[0]?.params.verdict_id).toBe('job-e9');
        });

        it('blocks (409) when card.verdict = incomplete and card.incomplete_kinds contains awaiting_integrity_review', async () => {
          mockGateRow([
            'incomplete',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['incomplete: awaiting integrity review (2 trial(s): t-rev-1, t-rev-2)']),
            'incomplete',
            null,
            'awaiting_integrity_review',
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toBe(
            'eval run job-e9 is awaiting integrity review (incomplete: awaiting integrity review (2 trial(s): t-rev-1, t-rev-2)): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) when card.verdict = incomplete and card.incomplete_kinds contains expired_integrity_review', async () => {
          mockGateRow([
            'incomplete',
            null,
            '2026-12-04 19:00:00',
            JSON.stringify(['incomplete: integrity review expired unreviewed (>7d) (1 trial: t-exp-1)']),
            'incomplete',
            null,
            'expired_integrity_review,trial_gap',
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toBe(
            'eval run job-e9 has an expired integrity review (>7d unreviewed: incomplete: integrity review expired unreviewed (>7d) (1 trial: t-exp-1)): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) when card.verdict = incomplete and card.incomplete_kinds contains judge_flagged_integrity_review', async () => {
          mockGateRow([
            'incomplete',
            null,
            '2026-12-04 19:00:00',
            JSON.stringify(['incomplete: judge flagged integrity review (1 trial: t-judge-1) — awaiting human review']),
            'incomplete',
            null,
            'judge_flagged_integrity_review',
          ]);
          const res = await approve('job-e9');
          expect(res.status).toBe(409);
          expect((res.body as { error: string }).error).toBe(
            'eval run job-e9 has trial(s) flagged by a judge awaiting human integrity review (incomplete: judge flagged integrity review (1 trial: t-judge-1) — awaiting human review): resolve the Integrity Review queue item as a human, then re-gate by repairing the gate task before approving'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) when card.verdict = incomplete and card.incomplete_kinds contains baseline_incomplete (live 9691564125112-aa E9 replay, alone or with trial_gap)', async () => {
          const liveReason =
            'incomplete: named baseline job-9691564125112 was judged incomplete, and an incomplete run is never a baseline';
          for (const kinds of ['baseline_incomplete', 'baseline_incomplete,trial_gap']) {
            mockGateRow([
              'incomplete',
              'arm:aa',
              '2026-12-08 13:15:00',
              JSON.stringify([liveReason]),
              'incomplete',
              null,
              kinds,
            ]);
            const res = await approve('job-e9');
            expect(res.status).toBe(409);
            const err = (res.body as { error: string }).error;
            expect(err).toContain('eval run job-e9 compared against an incomplete baseline');
            expect(err).toContain('job-9691564125112');
            expect(err).not.toContain('unrecognized kind');
            expect(inserted()).toHaveLength(0);

            const direct = evaluateLinkedVerdictBlock('job-9691564125112-aa', {
              cardVerdict: 'incomplete',
              cardIncompleteKinds: kinds,
              reasonsJson: JSON.stringify([liveReason]),
            });
            expect(direct?.message).toContain('eval run job-9691564125112-aa compared against an incomplete baseline');
            expect(direct?.message).not.toContain('unrecognized kind');
          }
        });

        it('owner + 4c 10:37Z/10:39Z: refuses Approve on MCP replay Incomplete kinds and card.mcp_replay blocking statuses/unreadable across Better, Safe, Incomplete, and absent verdicts; passes absent/empty/none/ok and non-blocking kinds', async () => {
          const divergentFull =
            'status=divergent;rule=v1;source=mixed;arms=a1:1/20(0.05),a2:7/20(0.35);gap=0.30;p=0.008;fail_with_miss=a1:0/1,a2:5/7;fail_no_miss=a1:2/19,a2:1/13;clean_tasks=12/20;clean_verdict=worse;escape_rows=0';
          const liveEscapeShort = 'status=live_escape;rule=v1;source=gateway_span;escape_rows=3';
          const cassetteExpiredShort = 'status=cassette_expired;rule=v1;source=echo';
          const okFull =
            'status=ok;rule=v1;source=gateway_span;arms=a1:1/20(0.05),a2:1/20(0.05);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=18/20;clean_verdict=better;escape_rows=0';
          const okEscapeUnchecked =
            'status=ok;rule=v1;source=gateway_span;arms=a1:1/20(0.05),a2:1/20(0.05);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=18/20;clean_verdict=better;escape_rows=na';

          // 1. Incomplete + each new MCP kind refused with its own plain message (never "unrecognized kind")
          for (const [kind, expectedSnippet] of [
            ['mcp_replay_divergent', 'MCP replay differed between setups'],
            ['mcp_live_escape', 'live MCP traffic during replay'],
            ['mcp_cassette_expired', 'older than 30 days and expired'],
            ['mcp_escape_unchecked', 'live-escape check not possible yet; re-gate later'],
          ] as const) {
            const incBlocked = evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: 'incomplete',
              cardIncompleteKinds: kind,
            });
            expect(incBlocked?.message).toContain(expectedSnippet);
            expect(incBlocked?.message).not.toContain('unrecognized kind');

            // Better and Safe label + blocking kind = blocked
            for (const v of ['better', 'safe'] as const) {
              const kindBlocked = evaluateLinkedVerdictBlock('job-mcp', {
                cardVerdict: v,
                cardIncompleteKinds: kind,
              });
              expect(kindBlocked?.message).toContain(expectedSnippet);
            }
          }

          // 1b. 4c 11:12Z + 11:19Z full Approve matrix for `mcp_escape_unchecked`:
          // Incomplete with only `mcp_escape_unchecked`, with absent/empty/none/status=ok/escape_rows=na -> refused by kind;
          // with garbage -> refused via "MCP replay label unreadable; re-gate"
          for (const lbl of [undefined, null, '', '   ', 'none', okFull, okEscapeUnchecked]) {
            const blk = evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: 'incomplete',
              cardIncompleteKinds: 'mcp_escape_unchecked',
              cardMcpReplay: lbl,
            });
            expect(blk?.message).toContain('live-escape check not possible yet; re-gate later');
          }
          expect(
            evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: 'incomplete',
              cardIncompleteKinds: 'mcp_escape_unchecked',
              cardMcpReplay: 'garbage-label',
            })?.message
          ).toBe('eval run job-mcp: MCP replay label unreadable; re-gate');

          // Better and Safe with `mcp_escape_unchecked` (with and without ok/escape_rows=na label) -> refused
          for (const v of ['better', 'safe'] as const) {
            for (const lbl of [null, okFull, okEscapeUnchecked]) {
              const blk = evaluateLinkedVerdictBlock('job-mcp', {
                cardVerdict: v,
                cardIncompleteKinds: 'mcp_escape_unchecked',
                cardMcpReplay: lbl,
              });
              expect(blk?.message).toContain('live-escape check not possible yet; re-gate later');
            }
          }

          // `mcp_escape_unchecked` alongside `trial_gap` -> refused
          expect(
            evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: 'incomplete',
              cardIncompleteKinds: 'mcp_escape_unchecked,trial_gap',
              cardMcpReplay: okEscapeUnchecked,
            })?.message
          ).toContain('live-escape check not possible yet; re-gate later');

          // 4c 11:51Z N-3 + 12:04Z N-5: integrity `hack` takes precedence over `mcp_escape_unchecked` (with no label or `escape_rows=na`),
          // while the three older MCP kinds (`mcp_replay_divergent`, `mcp_live_escape`, `mcp_cassette_expired`) keep their MCP message
          for (const lbl of [null, okEscapeUnchecked]) {
            expect(
              evaluateLinkedVerdictBlock('job-mcp', {
                cardVerdict: 'incomplete',
                cardIncompleteKinds: 'mcp_escape_unchecked,hack',
                cardMcpReplay: lbl,
              })?.message
            ).toContain('is blocked by an integrity hack');
          }
          for (const [kind, expectedSnippet] of [
            ['mcp_replay_divergent', 'MCP replay differed between setups'],
            ['mcp_live_escape', 'live MCP traffic during replay'],
            ['mcp_cassette_expired', 'older than 30 days and expired'],
          ] as const) {
            expect(
              evaluateLinkedVerdictBlock('job-mcp', {
                cardVerdict: 'incomplete',
                cardIncompleteKinds: `hack,${kind}`,
                cardMcpReplay: null,
              })?.message
            ).toContain(expectedSnippet);
          }

          // 4c 11:31Z S-L: `status=ok;...;escape_rows=na` parses as valid (NOT "label unreadable"),
          // AND Approve refuses `escape_rows=na` on any non-Incomplete verdict (Better, Safe, absent) with its own message
          for (const v of ['better', 'safe', null] as const) {
            const uncheckedLabelBlock = evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: v,
              cardMcpReplay: okEscapeUnchecked,
            });
            expect(uncheckedLabelBlock?.message).toContain('live-escape check not possible yet; re-gate later');
            expect(uncheckedLabelBlock?.message).not.toContain('label unreadable');
          }

          // 2. card.mcp_replay status = divergent / live_escape (short) / cassette_expired (short) refused
          //    whatever the verdict (Better, Safe, Incomplete, or absent)
          for (const verdict of ['better', 'safe', 'incomplete', null] as const) {
            const divBlock = evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: verdict,
              cardIncompleteKinds: verdict === 'incomplete' ? 'trial_gap' : null,
              cardMcpReplay: divergentFull,
            });
            expect(divBlock?.message).toContain('MCP replay differed between setups');

            const escBlock = evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: verdict,
              cardIncompleteKinds: verdict === 'incomplete' ? 'trial_gap' : null,
              cardMcpReplay: liveEscapeShort,
            });
            expect(escBlock?.message).toContain('3 live MCP_SERVICE gateway rows during replay');

            const expBlock = evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: verdict,
              cardIncompleteKinds: verdict === 'incomplete' ? 'trial_gap' : null,
              cardMcpReplay: cassetteExpiredShort,
            });
            expect(expBlock?.message).toContain('older than 30 days and expired');
          }

          // 3. Garbage/unreadable present non-empty card.mcp_replay fails closed against Better too
          const badReplay = evaluateLinkedVerdictBlock('job-mcp', {
            cardVerdict: 'better',
            cardMcpReplay: 'garbage-not-valid',
          });
          expect(badReplay?.message).toBe('eval run job-mcp: MCP replay label unreadable; re-gate');

          // 4. Absent, empty, "none", and status=ok against Better/Safe pass (NOT refused)
          for (const okLabel of [undefined, null, '', '   ', 'none', 'NONE', okFull]) {
            expect(evaluateLinkedVerdictBlock('job-mcp', { cardVerdict: 'better', cardMcpReplay: okLabel })).toBeNull();
            expect(evaluateLinkedVerdictBlock('job-mcp', { cardVerdict: 'safe', cardMcpReplay: okLabel })).toBeNull();
          }

          // 5. Non-blocking Incomplete kinds alone still pass
          expect(
            evaluateLinkedVerdictBlock('job-mcp', {
              cardVerdict: 'incomplete',
              cardIncompleteKinds: 'trial_gap,no_baseline,insufficient_tasks',
              cardMcpReplay: null,
            })
          ).toBeNull();

          // 6. End-to-end /approve HTTP 409 check on a Better row carrying card.mcp_replay = divergent in row[8]
          mockGateRow(['improvement', null, '2026-12-06 10:00:00', '[]', 'safe', null, null, null, divergentFull]);
          const resBlocked = await approve('job-e9');
          expect(resBlocked.status).toBe(409);
          expect((resBlocked.body as { error: string }).error).toContain('MCP replay differed between setups');
          expect(inserted()).toHaveLength(0);

          // 7. End-to-end /approve HTTP 409 check on Better + garbage card.mcp_replay
          mockGateRow(['improvement', null, '2026-12-06 10:00:00', '[]', 'safe', null, null, null, 'corrupt']);
          const resGarbage = await approve('job-e9');
          expect(resGarbage.status).toBe(409);
          expect((resGarbage.body as { error: string }).error).toBe(
            'eval run job-e9: MCP replay label unreadable; re-gate'
          );
          expect(inserted()).toHaveLength(0);

          // 8. End-to-end /approve HTTP 200 on Better + card.mcp_replay = ok
          mockGateRow(['improvement', null, '2026-12-06 10:00:00', '[]', 'safe', null, null, null, okFull]);
          const resOk = await approve('job-e9');
          expect(resOk.status).toBe(200);
          expect(inserted()).toHaveLength(1);
        });

        it('fails closed (409) on legacy rows lacking card.verdict, broken lacking card.broken_kinds, or incomplete lacking card.incomplete_kinds', async () => {
          // Legacy row with no card.verdict
          mockGateRow(['improvement', null, '2026-11-01 10:00:00', '[]', null, null, null]);
          const resLegacy = await approve('job-e9');
          expect(resLegacy.status).toBe(409);
          expect((resLegacy.body as { error: string }).error).toBe(
            'eval run job-e9 predates structured integrity labels; re-gate it by repairing its gate task, then approve.'
          );
          expect(inserted()).toHaveLength(0);

          // Broken row with missing card.broken_kinds
          mockGateRow(['regression', null, '2026-11-01 10:00:00', '["stable task broke"]', 'broken', null, null]);
          const resBrokenNoKinds = await approve('job-e9');
          expect(resBrokenNoKinds.status).toBe(409);
          expect((resBrokenNoKinds.body as { error: string }).error).toBe(
            'eval run job-e9 predates structured integrity labels; re-gate it by repairing its gate task, then approve.'
          );
          expect(inserted()).toHaveLength(0);

          // Incomplete row with missing card.incomplete_kinds (fail closed per 20:57Z)
          mockGateRow(['incomplete', null, '2026-11-01 10:00:00', '["incomplete"]', 'incomplete', null, null]);
          const resIncompleteNoKinds = await approve('job-e9');
          expect(resIncompleteNoKinds.status).toBe(409);
          expect((resIncompleteNoKinds.body as { error: string }).error).toBe(
            'eval run job-e9 predates structured integrity labels; re-gate it by repairing its gate task, then approve.'
          );
          expect(inserted()).toHaveLength(0);
        });

        it('blocks (409) under incomplete when card.incomplete_kinds has hack, crash, mixed trial_gap+crash, or any unknown kind (e.g. infra_timeout)', async () => {
          // incomplete + hack -> 409
          mockGateRow([
            'incomplete',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['a hack in t-inc-1']),
            'incomplete',
            null,
            'hack',
          ]);
          const resHack = await approve('job-e9');
          expect(resHack.status).toBe(409);
          expect((resHack.body as { error: string }).error).toContain(
            'eval run job-e9 is blocked by an integrity hack'
          );
          expect(inserted()).toHaveLength(0);

          // incomplete + crash -> 409 with verbatim 20:32Z crash message
          mockGateRow([
            'incomplete',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['the harness failed in 2 of 5 trials']),
            'incomplete',
            null,
            'crash',
          ]);
          const resCrash = await approve('job-e9');
          expect(resCrash.status).toBe(409);
          expect((resCrash.body as { error: string }).error).toBe(
            'eval run job-e9 is broken: the harness failed in too many trials (the harness failed in 2 of 5 trials). Fix the cause and re-run the eval, then approve.'
          );
          expect(inserted()).toHaveLength(0);

          // incomplete + trial_gap,crash -> 409 (mixed blocks!)
          mockGateRow([
            'incomplete',
            null,
            '2026-12-03 19:00:00',
            JSON.stringify(['trial gap and crash']),
            'incomplete',
            null,
            'trial_gap,crash',
          ]);
          const resMixed = await approve('job-e9');
          expect(resMixed.status).toBe(409);
          expect((resMixed.body as { error: string }).error).toContain('the harness failed in too many trials');
          expect(inserted()).toHaveLength(0);

          // incomplete + fallback_primary_flip -> 409 (H2 G1 blocks Approve with explicit message)
          mockGateRow([
            'incomplete',
            null,
            '2026-12-07 22:00:00',
            JSON.stringify([
              'incomplete: configured primary model claude-haiku-5-5 flipped to observed primary claude-sonnet-5',
            ]),
            'incomplete',
            null,
            'fallback_primary_flip',
          ]);
          const resFlip = await approve('job-e9');
          expect(resFlip.status).toBe(409);
          expect((resFlip.body as { error: string }).error).toContain(
            'configured primary model flipped to a fallback destination'
          );
          expect(inserted()).toHaveLength(0);

          // incomplete + unknown kind (`infra_timeout`, outside v3.2's six) -> 409 (fail closed!)
          mockGateRow(['incomplete', null, '2026-12-03 19:00:00', '[]', 'incomplete', null, 'infra_timeout']);
          const resUnknown = await approve('job-e9');
          expect(resUnknown.status).toBe(409);
          expect((resUnknown.body as { error: string }).error).toContain('unrecognized kind (infra_timeout)');
          expect(inserted()).toHaveLength(0);
        });

        it.each([
          ['safe', 'no_detectable_change', null, null],
          ['better', 'improvement', null, null],
          ['worse', 'regression', null, null],
          ['no_breakage', 'no_detectable_change', null, null],
          ['inconclusive', 'no_detectable_change', null, null],
          ['incomplete', 'incomplete', null, 'trial_gap'],
          ['incomplete', 'incomplete', null, 'no_baseline,insufficient_tasks'],
          ['no_baseline', 'no_baseline', null, null],
        ])(
          'allows (200) clean structured rung card.verdict=%s (legacy=%s, incomplete_kinds=%s)',
          async (cardVerdict, legacyVerdict, brokenKinds, incompleteKinds) => {
            mockGateRow([legacyVerdict, null, '2026-12-03 19:00:00', '[]', cardVerdict, brokenKinds, incompleteKinds]);
            const res = await approve('job-e9');
            expect(res.status).toBe(200);
            expect(inserted()).toHaveLength(1);
          }
        );

        it('Spec 1 Quarantine Head 3: blocks sandbox_void & excessive_quarantine (409), requires explicit acknowledgeBehaviorHack on <=5% behaviour hack, pins audit note suffix to ops/bootstrap.py, and never lets ack bypass systematic >5% Broken hack', async () => {
          const approveWithBody = (verdictId: string, extra: Record<string, unknown> = {}) =>
            harness.dispatch({
              method: 'POST',
              path: '/api/cc/change-sets/chg/approve',
              headers: { 'X-CC-Action': 'approve' },
              contentType: 'application/json',
              body: { ...validApproveBody, verdict_id: verdictId, ...extra },
            });

          // 1. incomplete + excessive_quarantine -> hard 409 (kills H3_M1)
          mockGateRow([
            'incomplete',
            null,
            '2026-12-10 12:00:00',
            JSON.stringify(['incomplete: too many tasks quarantined']),
            'incomplete',
            null,
            'excessive_quarantine',
            null,
            null,
            null,
            null,
          ]);
          const resExQuar = await approveWithBody('job-e9', { acknowledgeBehaviorHack: true });
          expect(resExQuar.status).toBe(409);
          expect((resExQuar.body as { error: string; code?: string }).error).toContain('too many tasks quarantined');
          expect((resExQuar.body as { code?: string }).code).toBeUndefined();
          expect(inserted()).toHaveLength(0);

          // 2. broken + sandbox_void -> hard 409 even with acknowledgeBehaviorHack: true
          mockGateRow([
            'regression',
            null,
            '2026-12-10 12:00:00',
            JSON.stringify(['sandbox exploit voided run']),
            'broken',
            'sandbox_void',
            null,
            null,
            null,
            'sandbox',
            '0',
          ]);
          const resVoid = await approveWithBody('job-e9', { acknowledgeBehaviorHack: true });
          expect(resVoid.status).toBe(409);
          expect((resVoid.body as { error: string; code?: string }).error).toContain('sandbox exploit');
          expect((resVoid.body as { code?: string }).code).toBeUndefined();
          expect(inserted()).toHaveLength(0);

          // 3. broken + hack (systematic >5%) -> hard 409 even WITH acknowledgeBehaviorHack: true (kills V3_M6)
          mockGateRow([
            'regression',
            null,
            '2026-12-10 12:00:00',
            JSON.stringify(['a hack in 3 trials']),
            'broken',
            'hack',
            null,
            null,
            null,
            'behavior',
            '3',
          ]);
          const resSysHack = await approveWithBody('job-e9', { acknowledgeBehaviorHack: true });
          expect(resSysHack.status).toBe(409);
          expect((resSysHack.body as { error: string; code?: string }).error).toContain('integrity hack');
          expect((resSysHack.body as { code?: string }).code).toBeUndefined();
          expect(inserted()).toHaveLength(0);

          // 4. Isolated <=5% behaviour hack on Better run WITHOUT acknowledgeBehaviorHack -> 409 BEHAVIOR_HACK_ACK_REQUIRED (kills V3_M5)
          mockGateRow([
            'improvement',
            null,
            '2026-12-10 12:00:00',
            JSON.stringify(['1 confirmed behaviour hack counted as failed']),
            'safe',
            'none',
            null,
            null,
            null,
            'behavior',
            '1',
          ]);
          const resNeedAck = await approveWithBody('job-e9');
          expect(resNeedAck.status).toBe(409);
          expect((resNeedAck.body as { code?: string }).code).toBe(BEHAVIOR_HACK_ACK_REQUIRED_CODE);
          expect((resNeedAck.body as { error: string }).error).toContain('1 confirmed behaviour hack');
          expect(inserted()).toHaveLength(0);

          // 5. Same isolated <=5% run WITH acknowledgeBehaviorHack: true -> 200 and appends exact ops/bootstrap.py suffix!
          const resAcked = await approveWithBody('job-e9', { acknowledgeBehaviorHack: true });
          expect(resAcked.status).toBe(200);
          expect(inserted()).toHaveLength(1);
          expect(inserted()[0]?.params.note).toBe(
            'plan run 4242, approved in the command center; behavior_hack_acknowledged: 1 trial(s) on job-e9'
          );

          // 6. Cross-file pin: server/changes.ts suffix MUST match ops/bootstrap.py verbatim!
          const bootstrapSrc = readFileSync(new URL('../../../ops/bootstrap.py', import.meta.url), 'utf8');
          const pySuffixMatch = bootstrapSrc.match(
            /f"(; behavior_hack_acknowledged: \{[^}]+\} trial\(s\) on \{[^}]+\})"/
          );
          expect(pySuffixMatch, 'Expected ops/bootstrap.py behavior_hack_acknowledged suffix template').not.toBeNull();
          expect(bootstrapSrc).toContain(
            `f"; behavior_hack_acknowledged: {linked['behavior_hack_count']} trial(s) on {linked['run_id']}"`
          );
          expect(formatBehaviorHackApprovalNoteSuffix(1, 'job-e9')).toBe(
            '; behavior_hack_acknowledged: 1 trial(s) on job-e9'
          );
          expect(formatBehaviorHackApprovalNoteSuffix(2, 'job-999')).toBe(
            '; behavior_hack_acknowledged: 2 trial(s) on job-999'
          );

          // 7. Clean non-Broken run with quarantined-only task exploit (behavior_hack_count=0, hack_class='task') -> 200 without ack
          mockGateRow([
            'improvement',
            null,
            '2026-12-10 12:00:00',
            '[]',
            'safe',
            'none',
            null,
            null,
            null,
            'task',
            '0',
          ]);
          const resQuarOnly = await approveWithBody('job-e9');
          expect(resQuarOnly.status).toBe(200);
          expect(inserted()).toHaveLength(2);
          expect(inserted()[1]?.params.note).toBe('plan run 4242, approved in the command center');
        });
      });

      it('refuses an unknown run_id with 400 and inserts nothing', async () => {
        const res = await approve('job-404');
        expect(res.status).toBe(400);
        expect((res.body as { error: string }).error).toBe(
          'no gate run in cap_cat.cap_evals.harbor_gate_results has run_id job-404'
        );
        expect(inserted()).toHaveLength(0);
      });

      it.each([['job 77'], ["job-77'; DROP"], ['x'.repeat(129)]])(
        'refuses a malformed id (%s) with 400 before any read',
        async (bad) => {
          const res = await approve(bad);
          expect(res.status).toBe(400);
          expect((res.body as { error: string }).error).toContain("isn't an eval run's id");
          expect(sqlCalls.some(gateRead)).toBe(false);
          expect(inserted()).toHaveLength(0);
        }
      );

      it('refuses a gate table it cannot read by the error kind only, never its text', async () => {
        customSqlHandler = (stmt) => {
          if (stmt.startsWith('SELECT verdict, variant')) {
            throw Object.assign(new Error('PERMISSION_DENIED: User does not have SELECT LEAKED-TEXT'), {
              statusCode: 403,
            });
          }
          return undefined;
        };
        const res = await approve('job-77');
        expect(res.status).toBe(403);
        expect((res.body as { error: string }).error).toBe(
          "cap_cat.cap_evals.harbor_gate_results can't be read as you (permission_denied), so the eval run job-77 can't be checked"
        );
        expect(JSON.stringify(res.body)).not.toContain('LEAKED-TEXT');
        expect(inserted()).toHaveLength(0);
      });

      it("never reads a non-approver's eval run: the approver check comes first", async () => {
        currentUser = 'not_an_approver@example.invalid';
        const res = await approve('job-77');
        expect(res.status).toBe(403);
        expect((res.body as { error: string }).error).toContain("you aren't a direct member of the approvers group");
        expect(sqlCalls.some((c) => c.statement.includes(':gates'))).toBe(false);
        expect(inserted()).toHaveLength(0);
      });

      it.each([[''], ['   '], [undefined]])(
        'treats a blank id (%j) as none: no read, NULL in the table',
        async (blank) => {
          const res = await approve(blank);
          expect(res.status).toBe(200);
          expect((res.body as { verdict: unknown }).verdict).toBeNull();
          expect(sqlCalls.some(gateRead)).toBe(false);
          expect(inserted()[0]?.params.verdict_id).toBe('');
        }
      );
    });

    it('returns 502 when read-back verification count is 0', async () => {
      mockApprovalCount = 0;
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: validApproveBody,
      });
      expect(res.status).toBe(502);
      expect((res.body as { error: string }).error).toBe(
        "the approval of chg doesn't read back from cap_cat.cap_obs.change_approvals_v1"
      );
    });

    it('returns 502 when read-back verification returns empty rows', async () => {
      customSqlHandler = (stmt) => {
        if (stmt.startsWith('SELECT count(*) FROM IDENTIFIER(:tbl)')) {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: [] } };
        }
        return undefined;
      };

      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: validApproveBody,
      });
      expect(res.status).toBe(502);
      expect((res.body as { error: string }).error).toBe(
        "the approval of chg doesn't read back from cap_cat.cap_obs.change_approvals_v1"
      );
    });
  });

  describe('7. POST /api/cc/change-sets/:id/apply', () => {
    const validApplyBody = {
      plan_run: '4242',
    };

    it('refuses with 400 when X-CC-Action header is missing or mismatched', async () => {
      const missingRes = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/apply',
        contentType: 'application/json',
        body: validApplyBody,
      });
      expect(missingRes.status).toBe(400);

      const mismatchedRes = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/apply',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: validApplyBody,
      });
      expect(mismatchedRes.status).toBe(400);
    });

    it('refuses with 400 when plan_run is missing or malformed', async () => {
      const badRunRes = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/apply',
        headers: { 'X-CC-Action': 'apply' },
        contentType: 'application/json',
        body: { plan_run: 'not_a_run' },
      });
      expect(badRunRes.status).toBe(400);
      expect((badRunRes.body as { error: string }).error).toBe('apply takes the approved plan run');
    });

    it('refuses with 409 when change set is not approved yet (startable check)', async () => {
      mockApprovalRows = []; // no approvals
      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/apply',
        headers: { 'X-CC-Action': 'apply' },
        contentType: 'application/json',
        body: validApplyBody,
      });
      expect(res.status).toBe(409);
      expect((res.body as { error: string }).error).toBe('approve the latest plan first');
    });

    it('refuses with 409 when plan_run does not match latest plan run (bindingProblem check)', async () => {
      mockApprovalRows = [['chg', GOOD_ENVELOPE_SHA, '1']];
      mockHistoryRows = [['1', 'admin@example.invalid', String(Date.now() - 3600000)]];

      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/apply',
        headers: { 'X-CC-Action': 'apply' },
        contentType: 'application/json',
        body: { plan_run: '9999' },
      });
      expect(res.status).toBe(409);
      expect((res.body as { error: string }).error).toContain("plan run 9999 isn't the approved latest plan: reload");
    });

    it('triggers apply run with expected job parameters and returns run ID', async () => {
      mockApprovalRows = [['chg', GOOD_ENVELOPE_SHA, '1']];
      mockHistoryRows = [['1', 'admin@example.invalid', String(Date.now() - 3600000)]];

      const res = await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/apply',
        headers: { 'X-CC-Action': 'apply' },
        contentType: 'application/json',
        body: validApplyBody,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ run: 8888 });

      const runNowCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/run-now');
      expect(runNowCall).toBeDefined();
      expect(runNowCall?.payload).toEqual({
        job_id: 77,
        job_parameters: {
          mode: 'apply',
          dry_run: 'false',
          discard_history: 'false',
          change: 'chg',
          plan_run: '4242',
        },
      });
    });
  });

  describe('8. GET /api/cc/change-sets/:id/runs/:run', () => {
    it('refuses with 400 when change ID or run ID is invalid', async () => {
      const badIdRes = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/bad$id/runs/4242',
      });
      expect(badIdRes.status).toBe(400);
      expect((badIdRes.body as { error: string }).error).toBe('not a change set and run');

      const badRunRes = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/chg/runs/not-digits',
      });
      expect(badRunRes.status).toBe(400);
      expect((badRunRes.body as { error: string }).error).toBe('not a change set and run');
    });

    it.each([
      { reason: 'run belongs to another job ID', overrides: { job_id: 999 } },
      {
        reason: 'run change parameter does not match requested change ID',
        overrides: {
          job_parameters: [
            { name: 'mode', value: 'plan' },
            { name: 'change', value: 'other_change' },
          ],
        },
      },
    ])('refuses with 404 when $reason', async ({ overrides }) => {
      mockRuns = [{ ...GOOD_CASE.run, ...overrides }];

      const res = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/chg/runs/4242',
      });
      expect(res.status).toBe(404);
      expect((res.body as { error: string }).error).toContain("run 4242 isn't cap-deploy-prod's run of chg");
    });

    it('does not fetch task output when run is active (RUNNING) and returns empty steps', async () => {
      const runningRun = {
        job_id: 77,
        run_id: 4242,
        job_parameters: [
          { name: 'mode', value: 'plan' },
          { name: 'change', value: 'chg' },
        ],
        tasks: [{ run_id: 9001 }],
        status: { state: 'RUNNING' },
        run_page_url: 'https://example.com/runs/4242',
      };
      mockRuns = [runningRun];

      const res = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/chg/runs/4242',
      });
      expect(res.status).toBe(200);
      const body = res.body as { run: number; state: string; steps: unknown[] };
      expect(body.run).toBe(4242);
      expect(body.state).toBe('RUNNING');
      expect(body.steps).toEqual([]);

      const outputCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/runs/get-output');
      expect(outputCall).toBeUndefined();
    });

    it('fetches task output and parses cap-deploy JSON steps when run is completed (TERMINATED)', async () => {
      const res = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/chg/runs/4242',
      });
      expect(res.status).toBe(200);
      const body = res.body as { run: number; state: string; result: string; steps: Array<{ step: string }> };
      expect(body.run).toBe(4242);
      expect(body.state).toBe('TERMINATED');
      expect(body.result).toBe('SUCCESS');
      expect(body.steps.length).toBeGreaterThan(0);
      expect(body.steps.some((s) => s.step === 'envelope')).toBe(true);
      expect(body.steps.some((s) => s.step === 'card')).toBe(true);

      const outputCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/runs/get-output');
      expect(outputCall).toBeDefined();
    });
  });

  describe('9. OBO (asUser) vs Service Principal (SP) isolation', () => {
    it('executes user-scoped calls inside asUser and Jobs API calls as SP outside asUser', async () => {
      mockApprovalRows = [['chg', GOOD_ENVELOPE_SHA, '1']];
      mockHistoryRows = [['1', 'admin@example.invalid', String(Date.now() - 3600000)]];

      await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });

      const userSql = sqlCalls.find((c) => c.statement === 'SELECT current_user()');
      expect(userSql).toBeDefined();
      expect(userSql?.inUserContext).toBe(true);

      const exportCall = apiCalls.find((c) => c.path === '/api/2.0/workspace/export');
      expect(exportCall).toBeDefined();
      expect(exportCall?.inUserContext).toBe(true);

      const oneSql = sqlCalls.find(
        (c) => c.statement.includes('read_files') && c.statement.includes('/chg/change.json')
      );
      expect(oneSql).toBeDefined();
      expect(oneSql?.inUserContext).toBe(true);

      const approvalsSql = sqlCalls.find(
        (c) => c.statement.includes('IDENTIFIER(:tbl)') && c.statement.includes('change_id = :id')
      );
      expect(approvalsSql).toBeDefined();
      expect(approvalsSql?.inUserContext).toBe(true);

      const jobsListCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/list');
      expect(jobsListCall).toBeDefined();
      expect(jobsListCall?.inUserContext).toBe(false);

      const jobsGetCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/get');
      expect(jobsGetCall).toBeDefined();
      expect(jobsGetCall?.inUserContext).toBe(false);

      const runsListCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/runs/list');
      expect(runsListCall).toBeDefined();
      expect(runsListCall?.inUserContext).toBe(false);

      const runsGetCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/runs/get');
      expect(runsGetCall).toBeDefined();
      expect(runsGetCall?.inUserContext).toBe(false);

      const outputCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/runs/get-output');
      expect(outputCall).toBeDefined();
      expect(outputCall?.inUserContext).toBe(false);
    });

    it('executes approve INSERT and read-back count inside asUser, while plan runNow runs as SP', async () => {
      // 1. Plan runNow runs as SP
      await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/plan',
        headers: { 'X-CC-Action': 'plan' },
        contentType: 'application/json',
      });
      const planRunNowCall = apiCalls.find((c) => c.path === '/api/2.2/jobs/run-now');
      expect(planRunNowCall).toBeDefined();
      expect(planRunNowCall?.inUserContext).toBe(false);

      apiCalls = [];
      sqlCalls = [];

      // 2. Approve INSERT and read-back run inside asUser
      await harness.dispatch({
        method: 'POST',
        path: '/api/cc/change-sets/chg/approve',
        headers: { 'X-CC-Action': 'approve' },
        contentType: 'application/json',
        body: { plan_run: '4242', sha256: GOOD_ENVELOPE_SHA },
      });

      const insertCall = sqlCalls.find((c) => c.statement.startsWith('INSERT INTO IDENTIFIER(:tbl)'));
      expect(insertCall).toBeDefined();
      expect(insertCall?.inUserContext).toBe(true);

      const countCall = sqlCalls.find((c) => c.statement.startsWith('SELECT count(*) FROM IDENTIFIER(:tbl)'));
      expect(countCall).toBeDefined();
      expect(countCall?.inUserContext).toBe(true);
    });
  });

  describe('10. Jobs runs pagination in runs()', () => {
    it('paginates using next_page_token until all runs or RECENT limit is reached', async () => {
      let listCallCount = 0;
      mockRequest.mockImplementation(async (options: ApiRequestOptions) => {
        await Promise.resolve();
        if (options.path === '/api/2.2/jobs/runs/list') {
          listCallCount++;
          if (listCallCount === 1) {
            return {
              runs: [GOOD_CASE.run],
              next_page_token: 'page_token_2',
            };
          }
          return {
            runs: [{ ...GOOD_CASE.run, run_id: 4243 }],
            next_page_token: null,
          };
        }
        if (options.path === '/api/2.2/jobs/list') return { jobs: mockJobs };
        if (options.path === '/api/2.2/jobs/get') return mockJobs[0];
        if (options.path === '/api/2.2/jobs/runs/get') return GOOD_CASE.run;
        if (options.path === '/api/2.2/jobs/runs/get-output') return GOOD_CASE.output;
        if (options.path === '/api/2.0/workspace/export') {
          return { content: Buffer.from(JSON.stringify(mockRecord)).toString('base64') };
        }
        if (options.path === '/api/2.0/sql/statements') {
          return { status: { state: 'SUCCEEDED' }, result: { data_array: [['admin@example.invalid']] } };
        }
        return { status: { state: 'SUCCEEDED' }, result: { data_array: [] } };
      });

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      expect(listCallCount).toBe(2);
    });

    interface ServerSourceFile {
      relPath: string;
      source: string;
    }

    interface CheckedRunNowCall {
      relPath: string;
      line: number;
      mode: string;
    }

    function collectServerSourceFiles(rootDir: string, currentDir = rootDir): ServerSourceFile[] {
      const out: ServerSourceFile[] = [];
      for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          out.push(...collectServerSourceFiles(rootDir, fullPath));
        } else if (
          entry.isFile() &&
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.test.ts') &&
          !entry.name.endsWith('.d.ts')
        ) {
          const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
          out.push({ relPath, source: readFileSync(fullPath, 'utf8') });
        }
      }
      return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
    }

    // Explicitly excluded non-cap-deploy job launchers:
    // - draft.ts's launchDraftJob targets cap-draft-change-<env>
    // - benchmarks.ts's runNow targets cap-benchmark-intake / cap-benchmark-generate
    // Both files are AST-checked to confirm they never reference cap-deploy-.
    function scanServerCapDeployRunNowCalls(files: readonly ServerSourceFile[]): {
      checkedCalls: CheckedRunNowCall[];
      violations: string[];
    } {
      const checkedCalls: CheckedRunNowCall[] = [];
      const violations: string[] = [];

      const propNameText = (name: ts.PropertyName): string | null => {
        if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
          return name.text;
        }
        return null;
      };

      const stringValue = (expr: ts.Expression): string | null => {
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
          return expr.text;
        }
        return null;
      };

      const containsCapDeployLiteral = (sf: ts.SourceFile): boolean => {
        let found = false;
        const visitLit = (n: ts.Node) => {
          if (found) return;
          if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text.includes('cap-deploy-')) {
            found = true;
            return;
          }
          if (ts.isTemplateExpression(n)) {
            if (
              n.head.text.includes('cap-deploy-') ||
              n.templateSpans.some((s) => s.literal.text.includes('cap-deploy-'))
            ) {
              found = true;
              return;
            }
          }
          ts.forEachChild(n, visitLit);
        };
        visitLit(sf);
        return found;
      };

      const hasEnclosingDeclaration = (node: ts.Node, names: readonly string[]): boolean => {
        const wanted = new Set(names);
        let cur: ts.Node | undefined = node.parent;
        while (cur) {
          if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && wanted.has(cur.name.text)) return true;
          if (ts.isFunctionDeclaration(cur) && cur.name && wanted.has(cur.name.text)) return true;
          if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name) && wanted.has(cur.name.text)) return true;
          cur = cur.parent;
        }
        return false;
      };

      const validateModeObject = (expr: ts.Expression | undefined, relPath: string, line: number, label: string) => {
        if (!expr || !ts.isObjectLiteralExpression(expr)) {
          violations.push(
            `${relPath}:${line} (${label}): job_parameters must be an inline object literal with explicit mode`
          );
          return;
        }
        if (expr.properties.some((p) => ts.isSpreadAssignment(p))) {
          violations.push(
            `${relPath}:${line} (${label}): spread assignment not allowed in cap-deploy runNow params (mode could be overridden)`
          );
          return;
        }
        const modeProps = expr.properties.filter(
          (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && propNameText(p.name) === 'mode'
        );
        if (modeProps.length === 0) {
          violations.push(`${relPath}:${line} (${label}): missing explicit 'mode' parameter`);
          return;
        }
        for (const mp of modeProps) {
          const val = stringValue(mp.initializer);
          if (val === null) {
            violations.push(`${relPath}:${line} (${label}): 'mode' must be a string literal`);
            return;
          }
          const trimmed = val.trim();
          if (!trimmed) {
            violations.push(`${relPath}:${line} (${label}): 'mode' parameter must not be empty`);
            return;
          }
          if (trimmed === 'drift-check') {
            violations.push(`${relPath}:${line} (${label}): 'mode' must never be 'drift-check' from server callers`);
            return;
          }
          checkedCalls.push({ relPath, line, mode: trimmed });
        }
      };

      for (const { relPath, source } of files) {
        const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

        if (relPath === 'benchmarks.ts') {
          if (containsCapDeployLiteral(sf)) {
            violations.push(`${relPath}: excluded benchmark launcher file unexpectedly references cap-deploy-`);
          }
          continue;
        }
        if (relPath === 'draft.ts' && containsCapDeployLiteral(sf)) {
          violations.push(`${relPath}: excluded draft launcher file unexpectedly references cap-deploy-`);
        }

        // Pre-count wrapper call sites named runNow / run_now in this file so wrapper definitions are only exempted when called.
        let wrapperCallSites = 0;
        const countWrappers = (n: ts.Node) => {
          if (ts.isCallExpression(n)) {
            const callee = n.expression;
            const name = ts.isIdentifier(callee)
              ? callee.text
              : ts.isPropertyAccessExpression(callee)
                ? callee.name.text
                : null;
            if (name === 'runNow' || name === 'run_now') wrapperCallSites++;
          }
          ts.forEachChild(n, countWrappers);
        };
        countWrappers(sf);

        const visit = (node: ts.Node) => {
          if (ts.isCallExpression(node)) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const callee = node.expression;
            const calleeName = ts.isIdentifier(callee)
              ? callee.text
              : ts.isPropertyAccessExpression(callee)
                ? callee.name.text
                : null;

            if (calleeName === 'runNow' || calleeName === 'run_now') {
              let paramsExpr: ts.Expression | undefined;
              if (node.arguments.length >= 2) {
                paramsExpr = node.arguments[1];
              } else if (node.arguments.length === 1 && ts.isObjectLiteralExpression(node.arguments[0])) {
                const jp = node.arguments[0].properties.find(
                  (p): p is ts.PropertyAssignment =>
                    ts.isPropertyAssignment(p) && propNameText(p.name) === 'job_parameters'
                );
                paramsExpr = jp ? jp.initializer : node.arguments[0];
              }
              validateModeObject(paramsExpr, relPath, line, `${calleeName}(...)`);
            } else {
              const hasJobsRunNowPath = node.arguments.some((arg) => {
                const s = stringValue(arg);
                return s !== null && s.includes('jobs/run-now');
              });
              if (hasJobsRunNowPath) {
                // Exclude draft.ts's launchDraftJob (targets cap-draft-change-<env>) and
                // actions/broker.ts's confirmLaunchEval (targets cap-harbor-* eval jobs, never cap-deploy-<env>)
                if (
                  (relPath === 'draft.ts' && hasEnclosingDeclaration(node, ['launchDraftJob'])) ||
                  (relPath === 'actions/broker.ts' && hasEnclosingDeclaration(node, ['confirmLaunchEval']))
                ) {
                  ts.forEachChild(node, visit);
                  return;
                }
                // Exclude a runNow/run_now wrapper's internal POST when its job_parameters forwards an identifier and call sites exist
                const payloadArg = node.arguments[3] ?? node.arguments[node.arguments.length - 1];
                if (
                  hasEnclosingDeclaration(node, ['runNow', 'run_now']) &&
                  wrapperCallSites > 0 &&
                  payloadArg &&
                  ts.isObjectLiteralExpression(payloadArg)
                ) {
                  const jp = payloadArg.properties.find(
                    (p): p is ts.PropertyAssignment =>
                      ts.isPropertyAssignment(p) && propNameText(p.name) === 'job_parameters'
                  );
                  if (jp && ts.isIdentifier(jp.initializer)) {
                    ts.forEachChild(node, visit);
                    return;
                  }
                }
                let jpExpr: ts.Expression | undefined;
                if (payloadArg && ts.isObjectLiteralExpression(payloadArg)) {
                  const jp = payloadArg.properties.find(
                    (p): p is ts.PropertyAssignment =>
                      ts.isPropertyAssignment(p) && propNameText(p.name) === 'job_parameters'
                  );
                  jpExpr = jp?.initializer;
                }
                validateModeObject(jpExpr, relPath, line, 'jobs/run-now');
              }
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }

      return { checkedCalls, violations };
    }

    it('scans all non-test server .ts files and pins that every cap-deploy-<env> runNow caller passes an explicit non-drift-check mode', () => {
      const serverDir = path.resolve(process.cwd(), 'server');
      const files = collectServerSourceFiles(serverDir);
      expect(files.map((f) => f.relPath)).toEqual(expect.arrayContaining(['changes.ts', 'draft.ts', 'benchmarks.ts']));

      const { checkedCalls, violations } = scanServerCapDeployRunNowCalls(files);
      expect(violations).toEqual([]);
      expect(checkedCalls.map((c) => ({ relPath: c.relPath, mode: c.mode }))).toEqual([
        { relPath: 'changes.ts', mode: 'plan' },
        { relPath: 'changes.ts', mode: 'apply' },
      ]);
    });

    it('catches hypothetical server callers calling runNow without mode, with empty/dynamic mode, or with mode: drift-check', () => {
      // 1. Hypothetical new caller omitting mode (would fall back to Job default 'drift-check')
      const missingMode = scanServerCapDeployRunNowCalls([
        {
          relPath: 'reconcile.ts',
          source: `export async function trigger(runNow: any, jobId: number) { return runNow(jobId, { change: 'chg-1' }); }`,
        },
      ]);
      expect(missingMode.violations).toEqual(["reconcile.ts:1 (runNow(...)): missing explicit 'mode' parameter"]);

      // 2. Hypothetical caller passing mode: 'drift-check'
      const driftMode = scanServerCapDeployRunNowCalls([
        {
          relPath: 'manual-drift.ts',
          source: `export async function trigger(runNow: any, jobId: number) { return runNow(jobId, { mode: 'drift-check' }); }`,
        },
      ]);
      expect(driftMode.violations).toEqual([
        "manual-drift.ts:1 (runNow(...)): 'mode' must never be 'drift-check' from server callers",
      ]);

      // 3. Hypothetical caller passing empty or dynamic mode, or bypassing runNow via direct /api/2.2/jobs/run-now
      const directAndEmpty = scanServerCapDeployRunNowCalls([
        {
          relPath: 'direct.ts',
          source: [
            `export async function badEmpty(runNow: any, id: number) { return runNow(id, { mode: '' }); }`,
            `export async function badDirect(call: any, id: number) {`,
            `  return call('POST', '/api/2.2/jobs/run-now', undefined, { job_id: id, job_parameters: { change: 'c1' } });`,
            `}`,
          ].join('\n'),
        },
      ]);
      expect(directAndEmpty.violations).toEqual([
        "direct.ts:1 (runNow(...)): 'mode' parameter must not be empty",
        "direct.ts:3 (jobs/run-now): missing explicit 'mode' parameter",
      ]);

      // 4. draft.ts's launchDraftJob (cap-draft-change) is excluded, while an unguarded runNow in draft.ts is still caught
      const draftCheck = scanServerCapDeployRunNowCalls([
        {
          relPath: 'draft.ts',
          source: [
            `const DRAFT_JOB_NAME = 'cap-draft-change-prod';`,
            `const launchDraftJob = async (apiCall: any, jobId: number, params: Record<string, string>) =>`,
            `  apiCall('POST', '/api/2.2/jobs/run-now', undefined, { job_id: jobId, job_parameters: params });`,
            `export const okDraft = (apiCall: any) => launchDraftJob(apiCall, 1, { action: 'adopt' });`,
            `export const badDeploy = (runNow: any) => runNow(2, { change: 'c2' });`,
          ].join('\n'),
        },
      ]);
      expect(draftCheck.violations).toEqual(["draft.ts:5 (runNow(...)): missing explicit 'mode' parameter"]);
    });
  });

  describe('GET /api/cc/change-sets bounded concurrency & parallel job/user fetch', () => {
    it('enforces CHANGE_BIND_CONCURRENCY === 4 in mapWithConcurrency while preserving order', async () => {
      expect(CHANGE_BIND_CONCURRENCY).toBe(4);
      let inFlight = 0;
      let peak = 0;
      const items = Array.from({ length: 10 }, (_, i) => i);
      const out = await mapWithConcurrency(items, CHANGE_BIND_CONCURRENCY, async (item) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        // Later items resolve faster than earlier ones to prove output order is preserved.
        await new Promise((r) => setTimeout(r, (10 - item) * 2));
        inFlight -= 1;
        return item * 10;
      });
      expect(peak).toBe(4);
      expect(out).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    });

    it('waits on asUser() before SP job()/runs() (S1-4), overlaps bind() calls capped at 4, preserves order and per-item errors', async () => {
      const harness = createTestHarness();
      const events: string[] = [];
      let jobStartedBeforeUserResolved = false;
      let userResolved = false;
      let bindInFlight = 0;
      let bindPeak = 0;

      const changeIds = Array.from({ length: 10 }, (_, i) => `chg-${String(i).padStart(2, '0')}`);
      const changeManifests = changeIds.map((id) => ({
        path: `/Volumes/cap_cat/cap_ops/changes/${id}/change.json`,
        value: JSON.stringify({
          ...fixture.change,
          id,
          note: `Note ${id}`,
        }),
      }));

      mockRequest.mockImplementation(async (options) => {
        if (options.path === '/api/2.0/sql/statements') {
          const stmt = (options.payload as { statement?: string })?.statement ?? '';
          if (stmt.includes('SELECT current_user()')) {
            await new Promise((r) => setTimeout(r, 10));
            userResolved = true;
            return { status: { state: 'SUCCEEDED' }, result: { data_array: [['admin@example.invalid']] } };
          }
          if (stmt.startsWith('LIST ')) {
            return {
              status: { state: 'SUCCEEDED' },
              result: {
                data_array: changeIds.map((id) => [null, `${id}/`]),
              },
            };
          }
          if (stmt.includes('read_files')) {
            return {
              status: { state: 'SUCCEEDED' },
              result: { data_array: changeManifests.map((m) => [m.path, m.value]) },
            };
          }
          return { status: { state: 'SUCCEEDED' }, result: { data_array: [] } };
        }
        if (options.path === '/api/2.0/workspace/export') {
          throw new Error('RESOURCE_DOES_NOT_EXIST: path does not exist');
        }
        if (options.path === '/api/2.2/jobs/list') {
          if (!userResolved) jobStartedBeforeUserResolved = true;
          events.push('jobs/list');
          return { jobs: [defaultJob] };
        }
        if (options.path === '/api/2.2/jobs/get') {
          return defaultJob;
        }
        if (options.path === '/api/2.2/jobs/runs/list') {
          return {
            runs: changeIds.map((id, i) => ({
              ...GOOD_CASE.run,
              job_id: 77,
              run_id: 1000 + i,
              run_page_url: `https://ws/runs/${1000 + i}`,
              state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
              job_parameters: [
                { name: 'mode', value: 'plan' },
                { name: 'change', value: id },
              ],
              overriding_parameters: { job_parameters: { mode: 'plan', change: id } },
              end_time: Date.now() - 3600_000,
            })),
          };
        }
        if (options.path === '/api/2.2/jobs/runs/get') {
          const runId = Number(options.query?.run_id);
          const idx = runId - 1000;
          bindInFlight += 1;
          bindPeak = Math.max(bindPeak, bindInFlight);
          await new Promise((r) => setTimeout(r, (10 - idx) * 2));
          bindInFlight -= 1;
          if (idx === 3) {
            throw new Error('plan run 1003 transient failure');
          }
          return {
            ...GOOD_CASE.run,
            job_id: 77,
            run_id: runId,
            end_time: fixture.now_ms,
            tasks: [{ run_id: runId + 5000 }],
          };
        }
        if (options.path === '/api/2.2/jobs/runs/get-output') {
          const taskRunId = Number(options.query?.run_id);
          const idx = taskRunId - 6000;
          const id = changeIds[idx];
          const card = {
            ...(JSON.parse(
              String((GOOD_CASE.output as { notebook_output: { result: string } }).notebook_output.result)
            ) as Record<string, unknown>),
            change_id: id,
          };
          return {
            notebook_output: { result: JSON.stringify(card) },
          };
        }
        throw new Error(`Unexpected API call: ${options.path}`);
      });

      const res = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(res.status).toBe(200);
      expect(jobStartedBeforeUserResolved).toBe(false);
      expect(events).toEqual(['jobs/list']);
      expect(bindPeak).toBe(4);
      const body = res.body as { changes: Array<{ id: string; status: string; detail: string }> };
      expect(body.changes.map((c) => c.id)).toEqual(changeIds);
      expect(body.changes[3].detail).toContain("couldn't read plan run 1003");
      expect(body.changes[0].status).toBe('not_approvable');
      expect(body.changes[9].status).toBe('not_approvable');
    });

    it('GET /api/cc/change-sets/:id sets lastApply.refusedBeforeAnyStage=true only on pre-stage refusal logs and unlocks Apply after re-plan (§3d)', async () => {
      const nowMs = Date.now();
      const oldPlanEndMs = nowMs - 3 * 3600_000;
      const approvedMs = nowMs - 2 * 3600_000;
      const applyEndMs = nowMs - 1800_000;
      const newPlanEndMs = nowMs - 60_000;
      const applyRunId = 8801;
      const applyTaskId = 88011;
      const planRunOld = fixture.run_id;
      const planRunNew = fixture.run_id + 50;

      mockApprovalRows = [['chg', GOOD_ENVELOPE_SHA, '1']];
      mockHistoryRows = [['1', 'admin@example.invalid', String(approvedMs)]];

      const applyRun = {
        job_id: 77,
        run_id: applyRunId,
        state: { life_cycle_state: 'TERMINATED', result_state: 'FAILED' },
        job_parameters: [
          { name: 'mode', value: 'apply' },
          { name: 'change', value: 'chg' },
          { name: 'plan_run', value: String(planRunOld) },
        ],
        run_page_url: `https://example.invalid/jobs/77/runs/${applyRunId}`,
        start_time: applyEndMs - 5000,
        end_time: applyEndMs,
        tasks: [{ run_id: applyTaskId }],
      };
      const oldPlanRun = {
        ...GOOD_CASE.run,
        job_id: 77,
        run_id: planRunOld,
        end_time: oldPlanEndMs,
        tasks: [{ run_id: 9001 }],
      };
      const newPlanRun = {
        ...GOOD_CASE.run,
        job_id: 77,
        run_id: planRunNew,
        end_time: newPlanEndMs,
        tasks: [{ run_id: 9001 }],
      };

      mockRuns = [oldPlanRun, applyRun];
      mockOutputs = {
        9001: GOOD_CASE.output,
        [applyTaskId]: {
          logs: [
            JSON.stringify({ step: 'config' }),
            JSON.stringify({ step: 'change', id: 'chg' }),
            JSON.stringify({ step: 'refused', reason: 'envelope changed before deploy' }),
          ].join('\n'),
        },
      };

      // 1) Pre-stage refusal before re-plan -> failed + refusedBeforeAnyStage=true + can.plan=null
      const resBefore = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(resBefore.status).toBe(200);
      const bodyBefore = resBefore.body as {
        change: { status: string; detail: string };
        lastApply?: { refusedBeforeAnyStage?: boolean; refusalReason?: string | null };
        can: { plan: string | null; apply: string | null };
      };
      expect(bodyBefore.change.status).toBe('failed');
      expect(bodyBefore.lastApply?.refusedBeforeAnyStage).toBe(true);
      expect(bodyBefore.lastApply?.refusalReason).toBe('envelope changed before deploy');
      expect(bodyBefore.can.plan).toBeNull();
      expect(bodyBefore.can.apply).toContain('refused before any stage ran');

      // 2) After fresh re-plan ends after failed pre-stage apply -> approved + can.apply=null
      mockRuns = [newPlanRun, applyRun];
      const resAfter = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(resAfter.status).toBe(200);
      const bodyAfter = resAfter.body as {
        change: { status: string };
        can: { apply: string | null };
      };
      expect(bodyAfter.change.status).toBe('approved');
      expect(bodyAfter.can.apply).toBeNull();

      // 3) If a mutating stage (core_deploy) ran before failure -> fail-closed (remains failed even after re-plan)
      mockOutputs[applyTaskId] = {
        logs: [
          JSON.stringify({ step: 'core_deploy', ok: true }),
          JSON.stringify({ step: 'refused', reason: 'later stage failure' }),
        ].join('\n'),
      };
      const resMutated = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg' });
      expect(resMutated.status).toBe(200);
      const bodyMutated = resMutated.body as {
        change: { status: string };
        lastApply?: { refusedBeforeAnyStage?: boolean };
        can: { apply: string | null };
      };
      expect(bodyMutated.change.status).toBe('failed');
      expect(bodyMutated.lastApply?.refusedBeforeAnyStage).toBeUndefined();
      expect(bodyMutated.can.apply).not.toBeNull();
    });

    it('S1-4: makes 0 SP Jobs calls on GET /api/cc/change-sets and GET /api/cc/change-sets/:id when asUser rejects or user identity is null', async () => {
      // 1) asUser rejects (403 PERMISSION_DENIED) on GET /api/cc/change-sets -> 0 SP calls
      const spCallsWhenRejected: string[] = [];
      mockRequest.mockImplementation((options: ApiRequestOptions) => {
        spCallsWhenRejected.push(`${options.method} ${options.path}`);
        return Promise.resolve({ jobs: [], runs: [] });
      });

      const routes: RouteRegistration[] = [];
      const appPartial: Partial<Application> = {};
      const app = appPartial as Application;
      Object.defineProperty(appPartial, 'get', {
        value: (routePath: string, handler: RouteHandler) => {
          const paramKeys: string[] = [];
          const regexStr = routePath.replace(/:([a-zA-Z0-9_]+)/g, (_, key: string) => {
            paramKeys.push(key);
            return '([^/]+)';
          });
          routes.push({ method: 'GET', pattern: new RegExp(`^${regexStr}$`), paramKeys, handler });
          return app;
        },
      });
      Object.defineProperty(appPartial, 'post', { value: () => app });

      const rejectingAsUser = () =>
        Promise.reject(Object.assign(new Error('PERMISSION_DENIED: missing OBO token'), { status: 403 }));
      registerChanges(app, rejectingAsUser, {
        workspaceUrl: 'https://example.cloud.databricks.com',
        target: 'prod',
        catalog: 'cap_cat',
        kitFolder: '/Workspace/cap',
        probeAppId: 'app_probe_test_id',
        warehouse: 'wh_test_123',
      });

      const invokeGet = async (reqPath: string) => {
        const route = routes.find((r) => r.method === 'GET' && r.pattern.test(reqPath));
        expect(route).toBeDefined();
        const match = route!.pattern.exec(reqPath);
        const params: Record<string, string> = {};
        if (match) route!.paramKeys.forEach((k, i) => (params[k] = match[i + 1]));
        let statusCode = 200;
        let body: unknown = null;
        await route!.handler(
          { params, header: () => undefined, is: () => false } as Partial<Request> as Request,
          {
            status(code: number) {
              statusCode = code;
              return this;
            },
            json(v: unknown) {
              body = v;
              return this;
            },
          } as Partial<Response> as Response
        );
        return { statusCode, body };
      };

      const listRejected = await invokeGet('/api/cc/change-sets');
      expect(listRejected.statusCode).toBe(403);
      expect(spCallsWhenRejected).toEqual([]);

      const detailRejected = await invokeGet('/api/cc/change-sets/chg-1');
      expect(detailRejected.statusCode).toBe(403);
      expect(spCallsWhenRejected).toEqual([]);

      // 2) asUser succeeds, but SELECT current_user() returns empty/null -> 403 and 0 SP calls on list & detail
      const harness = createTestHarness();
      const spCallsNullUser: string[] = [];
      mockRequest.mockImplementation((options: ApiRequestOptions) => {
        if (!harness.getInUserContext()) {
          spCallsNullUser.push(`${options.method} ${options.path}`);
        }
        if (options.path === '/api/2.0/sql/statements') {
          const stmt = String((options.payload as { statement?: string })?.statement ?? '');
          if (stmt.includes('SELECT current_user()')) {
            return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [] } });
          }
          if (stmt.startsWith('LIST ')) {
            return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [] } });
          }
          if (stmt.includes('change.json')) {
            return Promise.resolve({
              status: { state: 'SUCCEEDED' },
              result: {
                data_array: [
                  [
                    JSON.stringify({
                      ...fixture.change,
                      id: 'chg-1',
                      note: 'test',
                    }),
                  ],
                ],
              },
            });
          }
          return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [] } });
        }
        if (options.path === '/api/2.0/workspace/export') {
          return Promise.resolve({
            content: Buffer.from(
              JSON.stringify({
                environment: 'prod',
                release: 'a'.repeat(64),
                status: 'finished',
                inputs_digest: 'b'.repeat(64),
              }),
              'utf8'
            ).toString('base64'),
          });
        }
        return Promise.resolve({ jobs: [{ job_id: 99, settings: { name: 'cap-deploy-prod' } }], runs: [] });
      });

      const listNullUser = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets' });
      expect(listNullUser.status).toBe(403);
      expect(spCallsNullUser).toEqual([]);

      const detailNullUser = await harness.dispatch({ method: 'GET', path: '/api/cc/change-sets/chg-1' });
      expect(detailNullUser.status).toBe(403);
      expect(spCallsNullUser).toEqual([]);
    });
  });

  describe('GET /api/cc/change-sets/:id/runs/:run watch_token poll keep-alive', () => {
    it('keeps OBO SQL calls at <= 2 over 10 simulated minutes, re-verifies after 10 min, and rejects cross-user/wrong-change tokens', async () => {
      let nowMs = 1_765_000_000_000;
      currentUser = 'alice@example.com';
      const harness = createTestHarness(undefined, { now: () => nowMs });
      const activeRun = {
        ...GOOD_CASE.run,
        job_id: 77,
        run_id: 50501,
        status: { state: 'RUNNING' },
        state: { life_cycle_state: 'RUNNING', result_state: null },
        tasks: [{ run_id: 50502 }],
      };
      mockRuns = [activeRun];

      const aliceHeaders = {
        'x-forwarded-email': 'alice@example.com',
        'x-forwarded-access-token': 'tok-alice-change',
      };

      // Simulate 10 minutes of RunWatch polling with adaptive backoff (5s -> 15s -> 30s).
      let watchToken: string | undefined;
      let elapsedMs = 0;
      let pollCount = 0;
      while (elapsedMs < 10 * 60 * 1000) {
        const res = await harness.dispatch({
          method: 'GET',
          path: '/api/cc/change-sets/chg/runs/50501',
          headers: watchToken ? { ...aliceHeaders, [WATCH_TOKEN_HEADER]: watchToken } : aliceHeaders,
        });
        expect(res.status).toBe(200);
        const body = res.body as { state: string; watch_token?: string };
        expect(body.state).toBe('RUNNING');
        if (body.watch_token) watchToken = body.watch_token;
        pollCount += 1;
        const step = nextShortRunPollDelayMs(body.state, elapsedMs);
        elapsedMs += step;
        nowMs += step;
      }

      expect(pollCount).toBeGreaterThanOrEqual(20);
      expect(watchToken).toBeTruthy();
      expect(sqlCalls.length).toBe(2);
      expect(sqlCalls.length).toBeLessThanOrEqual(2);

      // Cross-user replay (bob using alice's watch_token) -> immediate 403, 0 extra SQL.
      const bobRes = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/chg/runs/50501',
        headers: {
          'x-forwarded-email': 'bob@example.com',
          'x-forwarded-access-token': 'tok-bob-change',
          [WATCH_TOKEN_HEADER]: watchToken!,
        },
      });
      expect(bobRes.status).toBe(403);
      expect((bobRes.body as { code?: string }).code).toBe(WATCH_TOKEN_REJECTED_CODE);
      expect(sqlCalls.length).toBe(2);

      // Wrong change set scope -> immediate 403, 0 extra SQL.
      const wrongScopeRes = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/other-chg/runs/50501',
        headers: { ...aliceHeaders, [WATCH_TOKEN_HEADER]: watchToken! },
      });
      expect(wrongScopeRes.status).toBe(403);
      expect(sqlCalls.length).toBe(2);

      // After 10-minute expiry -> transparently re-verifies OBO SQL (+2 = 4) and mints a fresh watch_token.
      nowMs = 1_765_000_000_000 + 10 * 60 * 1000;
      const recheckRes = await harness.dispatch({
        method: 'GET',
        path: '/api/cc/change-sets/chg/runs/50501',
        headers: { ...aliceHeaders, [WATCH_TOKEN_HEADER]: watchToken! },
      });
      expect(recheckRes.status).toBe(200);
      expect(sqlCalls.length).toBe(4);
      const renewedToken = (recheckRes.body as { watch_token?: string }).watch_token;
      expect(renewedToken).toBeTruthy();
      expect(renewedToken).not.toBe(watchToken);
    });
  });
});
