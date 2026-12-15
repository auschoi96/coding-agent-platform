// Parity tests pinning benchmarks.ts, changes.ts, and workspace-status (install-record.ts)
// to the exact same shared readInstallRecord + classifyDatabricksError behavior (#299 exit condition).
import { Readable } from 'node:stream';
import type { Application, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface ApiRequest {
  path: string;
  method: string;
  query?: Record<string, string>;
  payload?: unknown;
}

const apiMock = vi.fn<(req: ApiRequest, asUserContext: boolean) => Promise<unknown>>();
let inAsUser = false;

vi.mock('@databricks/appkit', () => ({
  getExecutionContext: () => ({
    client: {
      apiClient: {
        request: (req: ApiRequest) => apiMock(req, inAsUser),
      },
      config: { authenticate: vi.fn() },
    },
  }),
}));

import { registerBenchmarks } from '@app/server/benchmarks';
import { registerChanges } from '@app/server/changes';
import { registerWorkspaceStatus } from '@app/server/install-record';

const ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: '',
  workspaceUrl: 'https://example.invalid',
  warehouse: 'wh-1',
};

const SAMPLE_RELEASE = 'a'.repeat(64);
const SAMPLE_DIGEST = 'b'.repeat(64);
const EXPECTED_RECORD_PATH = '/Workspace/kit/.cap-deploy/install.json';

const VALID_CHANGE_JSON = JSON.stringify({
  format: 1,
  id: 'chg',
  env: 'prod',
  base: { release: SAMPLE_RELEASE, inputs: SAMPLE_DIGEST },
  tree: { release: SAMPLE_RELEASE, inputs: 'c'.repeat(64) },
  note: 'parity test change',
});

const SAMPLE_PRICES_YAML = `
synthetic-model-a:
  input: 2.0
  cache_read: 0.2
  output: 10.0
  kind: fitted
  source: synthetic-parity-fixture
`;

function b64Json(obj: unknown): { content: string } {
  return { content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') };
}

function sqlOk(rows: Array<Array<string | null>>) {
  return { status: { state: 'SUCCEEDED' }, result: { data_array: rows } };
}

function sqlFailed(errorCode: string, message: string) {
  return { status: { state: 'FAILED', error: { error_code: errorCode, message } } };
}

type RouteHandler = (req: Request, res: Response) => unknown;

function makeCombinedApp() {
  const routes = new Map<string, RouteHandler>();
  const appPartial: Partial<Application> = {};
  const app = appPartial as Application;
  Object.defineProperty(appPartial, 'get', {
    value: (path: string, handler: RouteHandler) => {
      routes.set(`GET ${path}`, handler);
      return app;
    },
  });
  Object.defineProperty(appPartial, 'post', {
    value: (path: string, handler: RouteHandler) => {
      routes.set(`POST ${path}`, handler);
      return app;
    },
  });

  const asUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
    const prev = inAsUser;
    inAsUser = true;
    try {
      return await fn();
    } finally {
      inAsUser = prev;
    }
  };

  registerBenchmarks(app, asUser, ENV);
  registerChanges(app, asUser, ENV);
  registerWorkspaceStatus(app, asUser, ENV);

  async function get(
    route: string,
    opts: { params?: Record<string, string>; query?: Record<string, string> } = {}
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const handler = routes.get(`GET ${route}`);
    if (!handler) throw new Error(`Route not registered: GET ${route}`);
    const req = Readable.from([]) as Request;
    Object.assign(req, {
      params: opts.params ?? {},
      query: opts.query ?? {},
      header: (() => undefined) as Request['header'],
      is: () => false,
    });
    let statusCode = 200;
    let payload: Record<string, unknown> = {};
    const resPartial: Partial<Response> = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(body: Record<string, unknown>) {
        payload = body;
        return res;
      },
    };
    const res = resPartial as Response;
    await handler(req, res);
    return { status: statusCode, body: payload };
  }

  return { get };
}

