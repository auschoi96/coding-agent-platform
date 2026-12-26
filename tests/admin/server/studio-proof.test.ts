import type { Application, Request, Response } from 'express';
import { describe, it, expect, vi } from 'vitest';
import { registerBenchmarks, type TaskVolumeReader } from '@app/server/benchmarks';
import { normalizeUploadedTaskFiles, StagedTaskStore } from '@app/server/tasks-staging';
import { studioDispatch } from '@app/server/studio-proof';
import { stagingUserHashOf } from '@app/server/skills-staging';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@databricks/appkit', () => ({
  getExecutionContext: () => ({ client: { apiClient: { request } } }),
  getCallerContext: vi.fn(),
}));
const who = 'alice@example.invalid';
const env = {
  catalog: 'example_cat',
  target: 'prod',
  warehouse: 'sql',
  kitFolder: '/Workspace/kit',
  probeAppId: '',
  workspaceId: '1234',
  evalAppId: 'evaluation-runner',
  workspaceUrl: 'https://example.invalid',
};
const stagingId = 'stg-' + 'a'.repeat(24);
const root = '/Volumes/example_cat/cap_evals/upload_inbox/_tasks_staging/' + stagingUserHashOf(who) + '/' + stagingId;
const taskSlug = 'example';
const legacyRepo = 'study-' + 'a'.repeat(32);
const taskToml = (repo: string) => ({
  path: 'task.toml',
  bytes: Buffer.from('[task]\nname = "' + repo + '/example"\n'),
});
const files = [
  taskToml(legacyRepo),
  ...['instruction.md', 'environment/Dockerfile', 'solution/solve.sh', 'tests/test.sh'].map((path) => ({
    path,
    bytes: Buffer.from(path),
  })),
];
const normalized = normalizeUploadedTaskFiles(files);
const input = {
  stagingId,
  taskSlug,
  taskChecksum: normalized.taskChecksum,
  operationId: 'op-1',
};
type Dispatch = {
  job_id: number;
  job_parameters: Record<string, string>;
  idempotency_token: string;
};
function fixture(repo = legacyRepo, extraFiles: typeof files = []) {
  let obo = false;
  const initial = [taskToml(repo), ...files.slice(1), ...extraFiles];
  const state = {
    user: who,
    allowed: true,
    body: initial,
    lose: false,
    empty: false,
    wrong: false,
    reportFailure: false,
    runner: env.evalAppId,
    readable: true,
    run: {} as Record<string, unknown>,
    output: {} as Record<string, unknown>,
  };
  const sent: Dispatch[] = [];
  const runs = new Map<string, number>();
  const outputs = vi.fn();
  const listRuns = vi.fn((_query: Record<string, string>): unknown => {
    if (!sent.length) return { runs: [] };
    const params = { ...sent[0].job_parameters };
    if (state.wrong) params.task_dir += '/other';
    return {
      runs: [
        {
          job_id: 7,
          run_id: 100,
          job_parameters: Object.entries(params).map(([name, value]) => ({ name, value })),
        },
      ],
    };
  });
  request.mockImplementation(
    ({
      path,
      payload,
      query,
    }: {
      path: string;
      payload: Dispatch & { statement: string };
      query: Record<string, string>;
    }) => {
      if (path === '/api/2.0/sql/statements') {
        expect(obo).toBe(true);
        if (!state.readable && payload.statement.includes('IDENTIFIER(:tbl)')) throw new Error('PERMISSION_DENIED');
        return {
          status: { state: 'SUCCEEDED' },
          result: {
            data_array: [[payload.statement === 'SELECT current_user()' ? state.user : String(state.allowed)]],
          },
        };
      }
      expect(obo).toBe(false);
      if (path.endsWith('/jobs/list'))
        return { jobs: [{ job_id: query.name === 'cap-benchmark-generate' ? 7 : 8, settings: { name: query.name } }] };
      if (path.endsWith('/jobs/get')) return { job_id: 7, run_as_user_name: state.runner };
      if (path.endsWith('/run-now')) {
        sent.push(payload);
        if (!runs.has(payload.idempotency_token)) runs.set(payload.idempotency_token, 100 + runs.size);
        if (state.lose) throw new Error('lost response');
        return state.empty ? {} : { run_id: runs.get(payload.idempotency_token) };
      }
      if (path.endsWith('/runs/list')) return listRuns(query);
      if (path.endsWith('/runs/get')) {
        const params = { ...sent[0].job_parameters };
        if (state.wrong) params.task_dir += '/other';
        return {
          run_id: 100,
          job_id: 7,
          status: { state: 'TERMINATED', termination_details: { code: state.reportFailure ? 'FAILED' : 'SUCCESS' } },
          job_parameters: Object.entries(params).map(([name, value]) => ({ name, value })),
          tasks: [{ task_key: 'generate_and_prove', run_id: 101 }],
          ...state.run,
        };
      }
      if (path.endsWith('/runs/get-output')) {
        outputs(query.run_id);
        return {
          logs:
            'proof_id=' +
            sent[0].job_parameters.proof_id +
            ' task_slug=example status=passed proof_passed=True advisories=0',
          ...state.output,
        };
      }
      throw new Error(path);
    }
  );
  const reader: TaskVolumeReader = {
    listDir: (dir) => {
      expect(obo).toBe(true);
      return Promise.resolve(
        dir === root ? state.body.map((f) => ({ path: root + '/' + f.path, name: f.path, isDirectory: false })) : null
      );
    },
    getFile: (path) => {
      expect(obo).toBe(true);
      return Promise.resolve(state.body.find((f) => root + '/' + f.path === path)?.bytes ?? null);
    },
  };
  const store = new StagedTaskStore();
  const cached = normalizeUploadedTaskFiles(initial);
  store.put({
    ...cached,
    catalog: env.catalog,
    target: env.target,
    stagingId,
    userId: who,
    stagingUserHash: stagingUserHashOf(who),
    volumePrefix: root,
    files: cached.files.map((f) => ({ ...f, bytes: f.bytes.length })),
  });
  let watch!: (req: Request, res: Response) => Promise<void>;
  let adoption!: typeof watch;
  let recent!: typeof watch;
  let proveManual!: typeof watch;
  function services() {
    const app: Partial<Application> = { post: vi.fn() };
    Object.defineProperty(app, 'post', {
      value: (path: string, fn: typeof watch) => {
        if (path.endsWith('/prove-uploaded')) proveManual = fn;
      },
    });
    Object.defineProperty(app, 'get', {
      value: (path: string, fn: typeof watch) => {
        if (path.endsWith('/runs/:run')) watch = fn;
        if (path.endsWith('/adoption-proof/:run')) adoption = fn;
        if (path.endsWith('/proof-runs')) recent = fn;
      },
    });
    return registerBenchmarks(
      app as Application,
      async (_req, fn) => {
        obo = true;
        try {
          return await fn();
        } finally {
          obo = false;
        }
      },
      env,
      { taskVolumeReader: reader, stagedTaskStore: store }
    );
  }
  function register() {
    return services().proveForStudio;
  }
  async function check(overrides: Record<string, string> = {}) {
    const query = { ...input, proofId: sent[0].job_parameters.proof_id, ...overrides };
    let code = 200;
    let body: unknown;
    const res: Partial<Response> = {};
    res.status = (n: number) => {
      code = n;
      return res as Response;
    };
    res.json = (v: unknown) => {
      body = v;
      return res as Response;
    };
    const request: Partial<Request> = { params: { run: '100' }, query };
    await watch(request as Request, res as Response);
    return { code, body };
  }
  async function manual() {
    services();
    let status = 200;
    const res: Partial<Response> = {};
    res.status = (code: number) => {
      status = code;
      return res as Response;
    };
    res.json = () => res as Response;
    const request: Partial<Request> = {
      is: ((type: string) => (type === 'application/json' ? type : false)) as Request['is'],
      header: ((name: string) =>
        name.toLowerCase() === 'x-cc-action' ? 'prove-uploaded' : undefined) as Request['header'],
      body: { stagingId, taskSlug },
    };
    await proveManual(request as Request, res as Response);
    return status;
  }
  const ref = { stagingId, taskSlug, taskChecksum: cached.taskChecksum };
  async function history(query: Record<string, string> | null = ref, run = '100') {
    services();
    const setHeader = vi.fn();
    let code = 200;
    let body: unknown;
    const res: Partial<Response> = { setHeader };
    res.status = (n: number) => {
      code = n;
      return res as Response;
    };
    res.json = (json: unknown) => {
      body = json;
      return res as Response;
    };
    const request: Partial<Request> = { params: { run }, query: query ?? {} };
    await (query ? adoption : recent)(request as Request, res as Response);
    if (query) expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    return { code, body };
  }
  return { register, check, sent, runs, state, outputs, services, manual, ref, listRuns, history };
}
const req = {} as Request;

