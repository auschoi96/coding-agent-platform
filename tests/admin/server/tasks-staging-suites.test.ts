import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@app/server/input-edits';
import { compileMetricTemplatesToTaskArtifacts } from '@app/server/metric-template';
import {
  computeHarborTaskChecksum,
  listBenchmarkSuitesAndTasks,
  registerTaskStagingRoutes,
  SUITE_LOCK_APPROVALS_SQL,
  SUITE_LOCK_GATE_SQL,
  TASK_PROOF_STATUS_SQL,
} from '@app/server/tasks-staging';
import type { BenchmarkSuitesResponse } from '@app/shared/benchmark-types';

const request = vi.hoisted(() => vi.fn());
vi.mock('@databricks/appkit', () => ({ getExecutionContext: () => ({ client: { apiClient: { request } } }) }));

const env = {
  catalog: 'test_cat',
  target: 'prod',
  kitFolder: '/Workspace/kit',
  warehouse: 'wh',
  workspaceUrl: 'https://example.invalid',
  probeAppId: 'probe',
};
const suite = 'envs/prod/suites/checks.yaml';
const kit = 'config/prod/kit.yaml';
const metrics = '{"accuracy":{"kind":"continuous","direction":"higher_is_better","range":[0,1]}}';
const receipt = 'evals/harbor/envs/prod/proofs/custom/t0.json';

function snapshot(
  files: Record<string, string>,
  manifest = Object.keys(files)
    .sort()
    .map((p) => `100644 ${sha256Hex(files[p])} ${p}\n`)
    .join('')
) {
  const digest = sha256Hex(manifest);
  const root = `/Volumes/test_cat/cap_ops/inputs/prod/${digest}/`;
  const inputs = new Map(Object.entries({ ...files, INPUTS: manifest }).map(([key, value]) => [root + key, value]));
  const record = {
    content: Buffer.from(
      JSON.stringify({ status: 'finished', release: 'a'.repeat(64), inputs_digest: digest })
    ).toString('base64'),
  };
  const runSql = vi.fn((sql: string) => {
    const text = inputs.get(/read_files\('([^']+)'/.exec(sql)?.[1] ?? '');
    return Promise.resolve(text === undefined ? [] : [[text]]);
  });
  const readInputBytes = vi.fn((path: string, _limit: number) => Promise.resolve(Buffer.from(inputs.get(path)!)));
  return { root, record, inputs, options: { ...env, apiCall: () => Promise.resolve(record), runSql, readInputBytes } };
}