function setupMockDatabricks(opts: {
  exportInstallRecord: () => Promise<unknown>;
  pricesSqlResponse?: () => Promise<unknown>;
}) {
  const exportCalls: Array<{ path: string; asUser: boolean }> = [];
  const pricesSqlCalls: string[] = [];

  apiMock.mockImplementation((req, isUser) => {
    if (req.path === '/api/2.0/workspace/export') {
      exportCalls.push({ path: req.query?.path ?? '', asUser: isUser });
      return opts.exportInstallRecord();
    }
    if (req.path === '/api/2.0/sql/statements') {
      const stmt = ((req.payload ?? {}) as { statement?: string }).statement ?? '';
      if (stmt.includes('SELECT current_user()')) {
        return Promise.resolve(sqlOk([['admin@example.invalid']]));
      }
      if (stmt.startsWith('LIST ')) {
        return Promise.resolve(sqlOk([['/Volumes/cap_cat/cap_ops/changes/chg/', 'chg/', '0', '0']]));
      }
      if (stmt.includes("read_files('/Volumes/cap_cat/cap_ops/changes/*/change.json'")) {
        return Promise.resolve(sqlOk([['/Volumes/cap_cat/cap_ops/changes/chg/change.json', VALID_CHANGE_JSON]]));
      }
      if (stmt.includes("read_files('/Volumes/cap_cat/cap_ops/changes/chg/change.json'")) {
        return Promise.resolve(sqlOk([[VALID_CHANGE_JSON]]));
      }
      if (stmt.includes('prices.yaml')) {
        pricesSqlCalls.push(stmt);
        if (opts.pricesSqlResponse) return opts.pricesSqlResponse();
        return Promise.resolve(sqlOk([[SAMPLE_PRICES_YAML]]));
      }
      if (stmt.includes('DESCRIBE HISTORY')) {
        return Promise.resolve(sqlOk([]));
      }
      if (stmt.includes('change_approvals_v1') || stmt.includes('SELECT change_id')) {
        return Promise.resolve(sqlOk([]));
      }
      if (stmt.includes('benchmark_examples') || stmt.includes('SELECT example_id, source_kind')) {
        return Promise.resolve(sqlOk([]));
      }
      if (stmt.includes('harbor_trial_usage') || stmt.includes('FROM IDENTIFIER(:tbl) WHERE reward_valid')) {
        return Promise.resolve(
          sqlOk([
            [
              'anthropic/cap_cat.cap_gateway.coding_default',
              'calibrated',
              '["synthetic-model-a"]',
              'true',
              '1',
              '100000',
              '50000',
              '10000',
              '2026-11-29T00:00:00Z',
              '2026-11-29T00:02:00Z',
            ],
          ])
        );
      }
      return Promise.reject(new Error(`Unexpected SQL statement: ${stmt}`));
    }
    if (req.path === '/api/2.2/jobs/list') {
      const name = req.query?.name ?? '';
      if (name === 'cap-deploy-prod') {
        return Promise.resolve({ jobs: [{ job_id: 77, settings: { name, tags: { cap_kit: 'bootstrap' } } }] });
      }
      return Promise.resolve({
        jobs: [{ job_id: name === 'cap-benchmark-intake' ? 10 : 20, settings: { name } }],
      });
    }
    if (req.path === '/api/2.2/jobs/get') {
      return Promise.resolve({
        settings: { tasks: [{ python_wheel_task: { parameters: ['--release', SAMPLE_RELEASE] } }] },
      });
    }
    if (req.path === '/api/2.2/jobs/runs/list') {
      return Promise.resolve({ runs: [] });
    }
    return Promise.reject(new Error(`Unexpected API call: ${req.method} ${req.path}`));
  });

  return { exportCalls, pricesSqlCalls };
}

beforeEach(() => {
  apiMock.mockReset();
  inAsUser = false;
});