const passed = { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } };
const child = { task_key: 'generate_and_prove', run_id: 101, status: passed };

async function consumed(repo = 'studio-sample') {
  const f = fixture(repo);
  const receipt = await f.register()(req, { ...input, ...f.ref });
  f.state.body = [];
  f.state.run.tasks = [child];
  return { ...f, receipt };
}

it.each(['studio-sample', legacyRepo])(
  'checks an aged-out proof for %s after the draft consumed staging',
  async (repo) => {
    const f = await consumed(repo);
    f.listRuns.mockReturnValue({ runs: [], next_page_token: 'more' });
    expect(await f.history(null)).toEqual({ code: 200, body: { runs: [], truncated: true } });
    expect(f.listRuns).toHaveBeenCalledTimes(4);
    f.listRuns.mockClear();
    expect(await f.history()).toEqual({
      code: 200,
      body: { ...f.ref, ...f.receipt, result: 'SUCCESS', state: 'TERMINATED', proofPassed: true },
    });
    expect(f.outputs).toHaveBeenCalledWith('101');
    expect(f.listRuns).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(1);
    // A historical receipt cannot substitute for staged bytes in a watch or correction.
    expect((await f.check({ ...f.ref })).code).not.toBe(200);
  }
);

it('checks the signed-in approver and exact package before reading any proof output', async () => {
  const f = await consumed();
  for (const run of ['100.0', '0100', '9007199254740992', '0']) expect((await f.history(f.ref, run)).code).toBe(400);
  expect((await f.history({ ...f.ref, proofId: f.receipt.proofId })).code).toBe(400);
  f.state.allowed = false;
  expect((await f.history()).code).toBe(403);
  f.state.allowed = true;
  f.state.readable = false;
  expect((await f.history()).code).toBe(403);
  f.state.readable = true;
  f.state.user = 'someone-else@example.invalid';
  expect((await f.history()).code).toBe(409);
  f.state.user = who;
  f.state.runner = 'trial';
  expect((await f.history()).code).toBe(409);
  f.state.runner = env.evalAppId;
  for (const ref of [
    { ...f.ref, taskSlug: 'another' },
    { ...f.ref, taskChecksum: '7'.repeat(64) },
    { ...f.ref, stagingId: 'stg-' + '7'.repeat(24) },
  ])
    expect((await f.history(ref)).code).toBe(409);
  const params = Object.entries(f.sent[0].job_parameters).map(([name, value]) => ({ name, value }));
  for (const run of [
    { job_id: 8 },
    { run_id: 102 },
    { status: { state: 'RUNNING' } },
    { next_page_token: 'missing' },
    { tasks: [child, child] },
    { tasks: [{ ...child, status: undefined }] },
    { tasks: [{ ...child, run_id: 100 }] },
    { tasks: [{ ...child, task_key: 'other' }] },
    { job_parameters: [...params, { name: 'task_slug', value: taskSlug }] },
    { job_parameters: params.map((p) => (p.name === 'mode' ? { ...p, default: 'generate' } : p)) },
  ]) {
    f.state.run = { tasks: [child], ...run };
    expect((await f.history()).code).toBe(409);
  }
  expect(f.outputs).not.toHaveBeenCalled();
  expect(f.sent).toHaveLength(1);
});