describe('Verified suite listing', () => {
  it('requires the governed proof for Studio even when an earlier oracle and nop match the task', async () => {
    const before = '[task]\nname = "custom/t0"\n[metadata]\nsource_kind = "study-plan"\n';
    const files: Record<string, string> = {
      'task.toml': before + 'proof_status = "proven"\n',
      'environment/Dockerfile': 'synthetic',
      'instruction.md': 'synthetic',
      'tests/test.sh': 'synthetic',
      'solution/solve.sh': 'synthetic',
    };
    const task = (toml: string) =>
      computeHarborTaskChecksum(
        new Map(Object.entries({ ...files, 'task.toml': toml }).map(([name, text]) => [name, sha256Hex(text)]))
      );
    const adopted = task(files['task.toml']);
    const input = {
      ['evals/harbor/' + suite]: 'tasks:\n  - path: tasks/custom/t0\n',
      ...Object.fromEntries(
        Object.entries(files).map(([name, text]) => ['evals/harbor/tasks/custom/t0/' + name, text])
      ),
    };
    const proof_id = 'proof-1';
    const read = async (proof?: string) => {
      const { options } = snapshot({ ...input, ...(proof ? { [receipt]: proof } : {}) });
      options.runSql.mockImplementation((sql) =>
        Promise.resolve(sql === TASK_PROOF_STATUS_SQL ? [['custom/t0', adopted, '1', '1', '', '']] : [])
      );
      const library = await listBenchmarkSuitesAndTasks(options);
      expect(library.customTasks[0].proofStatus).toBe('proven');
      options.runSql.mockClear();
      const selected = await listBenchmarkSuitesAndTasks({ ...options, studySuite: 'checks' });
      const inventory = await listBenchmarkSuitesAndTasks({
        ...options,
        studioInventory: 'checks',
      });
      expect(inventory.studioInventory).toBe('checks');
      expect(inventory.customTasks[0]).toEqual(selected.customTasks[0]);
      expect(inventory.suites.find((s) => s.suitePath === suite)).toEqual(selected.suites[0]);
      expect(options.runSql.mock.calls.some(([sql]) => sql === TASK_PROOF_STATUS_SQL)).toBe(false);
      return selected.customTasks[0];
    };
    const valid = {
      schema_version: 1,
      task_repo: 'custom',
      task_slug: 't0',
      proof_id,
      task_checksum: adopted,
      oracle_passed: true,
      nop_failed: true,
      proven_at: '2025-01-01T00:00:00Z',
    };
    expect((await read()).proofStatus).toBe('not_proven');
    expect((await read(JSON.stringify({ ...valid, task_checksum: task(before) }))).proofStatus).toBe('not_proven');
    const current = await read(JSON.stringify(valid));
    expect(current.proofStatus).toBe('proven');
    expect(current.studioAdoptionDigest).toBe(sha256Hex(JSON.stringify([proof_id, task(before), adopted])));
    expect(JSON.stringify(current)).not.toContain(proof_id);
  });

  it.each([null, '', 'invalid', undefined])(
    'reports an unverified installation for digest %s',
    async (inputs_digest) => {
      const { options } = snapshot({ [kit]: 'ok' });
      const apiCall = () =>
        Promise.resolve({
          content: Buffer.from(JSON.stringify({ status: 'finished', release: 'a'.repeat(64), inputs_digest })).toString(
            'base64'
          ),
        });
      for (const studySuite of [undefined, 'checks']) {
        const listing = await listBenchmarkSuitesAndTasks({ ...options, apiCall, studySuite });
        expect(listing.installInputsDigest).toBeNull();
        expect(listing.problem).toMatch(/verify the installed benchmark inputs/);
      }
      expect(options.readInputBytes).not.toHaveBeenCalled();
      expect(options.runSql).not.toHaveBeenCalled();
    }
  );

  it('loads the selected suite and its exact members without fetching the rest of the library', async () => {
    const other = 'evals/harbor/envs/prod/suites/unrelated.yaml';
    const files = {
      [kit]: 'bundles:\n  evals:\n    eval_suite: "' + suite + '"\n',
      ['evals/harbor/' + suite]: 'tasks:\n  - path: tasks/custom/t0\n',
      [other]: 'tasks:\n  - path: tasks/other/t0\n',
      'evals/harbor/tasks/custom/t0/task.toml': '[task]\nname = "custom/t0"\n',
      'evals/harbor/tasks/custom/t0/tests/metrics.json': metrics,
      'evals/harbor/tasks/other/t0/task.toml': '[task]\nname = "other/t0"\n',
      'evals/harbor/tasks/other/t0/tests/metrics.json': metrics,
    };
    const { options, root, inputs } = snapshot(files);
    const library = await listBenchmarkSuitesAndTasks(options);
    const selected = library.suites.find((s) => s.suitePath === suite);
    expect(selected?.unprovenTasks).toEqual(['custom/t0']);
    expect(library.customTasks).toHaveLength(2);
    const inventory = await listBenchmarkSuitesAndTasks({
      ...options,
      studioInventory: 'checks',
    });
    expect(inventory.customTasks.map((t) => t.taskName)).toEqual(['custom/t0', 'other/t0']);
    expect(inventory.suites.map((s) => s.suiteName)).toEqual(library.suites.map((s) => s.suiteName));
    expect(inventory.suites.find((s) => s.suiteName === 'unrelated')?.tasks).toEqual(['tasks/other/t0']);
    const absent = await listBenchmarkSuitesAndTasks({
      ...options,
      studioInventory: 'missing',
    });
    expect(absent.studioInventory).toBe('missing');
    expect(absent.customTasks).toHaveLength(2);
    options.readInputBytes.mockClear();
    inputs.set(root + other, 'changed since installation');
    const scoped = await listBenchmarkSuitesAndTasks({ ...options, studySuite: 'checks' });
    expect(scoped.suites).toEqual([selected]);
    expect(scoped.customTasks).toEqual(library.customTasks.filter((t) => t.taskRepo === 'custom'));
    expect(options.readInputBytes.mock.calls.map(([path]) => path.slice(root.length)).sort()).toEqual(
      [
        'INPUTS',
        kit,
        'evals/harbor/' + suite,
        'evals/harbor/tasks/custom/t0/task.toml',
        'evals/harbor/tasks/custom/t0/tests/metrics.json',
      ].sort()
    );
    options.readInputBytes.mockClear();
    const missing = await listBenchmarkSuitesAndTasks({ ...options, studySuite: 'absent' });
    expect(missing).toMatchObject({ suites: [], customTasks: [] });
    expect(options.readInputBytes.mock.calls.map(([path]) => path.slice(root.length))).toEqual(['INPUTS', kit]);
    await expect(listBenchmarkSuitesAndTasks({ ...options, studySuite: 'unrelated' })).rejects.toThrow(
      /verify installed/
    );
    await expect(listBenchmarkSuitesAndTasks(options)).rejects.toThrow(/verify installed/);
  });

  it('rejects invalid selections without touching the workspace or reading unrelated suites', async () => {
    const { options } = snapshot({ [kit]: 'config' });
    const apiCall = vi.fn(options.apiCall);
    for (const studySuite of ['', '../checks', 'checks.yaml', 'other/checks']) {
      await expect(listBenchmarkSuitesAndTasks({ ...options, apiCall, studySuite })).rejects.toThrow(
        /Invalid study suite/
      );
      await expect(
        listBenchmarkSuitesAndTasks({
          ...options,
          apiCall,
          studioInventory: studySuite,
        })
      ).rejects.toThrow(/Invalid study suite/);
    }
    await expect(
      listBenchmarkSuitesAndTasks({
        ...options,
        apiCall,
        studySuite: 'checks',
        studioInventory: 'checks',
      })
    ).rejects.toThrow(/Invalid study suite/);
    expect(apiCall).not.toHaveBeenCalled();
    expect(options.readInputBytes).not.toHaveBeenCalled();
    expect(options.runSql).not.toHaveBeenCalled();
  });

  it('keeps the production route in the caller context and reads 38 metric files once per request with bounded concurrency', async () => {
    const tasks = Array.from({ length: 38 }, (_, i) => `tasks/custom/t${i}`);
    const files: Record<string, string> = {
      [kit]: `bundles:\n  evals:\n    eval_suite: "${suite}"\n`,
      ['evals/harbor/' + suite]: 'tasks:\n' + tasks.map((t) => '  - path: ' + t).join('\n'),
      'evals/harbor/envs/prod/suites/checks.profile.yaml': 'suite_role: value\n',
      'evals/harbor/envs/prod/accepted.yaml': '- run_id: job-1\n',
    };
    for (const task of tasks) {
      files[`evals/harbor/${task}/task.toml`] = `[task]\nname = "${task.slice(6)}"\n`;
      files[`evals/harbor/${task}/tests/metrics.json`] = metrics;
    }
    const hidden = 'evals/harbor/tasks/custom/t0/tests/hidden/check.py';
    files[hidden] = 'unused';
    files[receipt] = JSON.stringify({
      schema_version: 1,
      task_repo: 'custom',
      task_slug: 't0',
      proof_id: 'proof-1',
      task_checksum: computeHarborTaskChecksum({
        'task.toml': sha256Hex(files['evals/harbor/tasks/custom/t0/task.toml']),
        'tests/metrics.json': sha256Hex(metrics),
        'tests/hidden/check.py': sha256Hex(files[hidden]),
      }),
      oracle_passed: true,
      nop_failed: true,
      proven_at: '2026-12-01T00:00:00Z',
    });
    const { record, inputs, root } = snapshot(files);
    let active = false;
    let peak = 0,
      running = 0;
    const reads: string[] = [],
      queries: string[] = [];
    request.mockImplementation(
      async ({ path, raw, payload }: { path: string; raw: boolean; payload?: { statement: string } }) => {
        expect(active).toBe(true);
        if (path === '/api/2.0/workspace/export') return record;
        if (path === '/api/2.0/sql/statements' && payload) {
          queries.push(payload.statement);
          const rows =
            payload.statement === SUITE_LOCK_GATE_SQL
              ? [['job-1', suite]]
              : payload.statement === SUITE_LOCK_APPROVALS_SQL
                ? [['change-1', 'job-1']]
                : [];
          return { status: { state: 'SUCCEEDED' }, result: { data_array: rows } };
        }
        expect(raw).toBe(true);
        const file = path.slice('/api/2.0/fs/files'.length);
        reads.push(file);
        peak = Math.max(peak, ++running);
        await Promise.resolve();
        running--;
        return { contents: Buffer.from(inputs.get(file)!) };
      }
    );
    const routes = new Map<string, (req: Request, res: Response) => Promise<void>>();
    const app: Partial<Application> = {};
    Object.defineProperty(app, 'get', { value: routes.set.bind(routes) });
    Object.defineProperty(app, 'post', { value: vi.fn() });
    registerTaskStagingRoutes(
      app as Application,
      async (_req, fn) => {
        active = true;
        try {
          return await fn();
        } finally {
          active = false;
        }
      },
      env
    );
    for (const user of ['first', 'second']) {
      const json = vi.fn();
      const req: Partial<Request> = { query: {}, headers: { 'x-forwarded-email': user } };
      const res: Partial<Response> = { status: vi.fn().mockReturnThis(), json };
      await routes.get('/api/cc/benchmarks/suites')!(req as Request, res as Response);
      expect(res.status).not.toHaveBeenCalled();
      const result = json.mock.calls[0][0] as BenchmarkSuitesResponse;
      expect(result.activeEvalSuite).toBe(suite);
      expect(result.customTasks.find((t) => t.taskSlug === 't0')?.proofStatus).toBe('proven');
      expect(result.suites[0]).toMatchObject({
        hasContinuousMetrics: true,
        profile: { suite_role: 'value' },
        metricLock: {
          locked: true,
          acceptedBaselineRunIds: ['job-1'],
          linkedChangeIds: ['change-1'],
          canDiscardDraftBaseline: false,
          lockedMetrics: [{ metricName: 'accuracy' }],
        },
      });
      expect(queries.splice(0).sort()).toEqual(
        [TASK_PROOF_STATUS_SQL, SUITE_LOCK_GATE_SQL, SUITE_LOCK_APPROVALS_SQL].sort()
      );
      expect(reads.splice(0).sort()).toEqual([...inputs.keys()].filter((p) => p !== root + hidden).sort());
    }
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    const json = vi.fn();
    const res: Partial<Response> = { status: vi.fn().mockReturnThis(), json };
    const route = routes.get('/api/cc/benchmarks/suites')!;
    const inventoryReq: Partial<Request> = { query: { studioInventory: 'checks' } };
    await route(inventoryReq as Request, res as Response);
    expect(res.status).not.toHaveBeenCalled();
    const result = json.mock.calls[0][0] as BenchmarkSuitesResponse;
    expect(result.studioInventory).toBe('checks');
    expect(result.customTasks.find((t) => t.taskSlug === 't0')?.proofStatus).toBe('not_proven');
    expect(queries).not.toContain(TASK_PROOF_STATUS_SQL);
    const badReq: Partial<Request> = { query: { studioInventory: ['checks'] } };
    await route(badReq as Request, res as Response);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it.each(['../escape', 'a//b', 'a%2Fb', "a'b", 'a\\b', 'a?b', '*'])(
    'rejects unsafe manifest path %s before any derived read',
    async (name) => {
      const { options } = snapshot({ [kit]: 'ok', [`evals/harbor/envs/prod/suites/${name}.yaml`]: 'tasks: []' });
      await expect(listBenchmarkSuitesAndTasks(options)).rejects.toThrow(/verify installed/);
      expect(options.readInputBytes).toHaveBeenCalledTimes(1);
      expect(options.runSql).not.toHaveBeenCalled();
    }
  );

  it.each(['INPUTS', kit])('rejects corrupt %s without downgrading to unverified SQL', async (name) => {
    const { options, inputs, root } = snapshot({ [kit]: 'ok' });
    inputs.set(root + name, 'tampered');
    await expect(listBenchmarkSuitesAndTasks(options)).rejects.toThrow(/verify installed/);
    expect(options.runSql.mock.calls.filter(([sql]) => sql.includes('read_files'))).toEqual([]);
    if (name === 'INPUTS') expect(options.readInputBytes).toHaveBeenCalledTimes(1);
  });

  it('refuses ambiguous entries even when the manifest digest matches', async () => {
    const line = `100644 ${sha256Hex('ok')} ${kit}\n`;
    const { options } = snapshot({ [kit]: 'ok' }, line + line);
    await expect(listBenchmarkSuitesAndTasks(options)).rejects.toThrow(/verify installed/);
    expect(options.readInputBytes).toHaveBeenCalledTimes(1);
  });

  it('recognizes flow-style memberships and compiled metrics larger than the template input limit', async () => {
    const spec = {
      schema_version: 1,
      template_id: 'inventory',
      name: 'accuracy',
      description: 'Fraction of matching records',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    };
    const generated = compileMetricTemplatesToTaskArtifacts([spec], {
      testIdsByMetric: {
        accuracy: Array.from({ length: 100 }, (_, i) => 'tests/hidden/test_accuracy.py::test_matched_row_' + i),
      },
    });
    if (!generated.ok) throw new Error('Expected valid compiled metrics');
    const serialized = JSON.stringify(generated.value.metricsDoc, null, 2);
    expect(Buffer.byteLength(serialized)).toBeGreaterThan(4096);
    const { options } = snapshot({
      [kit]: 'ok',
      ['evals/harbor/' + suite]: 'tasks: [{path: tasks/custom/t0}, {path: tasks/custom/t1}]\n',
      'evals/harbor/tasks/custom/t0/task.toml': '[task]\nname = "custom/t0"\n',
      'evals/harbor/tasks/custom/t1/task.toml': '[task]\nname = "custom/t1"\n',
      'evals/harbor/tasks/custom/t0/tests/metrics.json': serialized,
    });
    for (const studySuite of [undefined, 'checks']) {
      const data = await listBenchmarkSuitesAndTasks({ ...options, studySuite });
      expect(data.suites.find((s) => s.suitePath === suite)?.tasks).toEqual(['tasks/custom/t0', 'tasks/custom/t1']);
      expect(data.customTasks.map((t) => t.taskSlug)).toEqual(['t0', 't1']);
      expect(data.customTasks[0].studioMetricsDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(data.customTasks[1].studioMetricsDigest).toBeNull();
      expect(JSON.stringify(data)).not.toContain('test_matched_row');
    }
  });

  it('never offers a setup with a partial positive cost count for mixed YAML styles', async () => {
    const { options } = snapshot({
      [kit]: 'ok',
      ['evals/harbor/' + suite]: 'tasks:\n  - path: tasks/custom/t0\n  - {path: tasks/custom/t1}\n',
      'evals/harbor/tasks/custom/t0/task.toml': '[task]\nname = "custom/t0"\n',
      'evals/harbor/tasks/custom/t1/task.toml': '[task]\nname = "custom/t1"\n',
    });
    await expect(listBenchmarkSuitesAndTasks({ ...options, studySuite: 'checks' })).rejects.toThrow(/cost preview/);
    await expect(listBenchmarkSuitesAndTasks({ ...options, studioInventory: 'checks' })).rejects.toThrow(
      /cost preview/
    );
    const library = await listBenchmarkSuitesAndTasks(options);
    expect(library.suites.find((s) => s.suitePath === suite)).toMatchObject({
      tasks: ['tasks/custom/t0', 'tasks/custom/t1'],
      isEditable: false,
    });
  });

  it.each([
    'tasks: [{path: tasks/custom/t0}, {path: tasks/custom/t0}]',
    'tasks: [{path: tasks/custom/t0, path: tasks/custom/t1}]',
    'tasks: [{path: tasks/custom/t0}, {name: org/package}]',
    'tasks: [{path: tasks/custom/t0}]\ndatasets: [{name: inventory}]',
    'tasks: {path: tasks/custom/t0}',
  ])('does not present ambiguous or mixed membership as a verified local selection (%s)', async (raw) => {
    const { options } = snapshot({ [kit]: 'ok', ['evals/harbor/' + suite]: raw });
    await expect(listBenchmarkSuitesAndTasks({ ...options, studySuite: 'checks' })).rejects.toThrow(/verify installed/);
    expect(options.readInputBytes).toHaveBeenCalledTimes(2);
  });

  it.each([
    [receipt, 4096],
    ['evals/harbor/tasks/custom/t0/tests/metrics.json', 1024 * 1024],
  ] as const)('enforces the byte limit on %s for both transports', async (path, limit) => {
    const { root, options } = snapshot({
      [kit]: 'ok',
      'evals/harbor/tasks/custom/t0/task.toml': '[task]\nname = "custom/t0"\n',
      [path]: 'x'.repeat(limit + 1),
    });
    await expect(listBenchmarkSuitesAndTasks(options)).rejects.toThrow(/verify installed/);
    expect(options.readInputBytes).toHaveBeenCalledWith(root + path, limit);
    options.readInputBytes.mockRejectedValue(new Error('unavailable'));
    await expect(listBenchmarkSuitesAndTasks(options)).rejects.toThrow(/verify installed/);
  });

  it('also deduplicates metrics in SQL-only callers and rejects unsafe suite paths before building SQL', async () => {
    const { options } = snapshot({
      [kit]: 'ok',
      'evals/harbor/tasks/custom/t0/tests/metrics.json': metrics,
      ['evals/harbor/' + suite]: 'tasks:\n  - path: tasks/custom/t0\n',
      'evals/harbor/envs/prod/suites/../escape.yaml': 'tasks: []',
    });
    const result = await listBenchmarkSuitesAndTasks({ ...options, readInputBytes: undefined });
    expect(result.suites.find((s) => s.suitePath === suite)?.hasContinuousMetrics).toBe(true);
    expect(options.runSql.mock.calls.filter(([sql]) => sql.includes('metrics.json'))).toHaveLength(1);
    expect(options.runSql.mock.calls.some(([sql]) => sql.includes('escape'))).toBe(false);
    expect(options.readInputBytes).not.toHaveBeenCalled();
  });

  it('verifies the same bytes on SQL fallback and refuses stale content', async () => {
    const { options, inputs, root } = snapshot({ [kit]: `bundles:\n  evals:\n    eval_suite: "${suite}"\n` });
    options.readInputBytes.mockRejectedValue(new Error('unavailable'));
    expect((await listBenchmarkSuitesAndTasks(options)).activeEvalSuite).toBe(suite);
    expect(options.runSql.mock.calls.filter(([sql]) => sql.includes('read_files'))).toHaveLength(2);
    inputs.set(root + kit, 'stale');
    await expect(listBenchmarkSuitesAndTasks(options)).rejects.toThrow(/verify installed/);
  });
});
