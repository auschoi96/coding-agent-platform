import type { Application, Request, Response } from 'express';
import { it, expect, vi } from 'vitest';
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
  workspaceUrl: 'https://example.invalid',
};
const stagingId = 'stg-' + 'a'.repeat(24);
const root = '/Volumes/example_cat/cap_evals/upload_inbox/_tasks_staging/' + stagingUserHashOf(who) + '/' + stagingId;
const taskSlug = 'example';
const files = [
  { path: 'task.toml', bytes: Buffer.from('[task]\nname = "study-' + 'a'.repeat(32) + '/example"\n') },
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
function fixture(repo?: string) {
  let obo = false;
  const initial = repo
    ? [{ path: 'task.toml', bytes: Buffer.from('[task]\nname = "' + repo + '/example"\n') }, ...files.slice(1)]
    : files;
  const state = {
    user: who,
    allowed: true,
    body: initial,
    lose: false,
    empty: false,
    wrong: false,
    reportFailure: false,
    readable: true,
    run: {} as Record<string, unknown>,
    output: {} as Record<string, unknown>,
  };
  const sent: Dispatch[] = [];
  const runs = new Map<string, number>();
  const outputs = vi.fn();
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
      if (path.endsWith('/run-now')) {
        sent.push(payload);
        if (!runs.has(payload.idempotency_token)) runs.set(payload.idempotency_token, 100 + runs.size);
        if (state.lose) throw new Error('lost response');
        return state.empty ? {} : { run_id: runs.get(payload.idempotency_token) };
      }
      if (path.endsWith('/runs/list')) {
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
      }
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
  return { register, check, sent, runs, state, outputs, services, manual };
}
const req = {} as Request;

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
    state.body = [
      { path: 'task.toml', bytes: Buffer.from('[task]\nname = "' + repo + '/example"\n') },
      ...files.slice(1),
    ];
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
  state.body = [
    { path: 'task.toml', bytes: Buffer.from('[task]\nname = "' + repo + '/example"\n') },
    ...files.slice(1),
  ];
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