it('requires successful unambiguous matching terminal proof output and never echoes it', async () => {
  const f = await consumed();
  const line = 'proof_id=' + f.receipt.proofId + ' task_slug=example status=passed proof_passed=True advisories=0';
  for (const output of [
    { logs_truncated: true },
    { error: 'private-marker' },
    { logs: 'private-marker' },
    { logs: line + '\n' + line },
    { logs: line.replace('example', 'different') },
    { logs: line.replace('True', 'False') },
    { logs: line.replace(f.receipt.proofId, 'other') },
  ]) {
    f.state.output = output;
    const answer = await f.history();
    expect(answer.code).toBe(409);
    expect(JSON.stringify(answer)).not.toContain('private-marker');
  }
});

function mappedFixture(repo: string, observation: 'always missing' | 'conditional') {
  const id = 'checks.test_task.Suite.test_optional';
  const metrics = {
    schema_version: 2,
    metrics: {
      optional: {
        description: 'The reported count is correct.',
        kind: 'side',
        direction: 'higher_is_better',
        range: [0, 1],
        source: 'tests',
        tests: [id],
      },
    },
  };
  const checks = [
    'import unittest',
    'from pathlib import Path',
    'from cap_observation import MissingObservation',
    '',
    'class Suite(unittest.TestCase):',
    '    def test_optional(self):',
    ...(observation === 'always missing'
      ? ['        raise MissingObservation("no count")']
      : [
          '        count = Path("count.txt")',
          '        if not count.exists():',
          '            raise MissingObservation("no count")',
          '        self.assertEqual(count.read_text().strip(), "3")',
        ]),
    '',
  ];
  return fixture(repo, [
    { path: 'tests/metrics.json', bytes: Buffer.from(JSON.stringify(metrics)) },
    { path: 'tests/expected_tests.json', bytes: Buffer.from(JSON.stringify({ tests: [id] })) },
    { path: 'tests/hidden/checks/test_task.py', bytes: Buffer.from(checks.join('\n')) },
  ]);
}

describe.each(['studio-example', 'studyref-123', legacyRepo])('mapped proof for %s/example', (repo) => {
  it('refuses an unconditional MissingObservation before manual dispatch', async () => {
    const { manual, sent } = mappedFixture(repo, 'always missing');
    expect(await manual()).toBe(422);
    expect(sent).toHaveLength(0);
  });

  it('refuses an unconditional MissingObservation before Studio dispatch', async () => {
    const { register, ref, sent } = mappedFixture(repo, 'always missing');
    await expect(register()(req, { ...input, ...ref })).rejects.toMatchObject({ status: 422 });
    expect(sent).toHaveLength(0);
  });

  it('allows both dispatch paths when only missing evidence raises MissingObservation', async () => {
    const { manual, register, ref, sent } = mappedFixture(repo, 'conditional');
    expect(await manual()).toBe(200);
    expect(sent).toHaveLength(1);
    await expect(register()(req, { ...input, ...ref })).resolves.toMatchObject({ taskSlug });
    expect(sent).toHaveLength(2);
  });
});