describe('install-record.ts parity across benchmarks.ts, changes.ts, and workspace-status', () => {
  it('reads identical release, inputsDigest, and status from a valid install.json strictly inside asUser (OBO)', async () => {
    const { exportCalls, pricesSqlCalls } = setupMockDatabricks({
      exportInstallRecord: () =>
        Promise.resolve(
          b64Json({
            release: SAMPLE_RELEASE,
            status: 'finished',
            inputs_digest: SAMPLE_DIGEST,
            applied_change: 'chg-prev',
            applied_at: '2026-11-29T18:00:00Z',
          })
        ),
    });

    const app = makeCombinedApp();
    const [chgDetail, wsStatus, bmExamples, bmCost] = await Promise.all([
      app.get('/api/cc/change-sets/:id', { params: { id: 'chg' } }),
      app.get('/api/cc/workspace-status'),
      app.get('/api/cc/benchmarks/examples'),
      app.get('/api/cc/benchmarks/cost-preview', {
        query: { model: 'anthropic/cap_cat.cap_gateway.coding_default' },
      }),
    ]);

    expect(chgDetail.status).toBe(200);
    expect(wsStatus.status).toBe(200);
    expect(bmExamples.status).toBe(200);
    expect(bmCost.status).toBe(200);

    // changes.ts and workspace-status read the exact same RecordView
    const chgRec = chgDetail.body.record as { release: string; inputsDigest: string; status: string };
    const wsRec = wsStatus.body.record as { release: string; inputsDigest: string; status: string };
    expect(chgRec).toMatchObject({ release: SAMPLE_RELEASE, inputsDigest: SAMPLE_DIGEST, status: 'finished' });
    expect(wsRec).toEqual(chgRec);
    expect(wsStatus.body.mode).toBe('workspace');

    // benchmarks.ts /examples reads the exact same release & inputsDigest
    expect(bmExamples.body.installBaseRelease).toBe(SAMPLE_RELEASE);
    expect(bmExamples.body.installInputsDigest).toBe(SAMPLE_DIGEST);
    expect(bmExamples.body.problem).toBeNull();

    // benchmarks.ts /cost-preview resolves prices.yaml using that exact inputsDigest
    expect(pricesSqlCalls).toHaveLength(1);
    expect(pricesSqlCalls[0]).toContain(
      `/Volumes/cap_cat/cap_ops/inputs/prod/${SAMPLE_DIGEST}/evals/harbor/envs/prod/prices.yaml`
    );
    expect(bmCost.body.pricesNote).toBeNull();
    expect(bmCost.body.pricesWarning).toBeNull();

    // Every single consumer exported the identical workspace path inside asUser (OBO)
    expect(exportCalls).toHaveLength(4);
    expect(exportCalls.every((c) => c.path === EXPECTED_RECORD_PATH && c.asUser)).toBe(true);
  });

  it('treats genuine PATH_NOT_FOUND and RESOURCE_DOES_NOT_EXIST as null (version-0 / not installed) in every consumer', async () => {
    for (const err of [
      Object.assign(new Error('PATH_NOT_FOUND: /Workspace/kit/.cap-deploy/install.json does not exist'), {
        statusCode: 404,
        errorCode: 'PATH_NOT_FOUND',
      }),
      new Error('RESOURCE_DOES_NOT_EXIST: Path /Workspace/kit/.cap-deploy/install.json does not exist'),
    ]) {
      const { pricesSqlCalls } = setupMockDatabricks({
        exportInstallRecord: () => Promise.reject(err),
      });

      const app = makeCombinedApp();
      const [chgList, chgDetail, wsStatus, bmExamples, bmCost] = await Promise.all([
        app.get('/api/cc/change-sets'),
        app.get('/api/cc/change-sets/:id', { params: { id: 'chg' } }),
        app.get('/api/cc/workspace-status'),
        app.get('/api/cc/benchmarks/examples'),
        app.get('/api/cc/benchmarks/cost-preview', {
          query: { model: 'anthropic/cap_cat.cap_gateway.coding_default' },
        }),
      ]);

      expect(chgList.status).toBe(200);
      expect(chgDetail.status).toBe(200);
      expect(chgDetail.body.record).toBeNull();

      expect(wsStatus.status).toBe(200);
      expect(wsStatus.body.mode).toBe('ci');
      expect(wsStatus.body.record).toBeNull();
      expect(wsStatus.body.recordError).toBeNull();

      expect(bmExamples.status).toBe(200);
      expect(bmExamples.body.installBaseRelease).toBeNull();
      expect(bmExamples.body.installInputsDigest).toBeNull();
      expect(bmExamples.body.problem).toBeNull();

      expect(bmCost.status).toBe(200);
      expect(bmCost.body.pricesNote).toBe('No prices.yaml applied yet (version 0 install)');
      expect(bmCost.body.pricesWarning).toBeNull();
      expect(pricesSqlCalls).toHaveLength(0);
    }
  });

  it('never swallows PERMISSION_DENIED as null (even when message mentions "not found") and surfaces workspace-file guidance', async () => {
    for (const deniedErr of [
      Object.assign(
        new Error('PERMISSION_DENIED: workspace object not found or user does not have CAN_READ permission'),
        { statusCode: 403, errorCode: 'PERMISSION_DENIED' }
      ),
      new Error('PERMISSION_DENIED: path does not exist or user is not authorized'),
    ]) {
      const { pricesSqlCalls } = setupMockDatabricks({
        exportInstallRecord: () => Promise.reject(deniedErr),
      });

      const app = makeCombinedApp();
      const [chgList, chgDetail, wsStatus, bmExamples, bmCost] = await Promise.all([
        app.get('/api/cc/change-sets'),
        app.get('/api/cc/change-sets/:id', { params: { id: 'chg' } }),
        app.get('/api/cc/workspace-status'),
        app.get('/api/cc/benchmarks/examples'),
        app.get('/api/cc/benchmarks/cost-preview', {
          query: { model: 'anthropic/cap_cat.cap_gateway.coding_default' },
        }),
      ]);

      // changes.ts refuses 403 with CAN_READ guidance (never swallows as null)
      expect(chgList.status).toBe(403);
      expect(String(chgList.body.error)).toMatch(/permission denied/i);
      expect(String(chgList.body.nextAction)).toContain('CAN_READ');
      expect(String(chgList.body.nextAction)).toContain(EXPECTED_RECORD_PATH);

      expect(chgDetail.status).toBe(403);
      expect(String(chgDetail.body.error)).toMatch(/permission denied/i);
      expect(String(chgDetail.body.nextAction)).toContain('CAN_READ');

      // workspace-status surfaces recordError + CAN_READ guidance (never mode: 'ci')
      expect(wsStatus.status).toBe(200);
      expect(wsStatus.body.mode).toBe('unknown');
      expect(String(wsStatus.body.recordError)).toMatch(/permission denied/i);
      expect(String(wsStatus.body.recordNextAction)).toContain('CAN_READ');
      expect(String(wsStatus.body.recordNextAction)).toContain(EXPECTED_RECORD_PATH);

      // benchmarks.ts /examples surfaces permission denial + CAN_READ guidance (never problem: null)
      expect(bmExamples.status).toBe(200);
      expect(bmExamples.body.installBaseRelease).toBeNull();
      expect(bmExamples.body.installInputsDigest).toBeNull();
      expect(String(bmExamples.body.problem)).toMatch(/permission denied/i);
      expect(String(bmExamples.body.problem)).toContain('CAN_READ');
      expect(String(bmExamples.body.problem)).toContain(EXPECTED_RECORD_PATH);

      // benchmarks.ts /cost-preview surfaces pricesWarning + CAN_READ guidance (never v0 pricesNote)
      expect(bmCost.status).toBe(200);
      expect(bmCost.body.pricesNote).toBeNull();
      expect(String(bmCost.body.pricesWarning)).toMatch(/permission denied/i);
      expect(String(bmCost.body.pricesWarning)).toContain('CAN_READ');
      expect(String(bmCost.body.pricesWarning)).toContain(EXPECTED_RECORD_PATH);
      expect(pricesSqlCalls).toHaveLength(0);
    }
  });

  it('surfaces READ_VOLUME guidance in benchmarks cost-preview when prices.yaml returns PERMISSION_DENIED mentioning "not found"', async () => {
    setupMockDatabricks({
      exportInstallRecord: () =>
        Promise.resolve(
          b64Json({
            release: SAMPLE_RELEASE,
            status: 'finished',
            inputs_digest: SAMPLE_DIGEST,
          })
        ),
      pricesSqlResponse: () =>
        Promise.resolve(sqlFailed('PERMISSION_DENIED', 'Path not found or user does not have READ VOLUME on volume')),
    });

    const app = makeCombinedApp();
    const bmCost = await app.get('/api/cc/benchmarks/cost-preview', {
      query: { model: 'anthropic/cap_cat.cap_gateway.coding_default' },
    });

    expect(bmCost.status).toBe(200);
    expect(bmCost.body.pricesNote).toBeNull();
    expect(String(bmCost.body.pricesWarning)).toContain('READ_VOLUME');
    expect(String(bmCost.body.pricesWarning)).toContain('cap_cat.cap_ops.inputs');
  });

  it('never swallows malformed install.json or transport errors as null in any consumer', async () => {
    const cases: Array<{ label: string; exportInstallRecord: () => Promise<unknown>; expectedMatch: RegExp }> = [
      {
        label: 'invalid JSON',
        exportInstallRecord: () => Promise.resolve({ content: Buffer.from('{bad json', 'utf8').toString('base64') }),
        expectedMatch: /couldn't read|install record|JSON/i,
      },
      {
        label: 'non-cap-deploy object',
        exportInstallRecord: () => Promise.resolve(b64Json({ unexpected: true })),
        expectedMatch: /cap-deploy/i,
      },
      {
        label: 'transport error',
        exportInstallRecord: () => Promise.reject(new Error('503 Service Unavailable')),
        expectedMatch: /503 Service Unavailable/,
      },
    ];

    for (const tc of cases) {
      const { pricesSqlCalls } = setupMockDatabricks({
        exportInstallRecord: tc.exportInstallRecord,
      });

      const app = makeCombinedApp();
      const [chgList, chgDetail, wsStatus, bmExamples, bmCost] = await Promise.all([
        app.get('/api/cc/change-sets'),
        app.get('/api/cc/change-sets/:id', { params: { id: 'chg' } }),
        app.get('/api/cc/workspace-status'),
        app.get('/api/cc/benchmarks/examples'),
        app.get('/api/cc/benchmarks/cost-preview', {
          query: { model: 'anthropic/cap_cat.cap_gateway.coding_default' },
        }),
      ]);

      expect(chgList.status, tc.label).toBe(502);
      expect(String(chgList.body.error), tc.label).toMatch(tc.expectedMatch);
      expect(typeof chgList.body.nextAction, tc.label).toBe('string');

      expect(chgDetail.status, tc.label).toBe(502);
      expect(String(chgDetail.body.error), tc.label).toMatch(tc.expectedMatch);

      expect(wsStatus.status, tc.label).toBe(200);
      expect(wsStatus.body.mode, tc.label).toBe('unknown');
      expect(String(wsStatus.body.recordError), tc.label).toMatch(tc.expectedMatch);
      expect(typeof wsStatus.body.recordNextAction, tc.label).toBe('string');

      expect(bmExamples.status, tc.label).toBe(200);
      expect(String(bmExamples.body.problem), tc.label).toMatch(tc.expectedMatch);

      expect(bmCost.status, tc.label).toBe(200);
      expect(bmCost.body.pricesNote, tc.label).toBeNull();
      expect(String(bmCost.body.pricesWarning), tc.label).toMatch(tc.expectedMatch);
      expect(pricesSqlCalls, tc.label).toHaveLength(0);
    }
  });
});