it('checks staged bytes against the reviewed checksum before diagnosing a missing observation', async () => {
  const { state, manual, register, ref, sent } = mappedFixture('studio-example', 'always missing');
  state.body = state.body.map((f) => (f.path === 'instruction.md' ? { ...f, bytes: Buffer.from('changed') } : f));
  expect(await manual()).toBe(409);
  await expect(register()(req, { ...input, ...ref })).rejects.toMatchObject({ status: 409 });
  expect(sent).toHaveLength(0);
});

it.each(['studio-sample', 'studyref-12345'])(
  'uses one Job identity after a lost manual proof response for %s',
  async (repo) => {
    const { manual, state, sent, runs, services, register } = fixture(repo);
    const task = { ...input, taskChecksum: normalizeUploadedTaskFiles(state.body).taskChecksum };
    state.lose = true;
    expect(await manual()).toBe(502);
    expect(runs.size).toBe(1);
    state.lose = false;
    const proof = await register()(req, task);
    expect(sent[0].idempotency_token).toMatch(/^[a-f0-9]{64}$/);
    expect(sent[1]).toEqual(sent[0]);
    expect(runs.size).toBe(1);
    expect(await services().findStudioProof(req, task)).toEqual(proof);
    expect(await manual()).toBe(200);
    expect(runs.size).toBe(1);
    state.body = [...state.body, { path: '.DS_Store', bytes: Buffer.from('ignored upload noise') }];
    expect(await manual()).toBe(409);
    await expect(register()(req, task)).rejects.toMatchObject({ status: 409 });
    expect(sent).toHaveLength(3);
  }
);

it.each(['studio-handoff-eight-k72', 'studyref-123456789123456789123456789123456789'])(
  'submits and verifies %s using the same freshly read package',
  async (repo) => {
    const { register, state, sent, check } = fixture();
    state.body = [taskToml(repo), ...files.slice(1)];
    const taskChecksum = normalizeUploadedTaskFiles(state.body).taskChecksum;
    const receipt = await register()(req, { ...input, taskChecksum });
    expect(sent).toHaveLength(1);
    const status = await check({ taskChecksum, proofId: receipt.proofId });
    expect(status).toMatchObject({ code: 200, body: { studioVerified: true } });
  }
);

it.each([
  'studyref-001',
  'studio-',
  'studio-demo--v1',
  'studyref-' + '9'.repeat(39),
  'studio-' + 'a'.repeat(49),
  'other',
])('refuses an unrecognized task namespace %s before proof', async (repo) => {
  const { register, state, sent } = fixture();
  state.body = [taskToml(repo), ...files.slice(1)];
  const taskChecksum = normalizeUploadedTaskFiles(state.body).taskChecksum;
  await expect(register()(req, { ...input, taskChecksum })).rejects.toMatchObject({ status: 409 });
  expect(sent).toHaveLength(0);
});

it('recovers a lost response with the same Jobs token across registrations and only passes proof parameters', async () => {
  const { register, sent, state, runs } = fixture();
  state.lose = true;
  await expect(register()(req, input)).rejects.toThrow('lost response');
  state.lose = false;
  const receipt = await register()(req, { ...input, model: 'other', taskRepo: 'other' } as typeof input);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0]).toEqual({
    job_id: 7,
    idempotency_token: expect.stringMatching(/^[a-f0-9]{64}$/) as unknown,
    job_parameters: {
      mode: 'prove_uploaded',
      task_dir: root,
      task_slug: taskSlug,
      proof_id: receipt.proofId,
      model: 'anthropic/example_cat.cap_gateway.coding_default',
    },
  });
  expect(receipt).toEqual({ run: 100, proofId: expect.stringMatching(/^proof-[a-f0-9-]+$/) as unknown, taskSlug });
  expect((await register()(req, { ...input, operationId: 'op-2' })).proofId).not.toBe(receipt.proofId);
  expect(runs.size).toBe(2);
});

it('rechecks membership and fresh caller bytes despite a matching warm cache', async () => {
  const { state, register, sent } = fixture();
  const submit = register();
  state.allowed = false;
  await expect(submit(req, input)).rejects.toMatchObject({ status: 403 });
  state.allowed = true;
  state.user = 'other@example.invalid';
  await expect(submit(req, input)).rejects.toMatchObject({ status: 403 });
  state.user = who;
  for (const invalid of [
    { taskSlug: 'other' },
    { taskChecksum: 'a'.repeat(64) },
    { operationId: '' },
    { stagingId: '../other' },
    { taskSlug: '../foo' },
  ]) {
    await expect(submit(req, { ...input, ...invalid })).rejects.toMatchObject({
      status: expect.any(Number) as unknown,
    });
  }
  state.body = files.slice().map((f) => (f.path === 'instruction.md' ? { ...f, bytes: Buffer.from('other') } : f));
  await expect(submit(req, input)).rejects.toMatchObject({ status: 409 });
  expect(sent).toHaveLength(0);
});

it('requires an unambiguous run id', async () => {
  const { state, register } = fixture();
  state.empty = true;
  await expect(register()(req, input)).rejects.toMatchObject({ status: 502 });
});

it('checks the actual Job, caller folder, checksum and stdout on a scoped status read', async () => {
  const { register, check, state, outputs, sent } = fixture();
  await register()(req, input);
  expect(await check()).toMatchObject({ code: 200, body: { studioVerified: true, run: 100 } });
  state.reportFailure = true;
  expect(await check()).toMatchObject({
    code: 200,
    body: { studioVerified: false, proofIssue: 'passed_summary_only' },
  });
  state.reportFailure = false;
  state.wrong = true;
  expect((await check()).code).toBe(409);
  state.wrong = false;
  expect((await check({ taskChecksum: 'f'.repeat(64) })).code).toBe(409);
  expect((await check({ taskSlug: 'other' })).code).toBe(409);
  state.user = 'other@example.invalid';
  expect((await check()).code).toBe(409);
  state.user = who;
  state.body = [];
  expect((await check()).code).toBe(409);
  expect(outputs).toHaveBeenCalledTimes(2);
  expect(sent).toHaveLength(1);
});

it('finds an interrupted proof by exact caller files and dispatch identity without resubmission', async () => {
  const { services, state, sent, register } = fixture();
  state.lose = true;
  await expect(register()(req, input)).rejects.toThrow('lost response');
  const lookup = services().findStudioProof;
  expect(await lookup(req, input)).toEqual({ run: 100, proofId: sent[0].job_parameters.proof_id, taskSlug });
  expect(await lookup(req, { ...input, operationId: 'another' })).toBeNull();
  state.wrong = true;
  expect(await lookup(req, input)).toBeNull();
  expect(sent).toHaveLength(1);
});

describe('unsubmittedForStudio', () => {
  const otherDir = root.replace(stagingId, 'stg-' + 'b'.repeat(24));
  const otherProof = {
    job_id: 7,
    run_id: 99,
    job_parameters: [
      { name: 'mode', value: 'prove_uploaded' },
      { name: 'task_dir', value: otherDir },
      { name: 'task_slug', value: taskSlug },
      { name: 'proof_id', value: studioDispatch(input, otherDir, env.target).proofId },
    ],
  };
  const query = { job_id: '7', limit: '25', expand_tasks: 'true' };

  it('accepts an unrelated proof with empty Jobs defaults and a separately generated task', async () => {
    const { services, ref, listRuns, sent } = fixture('studyref-123');
    const { unsubmittedForStudio } = services();
    const proof = {
      ...otherProof,
      job_parameters: otherProof.job_parameters.map((p) => ({ ...p, default: '' })),
    };
    const generated = {
      job_id: 7,
      run_id: 98,
      job_parameters: [
        { name: 'mode', value: '', default: '' },
        { name: 'gen_id', value: 'gen-example-12345678', default: '' },
        { name: 'task_dir', value: '', default: '' },
        { name: 'task_slug', value: taskSlug, default: '' },
        { name: 'proof_id', value: '', default: '' },
      ],
    };
    listRuns.mockReturnValueOnce({ runs: [proof, generated] });
    expect(await unsubmittedForStudio(req, ref)).toBe(true);
    for (const change of [
      { name: 'gen_id', value: '' },
      { name: 'task_dir', value: otherDir },
    ]) {
      const job_parameters = generated.job_parameters.map((p) => (p.name === change.name ? { ...p, ...change } : p));
      listRuns.mockReturnValueOnce({ runs: [{ ...generated, job_parameters }] });
      expect(await unsubmittedForStudio(req, ref), change.name).toBe(false);
    }
    expect(listRuns).toHaveBeenCalledTimes(3);
    expect(sent).toHaveLength(0);
  });

  it('confirms an unobservable package is unsubmitted only after checking the caller, bytes and Jobs', async () => {
    const { services, ref, listRuns, state, sent, outputs } = mappedFixture('studio-example', 'always missing');
    const { unsubmittedForStudio } = services();
    state.allowed = false;
    expect(await unsubmittedForStudio(req, ref)).toBe(false);
    state.allowed = true;
    state.user = 'other@example.invalid';
    expect(await unsubmittedForStudio(req, ref)).toBe(false);
    state.user = who;
    expect(await unsubmittedForStudio(req, { ...ref, taskSlug: 'other' })).toBe(false);
    expect(await unsubmittedForStudio(req, { ...ref, taskChecksum: 'f'.repeat(64) })).toBe(false);
    const saved = state.body;
    state.body = saved.map((f) => (f.path === 'instruction.md' ? { ...f, bytes: Buffer.from('changed') } : f));
    expect(await unsubmittedForStudio(req, ref)).toBe(false);
    expect(listRuns).not.toHaveBeenCalled();
    state.body = saved;
    expect(await unsubmittedForStudio(req, ref)).toBe(true);
    expect(listRuns.mock.calls).toEqual([[query]]);
    expect(outputs).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it.each(['manual', 'Studio'])('finds a prior %s proof after a lost response without retrying', async (route) => {
    const { state, manual, services, ref, listRuns, sent, outputs } = mappedFixture('studyref-123', 'conditional');
    state.lose = true;
    if (route === 'manual') expect(await manual()).toBe(502);
    else await expect(services().proveForStudio(req, { ...input, ...ref })).rejects.toThrow('lost response');
    state.lose = false;
    listRuns.mockReturnValueOnce({ runs: [otherProof], next_page_token: 'older' });
    expect(await services().unsubmittedForStudio(req, ref)).toBe(false);
    expect(listRuns.mock.calls).toEqual([[query], [{ ...query, page_token: 'older' }]]);
    expect(sent).toHaveLength(1);
    expect(outputs).not.toHaveBeenCalled();
  });

  it('checks the staging folder even when a prior proof has a different slug and proof ID', async () => {
    const { services, ref, listRuns } = mappedFixture('studio-example', 'always missing');
    const job_parameters = [
      { name: 'mode', default: 'prove_uploaded' },
      { name: 'task_dir', default: root },
      { name: 'task_slug', default: 'other' },
      { name: 'proof_id', default: studioDispatch({ ...input, taskSlug: 'other' }, root, env.target).proofId },
    ];
    listRuns.mockReturnValueOnce({ runs: [otherProof, { job_id: 7, run_id: 98, job_parameters }] });
    expect(await services().unsubmittedForStudio(req, ref)).toBe(false);
    expect(listRuns).toHaveBeenCalledOnce();
  });

  it.each([false, true])('requires complete history by page four (more pages remaining = %s)', async (more) => {
    const { services, ref, listRuns, sent } = fixture('studio-example');
    const defaults = otherProof.job_parameters.map(({ name, value }) => ({ name, default: value }));
    for (let page = 1; page <= 4; page++) {
      listRuns.mockReturnValueOnce({
        runs: [
          { ...otherProof, run_id: 100 - page, job_parameters: page === 4 ? defaults : otherProof.job_parameters },
        ],
        ...((page < 4 || more) && { next_page_token: String(page + 1) }),
      });
    }
    expect(await services().unsubmittedForStudio(req, ref)).toBe(!more);
    expect(listRuns.mock.calls).toEqual([
      [query],
      [{ ...query, page_token: '2' }],
      [{ ...query, page_token: '3' }],
      [{ ...query, page_token: '4' }],
    ]);
    expect(sent).toHaveLength(0);
  });

  it('cannot establish absence from unavailable, malformed or partial Jobs history', async () => {
    const { services, ref, listRuns, sent } = fixture('studyref-123');
    const { unsubmittedForStudio } = services();
    for (const listing of [
      {},
      { runs: {} },
      { runs: [null] },
      { runs: [], has_more: true },
      { runs: [], next_page_token: 42 },
      { runs: [{ ...otherProof, next_page_token: 'partial' }] },
      { runs: [{ ...otherProof, job_id: 8 }] },
      { runs: [{ ...otherProof, job_parameters: undefined }] },
    ]) {
      listRuns.mockReturnValueOnce(listing);
      expect(await unsubmittedForStudio(req, ref), JSON.stringify(listing)).toBe(false);
    }
    listRuns.mockReturnValueOnce({ runs: [otherProof], next_page_token: 'older' }).mockImplementationOnce(() => {
      throw new Error('Jobs unavailable');
    });
    expect(await unsubmittedForStudio(req, ref)).toBe(false);
    expect(listRuns).toHaveBeenLastCalledWith({ ...query, page_token: 'older' });
    expect(sent).toHaveLength(0);
  });

  it.each(otherProof.job_parameters)('requires one unambiguous string for $name on prior proofs', async (param) => {
    const { services, ref, listRuns, sent } = fixture('studio-example');
    const { unsubmittedForStudio } = services();
    const rest = otherProof.job_parameters.filter((p) => p.name !== param.name);
    for (const [issue, job_parameters] of Object.entries({
      missing: rest,
      duplicate: [...rest, param, param],
      numeric: [...rest, { ...param, value: 42 }],
      empty: [...rest, { ...param, value: '' }],
      conflicting: [...rest, { ...param, default: 'different' }],
    })) {
      listRuns.mockReturnValueOnce({ runs: [{ ...otherProof, job_parameters }] });
      expect.soft(await unsubmittedForStudio(req, ref), issue).toBe(false);
    }
    expect(sent).toHaveLength(0);
  });
});

const jobStatus = (state: string, code: string | null) => ({
  state,
  termination_details: { code },
});
const failedTask = {
  task_key: 'generate_and_prove',
  run_id: 101,
  status: jobStatus('TERMINATED', 'FAILED'),
};

async function failedFixture(repo = 'studio-sample') {
  const f = fixture(repo);
  const taskChecksum = normalizeUploadedTaskFiles(f.state.body).taskChecksum;
  const task = { ...input, taskChecksum };
  const proof = await f.register()(req, task);
  const receipt = { stagingId, taskChecksum, ...proof };
  const logs = `proof_id=${proof.proofId} task_slug=example status=failed_proof proof_passed=False advisories=0`;
  f.state.run = {
    status: jobStatus('INTERNAL_ERROR', 'FAILED'),
    tasks: [failedTask],
  };
  f.state.output = { logs, error: 'proof failed for example' };
  const { checkFailedStudioProof } = f.services();
  return { ...f, receipt, logs, checkFailedStudioProof };
}

it('identifies a sole public checksum rejection without making the package editable or exposing output', async () => {
  const { receipt, logs, checkFailedStudioProof, state, services, check } = await failedFixture();
  const { inspectStudioProof } = services();
  const marker = logs.replace('failed_proof', 'rejected_integrity');
  const error =
    'RuntimeError: benchmark run failed (status=rejected_integrity) for example (' +
    receipt.proofId +
    '): presence of tests/verify.sh, tests/run_tests.py triggers the from-session template check ' +
    '(rename those files if this is a standard hand-built task, or match the from-session template); ' +
    'task.toml: potential secret detected (Hex High Entropy String)';
  state.output = { logs: marker + '\n', error };
  expect(await inspectStudioProof(req, receipt)).toBe('checksum');
  expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  const view = await check({ taskChecksum: receipt.taskChecksum });
  expect(view.body).toMatchObject({
    studioCorrectable: false,
    studioVerified: false,
    generateSummary: { status: 'rejected_integrity' },
  });
  expect(JSON.stringify(view.body)).not.toContain('task.toml');
  for (const changed of [
    { logs: marker + '\n' + marker },
    { logs: marker.replace('example', 'other') },
    { logs_truncated: true },
    { error: error + '; other finding' },
    { error: error.replace(receipt.proofId, 'other') },
    { error: '' },
  ]) {
    state.output = { logs: marker, error, ...changed };
    expect(await inspectStudioProof(req, receipt)).not.toBe('checksum');
    expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  }
});

it('allows correction from the exact failed task even when the parent reports INTERNAL_ERROR', async () => {
  const { receipt, logs, checkFailedStudioProof, state, outputs, sent, check } = await failedFixture();
  expect(await check({ taskChecksum: receipt.taskChecksum })).toMatchObject({
    code: 200,
    body: {
      state: 'INTERNAL_ERROR',
      studioVerified: false,
      studioCorrectable: true,
      generateSummary: { status: 'failed_proof', proofPassed: false },
    },
  });
  expect(outputs.mock.calls).toEqual([['101']]);
  expect(await checkFailedStudioProof(req, receipt)).toBe(true);
  state.run.status = jobStatus('TERMINATED', 'FAILED');
  state.output.logs = logs.replace('failed_proof', 'failed_lint');
  expect(await checkFailedStudioProof(req, receipt)).toBe(true);
  expect(outputs.mock.calls).toEqual([['101'], ['101'], ['101']]);
  expect(sent).toHaveLength(1);
});

it('recognizes the Jobs 2.2 execution error only with matching child failure and complete proof evidence', async () => {
  const { receipt, check, checkFailedStudioProof, state } = await failedFixture();
  const status = jobStatus('TERMINATED', 'RUN_EXECUTION_ERROR');
  state.run = { status, tasks: [{ ...failedTask, status }] };
  expect(await check({ taskChecksum: receipt.taskChecksum })).toMatchObject({
    code: 200,
    body: {
      result: 'RUN_EXECUTION_ERROR',
      generateSummary: { status: 'failed_proof', proofPassed: false },
    },
  });
  expect(await checkFailedStudioProof(req, receipt)).toBe(true);
  state.output.logs = '';
  expect(await checkFailedStudioProof(req, receipt)).toBe(false);
});

it.each(['TERMINATED', 'INTERNAL_ERROR'])('exposes only structured Studio failure details for %s', async (phase) => {
  const { receipt, check, state, logs } = await failedFixture();
  state.run.status = jobStatus(phase, 'FAILED');
  state.output = {
    logs,
    error:
      'proof failed for example (' +
      receipt.proofId +
      '): good: studio_incomplete sensitive-content; weak: sensitive-content',
  };
  const { code, body } = await check({ taskChecksum: receipt.taskChecksum });
  expect(code).toBe(200);
  expect(body).toMatchObject({
    studioCorrectable: true,
    studioVerified: false,
    generateSummary: {
      proofErrors: ['studio_incomplete'],
      proofPoints: { good: { status: 'fail' }, weak: { status: 'fail' } },
    },
  });
  expect(JSON.stringify(body)).not.toContain('sensitive-content');
});

it('refuses mismatched, incomplete or ambiguous run and task evidence before reading stdout', async () => {
  const { receipt, checkFailedStudioProof, state, outputs, sent } = await failedFixture('studyref-12345');
  const original = state.run;
  for (const change of [
    { run_id: 102 },
    { job_id: 8 },
    { job_id: 9 },
    { status: jobStatus('RUNNING', 'FAILED') },
    { status: jobStatus('TERMINATED', 'SUCCESS') },
    { status: jobStatus('INTERNAL_ERROR', null) },
    { status: jobStatus('TERMINATED', 'RUN_EXECUTION_ERROR') },
    { next_page_token: 'more' },
    { tasks: [] },
    { tasks: [failedTask, failedTask] },
    { tasks: [{ ...failedTask, task_key: 'other' }] },
    { tasks: [{ ...failedTask, run_id: -1 }] },
    { tasks: [{ ...failedTask, status: undefined }] },
    { tasks: [{ ...failedTask, status: jobStatus('TERMINATED', 'SUCCESS') }] },
    { tasks: [{ ...failedTask, status: jobStatus('RUNNING', 'FAILED') }] },
  ]) {
    state.run = { ...original, ...change };
    expect(await checkFailedStudioProof(req, receipt), JSON.stringify(change)).toBe(false);
  }
  state.run = original;
  state.run.job_parameters = [
    { name: 'proof_id', value: 'other' },
    ...Object.entries(sent[0].job_parameters).map(([name, value]) => ({
      name,
      value,
    })),
  ];
  expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  for (const key of ['mode', 'proof_id', 'task_slug', 'task_dir']) {
    const params = { ...sent[0].job_parameters, [key]: 'other' };
    state.run.job_parameters = Object.entries(params).map(([name, value]) => ({
      name,
      value,
    }));
    expect(await checkFailedStudioProof(req, receipt), key).toBe(false);
  }
  expect(outputs).not.toHaveBeenCalled();
});

it('requires a single complete failed proof or lint marker on stdout', async () => {
  const { receipt, logs, checkFailedStudioProof, state } = await failedFixture();
  const pass = logs.replace('failed_proof proof_passed=False', 'passed proof_passed=True');
  for (const output of [
    { logs: pass },
    { logs: logs.replace('False', 'True') },
    { logs: logs.replace('failed_proof', 'failed_generation') },
    { logs: logs.replace(receipt.proofId, 'proof-other') },
    { logs: logs.replace('example', 'other') },
    { logs: logs.replace('proof_id=', 'gen_id=') },
    { logs: logs.slice(0, -1) },
    { logs: logs + '\n' + logs },
    { logs: pass + '\n' + logs },
    { logs: 'quoted ' + logs },
    { logs: 'quoted ' + pass + '\n' + logs },
    { logs, logs_truncated: true },
    { logs: '', error: logs },
  ]) {
    state.output = output;
    expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  }
});

it('rechecks authorization, identity, receipt and staged bytes before permitting a correction', async () => {
  const { state, receipt, checkFailedStudioProof, outputs } = await failedFixture();
  state.allowed = false;
  expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  state.allowed = true;
  state.readable = false;
  expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  state.readable = true;
  state.user = 'other@example.invalid';
  expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  state.user = who;
  for (const change of [
    { run: 0 },
    { run: 102 },
    { taskChecksum: 'f'.repeat(64) },
    { taskSlug: 'other' },
    { stagingId: 'stg-' + 'b'.repeat(24) },
    { proofId: 'invalid' },
  ]) {
    expect(await checkFailedStudioProof(req, { ...receipt, ...change })).toBe(false);
  }
  state.body = state.body.map((f) => (f.path === 'instruction.md' ? { ...f, bytes: Buffer.from('new') } : f));
  expect(await checkFailedStudioProof(req, receipt)).toBe(false);
  expect(outputs).not.toHaveBeenCalled();
});

it.each(['study-' + 'a'.repeat(32), 'studio-sample'])(
  'rejects a valid legacy operation proof for %s even with matching files and failed stdout',
  async (repo) => {
    const { receipt, logs, state, sent, checkFailedStudioProof, outputs, check } = await failedFixture(repo);
    const { proofId } = studioDispatch({ ...input, ...receipt }, root, env.target);
    sent[0].job_parameters.proof_id = proofId;
    state.output.logs = logs.replace(receipt.proofId, proofId);
    expect(await checkFailedStudioProof(req, { ...receipt, proofId })).toBe(false);
    expect(outputs).not.toHaveBeenCalled();
    expect((await check({ taskChecksum: receipt.taskChecksum, proofId })).code).toBe(200);
  }
);
