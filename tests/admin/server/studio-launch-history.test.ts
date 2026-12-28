import { createHash } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { readEnvironmentIssue, readGraderCheck, registerStudioLaunchHistory } from '@app/server/studio-launch-history';
import {
  computeStudyLockDigest,
  computeValueCardDigest,
  validateArmsPlan,
  validateClaimsMatrix,
} from '@app/server/studies';
import {
  buildJobParameters,
  buildKnownAnswerParamsSummary,
  buildParamsSummary,
  computeKnownAnswerParamsSha256,
  computeParamsSha256,
  EXPECTED_BROKER_JOB_NAMES,
  type ReaderCheck,
} from '@app/server/actions/broker';
import { runSqlStatement, type ApiCall, type SqlRunner } from '@app/server/install-record';
import { EXPLICIT_COMPONENTS, type LaunchEvalRunInput } from '@app/shared/action-types';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { studioLaunchHistory, type StudioLaunchRecord } from '@app/shared/studio-launch-history';
import type { StudyArmsPlan } from '@app/shared/study-types';
import { pilotJobParameter } from '@app/shared/study-calibration';
import { protectedMatrix } from './protected-reader-fixture';

it('only reports one complete negative environment marker from the expected parent', () => {
  const marker = 'CAP_STUDY_ENVIRONMENT_V1 42 mcp';
  expect(readEnvironmentIssue('ignored\n' + marker + '\r\n', '42')).toBe('mcp');
  for (const text of [
    marker,
    marker + '\n' + marker + '\n',
    marker + ' private\n',
    marker.replace('42', '43') + '\n',
    marker.replace('mcp', 'verified') + '\n',
  ]) {
    expect(readEnvironmentIssue(text, '42')).toBeUndefined();
  }
});

const env = {
  catalog: 'demo',
  warehouse: '123',
  target: 'prod',
  probeAppId: 'probe',
  kitFolder: 'kit',
  workspaceUrl: 'https://example.invalid',
  workspaceId: '456',
  evalAppId: 'runner',
};
const user = 'admin@example.com';
it('exports only a bounded known-answer precheck for the exact Job run and suite', () => {
  const review = { state: 'eligible', tested: 14, falsePasses: 0, upper: 0.232, references: 7 };
  const data = {
    job_run_id: 52,
    suite: 'suites/demo.yaml',
    suite_digest: '8'.repeat(64),
    known_bad: 14,
    known_good: 7,
    fp: 0,
    dry_run: false,
    calibration_precheck_v1: review,
    cases: [{ error: 'private' }],
  };
  const check = (patch: object) =>
    readGraderCheck('earlier\n' + JSON.stringify({ ...data, ...patch }) + '\n', '52', data.suite);
  expect(check({})).toEqual({ ...review, suiteDigest: data.suite_digest });
  for (const patch of [
    { suite_digest: undefined },
    { suite_digest: 'different' },
    { job_run_id: 53 },
    { suite: 'other' },
    { dry_run: true },
    { fp: 1 },
    { known_bad: 5 },
    { calibration_precheck_v1: { ...review, upper: 0.35 } },
    { calibration_precheck_v1: { ...review, extra: 'private' } },
    { known_bad: 5, calibration_precheck_v1: { ...review, tested: 5 } },
  ])
    expect(check(patch)).toBeUndefined();
  expect(readGraderCheck(JSON.stringify(data) + '\nextra', '52', data.suite)).toBeUndefined();
});
const id = 'study-1';
const suite = 'envs/prod/suites/example.yaml';
const card = {
  claims: [
    {
      claim_id: 'correctness',
      claim_text: 'Repairs pass independent tests.',
      estimand: 'fixed_suite' as const,
      pre_registered_claim: 'baseline' as const,
      ground_truth_source: 'independent_test_suite' as const,
      ground_truth_ref: 'tests',
      falsifier_rule: 'Any failing test.',
      sequence_order: 1,
    },
  ],
};
const calibrationArms = [
  { name: 'aa-null', variant: 'cal:aa-null' },
  { name: 'known-bad', variant: 'cal:known-bad' },
];
const plan = {
  job_key: 'cap_harbor_regression' as const,
  attempts: 3,
  n_concurrent: 2,
  arms: [{ name: 'current' }],
  baseline_only: true as const,
};
const sealed = {
  value_card_digest: computeValueCardDigest(card),
  claims_matrix: validateClaimsMatrix(
    {
      suite_name: suite,
      rows: Array.from({ length: 14 }, (_, i) => ({
        claim_id: 'correctness',
        task_slug: 'repair-' + i,
        origin: 'uploaded',
        work_type: 'repair',
        claims_covered: ['correctness'],
        prompt_goal: 'Repair the example.',
        gating_reward_rule: 'All tests pass.',
        report_only_metrics: [],
      })),
    },
    new Set(['correctness'])
  ),
  metrics: [],
  environment: { mode: 'default_ubuntu' as const },
  arms_plan: plan,
};
const lock = computeStudyLockDigest(sealed);
const identity = {
  study_id: id,
  study_revision: 2,
  study_lock_digest: lock,
  value_card_digest: sealed.value_card_digest,
};
const spec = [
  id,
  '2',
  'study_locked',
  '8',
  user,
  '',
  '{}',
  '',
  JSON.stringify(card),
  sealed.value_card_digest,
  '',
  '',
  '[]',
  JSON.stringify(sealed.claims_matrix),
  JSON.stringify(sealed.environment),
  JSON.stringify(plan),
  lock,
  '',
  '',
  '',
];

function launch(
  kind: StudioLaunchRecord['kind'] = 'measurement',
  outcome = 'succeeded',
  run = '99',
  overrides?: Partial<LaunchEvalRunInput>,
  estimate: number | null = 1,
  allowSyntheticNames?: true,
  restrictedSandbox?: true,
  controlledQuery?: true
) {
  const known = kind === 'known_answer';
  const key: keyof typeof EXPECTED_BROKER_JOB_NAMES = known ? 'cap_known_answer' : (overrides?.job_key ?? plan.job_key);
  const check = { ...identity, suite, job_key: 'cap_known_answer' as const };
  const evaluation: LaunchEvalRunInput = {
    ...identity,
    job_key: plan.job_key,
    suite,
    n_concurrent: plan.n_concurrent,
    ...(kind === 'calibration'
      ? { study_run_kind: kind, calibration_mode: true, attempts: 5, arms: calibrationArms }
      : { study_run_kind: 'measurement', attempts: plan.attempts, arms: [] }),
    ...overrides,
  };
  const summary = known
    ? buildKnownAnswerParamsSummary(check).summary
    : buildParamsSummary(evaluation, estimate, allowSyntheticNames, restrictedSandbox, controlledQuery).summary;
  const prefix = [
    'a' + run,
    '123',
    known ? 'launch_known_answer' : 'launch_eval_run',
    key + ':42',
    known
      ? computeKnownAnswerParamsSha256(check)
      : computeParamsSha256(evaluation, estimate, allowSyntheticNames, restrictedSandbox, controlledQuery),
    summary,
  ];
  const rows = [[...prefix, 'started', '', '']];
  if (outcome) rows.push([...prefix, outcome, run, '']);
  const params: Record<string, string> = known
    ? { suite, dry_run: 'false', check_id: '', suite_digest: '' }
    : { ...identity, suite, study_revision: '2', study_run_kind: kind, measurement_group: '' };
  if (kind === 'calibration') {
    params.attempts = String(evaluation.attempts);
    params.n_concurrent = String(evaluation.n_concurrent);
    params.arms = JSON.stringify(evaluation.arms);
  }
  if (overrides) Object.assign(params, buildJobParameters(evaluation));
  return { rows, params, key, run, estimate };
}

function request(
  item = launch(),
  options: {
    member?: boolean;
    actor?: string;
    other?: ReturnType<typeof launch>;
    access?: SqlRunner;
    startTime?: number;
    usage?: () => Promise<string[][]>;
    deniedTable?: 'specs' | 'actions';
    expired?: boolean;
    runAs?: string;
    specs?: string[][];
    life?: string;
    result?: string | null;
    runId?: string;
    limit?: number;
    study?: string;
    tasks?: unknown;
    output?: () => Promise<unknown>;
  } = {}
) {
  let handler!: (req: Request, res: Response) => Promise<void>;
  const app: Partial<Application> = {};
  Object.defineProperty(app, 'get', {
    value: (route: string, fn: typeof handler) => {
      expect(route).toBe('/api/cc/studies/:id/launch-history');
      handler = fn;
    },
  });
  let inUser = false;
  const tables: string[] = [];
  const usageReads: { inUser: boolean; statement: string; args: Record<string, string> }[] = [];
  const oboRunSql: SqlRunner = (statement, args) => {
    expect(statement).toMatch(/^SELECT /);
    if ([statement, ...Object.values(args ?? {})].some((v) => v.includes('cap_obs.gateway_requests'))) {
      usageReads.push({ inUser, statement, args: args ?? {} });
      expect(inUser).toBe(true);
      return options.usage?.() ?? Promise.resolve([]);
    }
    expect(inUser).toBe(true);
    if (args?.specs || args?.actions) tables.push(args.specs ?? args.actions);
    else if (options.access) return options.access(statement, args);
    if (statement === 'SELECT current_user()') return Promise.resolve([[options.actor ?? user]]);
    if (statement.includes('is_account_group_member')) return Promise.resolve([[String(options.member ?? true)]]);
    if (options.expired) return Promise.reject(Object.assign(new Error('private error'), { statusCode: 401 }));
    if (options.deniedTable && args?.[options.deniedTable])
      return Promise.reject(new Error('[INSUFFICIENT_PERMISSIONS] private details'));
    if (args?.specs) return Promise.resolve(options.specs ?? [spec]);
    expect(args).toMatchObject({
      user,
      study: 'study=' + id,
      revision: 'study_rev=2',
      actions: 'demo.cap_obs.app_actions_v1',
    });
    expect(statement).toContain('clicked_by = current_user()');
    const rows = [...item.rows, ...(options.other?.rows ?? [])];
    return Promise.resolve(
      rows.map((row) => [...row, String(options.limit ?? rows.length), item.estimate?.toFixed(2) ?? 'unknown'])
    );
  };
  const spApiCall = vi.fn<ApiCall>((method, path, args) => {
    expect(inUser).toBe(false);
    expect(method).toBe('GET');
    if (path === '/api/2.2/jobs/get') {
      const other =
        args?.job_id === '43' && options.other?.rows[0][3] === options.other?.key + ':43' ? options.other : undefined;
      expect(args).toEqual({ job_id: other ? '43' : '42' });
      return Promise.resolve({
        job_id: other ? 43 : 42,
        settings: {
          name: EXPECTED_BROKER_JOB_NAMES[(other ?? item).key],
          run_as: { service_principal_name: options.runAs ?? 'runner' },
        },
      });
    }
    if (path === '/api/2.2/jobs/runs/get-output' && options.output) return options.output();
    expect(path).toBe('/api/2.2/jobs/runs/get');
    const selected = options.other && args?.run_id === options.other.run ? options.other : item;
    const defaults: Record<string, string> =
      selected.key === 'cap_harbor_codex'
        ? { model: 'openai/demo.cap_gateway.coding_codex', reasoning_effort: 'medium' }
        : { model: 'anthropic/demo.cap_gateway.coding_default' };
    expect(args).toEqual({ run_id: selected.run });
    return Promise.resolve({
      job_id: selected.rows[0][3] === selected.key + ':43' ? 43 : 42,
      run_id: options.runId ?? selected.run,
      start_time: options.startTime,
      tasks: options.tasks,
      job_parameters: Object.keys({ ...defaults, ...selected.params }).map((name) => ({
        name,
        value: selected.params[name],
        default: defaults[name],
      })),
      state: {
        life_cycle_state: options.life ?? 'TERMINATED',
        ...(options.result === null ? {} : { result_state: options.result ?? 'SUCCESS' }),
      },
    });
  });
  registerStudioLaunchHistory(
    app as Application,
    async (_req, fn) => {
      inUser = true;
      try {
        return await fn();
      } finally {
        inUser = false;
      }
    },
    env,
    { oboRunSql, spApiCall }
  );
  let status = 200;
  let body: unknown;
  const response: Partial<Response> = {};
  response.setHeader = vi.fn().mockReturnValue(response);
  response.status = vi.fn().mockImplementation((code: number) => {
    status = code;
    return response;
  });
  response.json = vi.fn().mockImplementation((value: unknown) => {
    body = value;
    return response;
  });
  const req: Partial<Request> = { params: { id: options.study ?? id }, query: { run_id: '1234567' } };
  return handler(req as Request, response as Response).then(() => {
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    return { status, body, spApiCall, usageReads, tables };
  });
}

describe('Recover Studio launches from the signed-in user’s action history', () => {
  it('starts both access checks together and keeps identity failure precedence with no protected reads', async () => {
    let finish!: (rows: string[][]) => void;
    const identity = new Promise<string[][]>((resolve) => {
      finish = resolve;
    });
    const access = vi.fn<SqlRunner>((statement) =>
      statement === 'SELECT current_user()' ? identity : Promise.resolve([['false']])
    );
    const pending = request(launch(), { access });
    await new Promise<void>((done) => setImmediate(done));
    expect(access).toHaveBeenCalledTimes(2);
    expect(access).toHaveBeenCalledWith(expect.stringContaining('is_account_group_member'), {
      group: 'cap-approvers-456-prod',
    });
    finish([['']]);
    const denied = await pending;
    expect(denied.status).toBe(401);
    expect(denied.tables).toEqual([]);
    expect(denied.spApiCall).not.toHaveBeenCalled();
    const reader = await request(launch(), { member: false });
    expect(reader.status).toBe(403);
    expect(reader.tables).toEqual([]);
    expect(reader.spApiCall).not.toHaveBeenCalled();
  });

  it('shares a Job lookup within one request but verifies every run and rechecks the Job on refresh', async () => {
    const item = launch('calibration', 'succeeded', '98');
    const other = launch();
    const result = await request(item, { other });
    expect(result.body).toHaveProperty('launches', [
      { kind: 'calibration', status: 'succeeded', runId: '98' },
      { kind: 'measurement', status: 'succeeded', runId: '99' },
    ]);
    expect(result.spApiCall.mock.calls.map(([, , args]) => args)).toEqual([
      { job_id: '42' },
      { run_id: '98' },
      { run_id: '99' },
    ]);
    const changed = await request(item, { other, runAs: 'different' });
    expect(changed.status).toBe(503);
    expect(changed.spApiCall).toHaveBeenCalledTimes(1);
    other.params.study_revision = '1';
    expect((await request(item, { other })).status).toBe(503);
  });

  const live = {
    life: 'RUNNING',
    result: '',
    tasks: [{ task_key: 'known_answer_check', run_id: 101 }],
  };
  const line = (done: number, total = 42, parent = 99) =>
    'CAP_KNOWN_ANSWER_PROGRESS_V1 ' + parent + ' ' + done + ' ' + total + '\n';
  const valid = {
    metadata: { job_id: 42, job_run_id: 99, run_id: 101 },
    logs_truncated: false,
    logs: 'private output\n' + line(0) + line(1) + 'other output\n' + line(2),
  };
  const inFlight = { kind: 'known_answer', status: 'running', runId: '99' };
  it('reads only a bound active grader task and exposes counts without logs, even at the final marker', async () => {
    for (const completed of [0, 2, 42]) {
      const logs = completed === 2 ? valid.logs : Array.from({ length: completed + 1 }, (_, i) => line(i)).join('');
      const result = await request(launch('known_answer'), {
        ...live,
        output: () => Promise.resolve({ ...valid, logs }),
      });
      expect(result.status).toBe(200);
      expect(result.spApiCall).toHaveBeenCalledTimes(3);
      expect(result.spApiCall).toHaveBeenLastCalledWith('GET', '/api/2.2/jobs/runs/get-output', { run_id: '101' });
      expect(result.body).toEqual({
        studyId: id,
        revision: 2,
        valueCardDigest: identity.value_card_digest,
        studyLockDigest: lock,
        launches: [{ ...inFlight, progress: { completed, total: 42 } }],
      });
    }
  });

  it('keeps the Job running without guessed counts on incomplete or unrelated output', async () => {
    for (const response of [
      { logs: '' },
      { logs: 'harbor exit 0 after 3s' },
      { logs: 'quoted ' + line(0) },
      { logs: line(0).trim() },
      { logs: line(0, 0) },
      { logs: line(0, 1201) },
      { logs: line(0, 1) + line(1, 1) + line(2, 1) },
      { logs: line(0, 42, 66) },
      { logs: line(1) },
      { logs: line(0) + line(2) },
      { logs: line(0) + line(0) },
      { logs: line(0) + line(1, 99) },
      { logs: valid.logs + 'CAP_KNOWN_ANSWER_PROGRESS_V1 missing\n' },
      { logs: valid.logs + 'X'.repeat(1024 * 1024) },
      { logs_truncated: true },
      { metadata: { ...valid.metadata, job_id: 23 } },
      { metadata: { ...valid.metadata, job_run_id: 123 } },
      { metadata: { ...valid.metadata, run_id: 77 } },
    ]) {
      const result = await request(launch('known_answer'), {
        ...live,
        output: () => Promise.resolve({ ...valid, ...response }),
      });
      expect(result.status).toBe(200);
      expect(result.body).toHaveProperty('launches', [inFlight]);
    }
    const denied = await request(launch('known_answer'), {
      ...live,
      output: () => Promise.reject(new Error('Private failure')),
    });
    expect(denied.body).toHaveProperty('launches', [inFlight]);
    expect(JSON.stringify(denied.body)).not.toContain('Private');
  });

  it('does not wait indefinitely for optional progress', async () => {
    vi.useFakeTimers();
    try {
      const read = request(launch('known_answer'), { ...live, output: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(3100);
      expect((await read).body).toHaveProperty('launches', [inFlight]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not read output before validating the exact known answer Job, parent run, task and parameters', async () => {
    const wrong = launch('known_answer');
    wrong.params.suite = 'suites/other.yaml';
    for (const result of [
      await request(wrong, live),
      await request(launch('known_answer'), { ...live, member: false }),
      await request(launch('known_answer'), { ...live, runId: '123' }),
      await request(launch('known_answer'), { ...live, runAs: 'other' }),
      await request(launch('known_answer'), { ...live, life: 'TERMINATED', result: 'SUCCESS' }),
      await request(launch('known_answer'), { ...live, tasks: [...live.tasks, ...live.tasks] }),
      await request(launch('known_answer'), { ...live, tasks: [{ task_key: 'other', run_id: 101 }] }),
      await request(launch('known_answer'), { ...live, tasks: [{ task_key: 'known_answer_check', run_id: 99 }] }),
      await request(launch('calibration'), live),
      await request(launch('measurement'), live),
    ]) {
      expect(result.spApiCall.mock.calls.some(([, url]) => url.endsWith('/get-output'))).toBe(false);
    }
  });

  it.each(['known_answer', 'calibration', 'measurement'] as const)(
    'checks the actual %s run before reporting completion',
    async (kind) => {
      const { status, body, spApiCall } = await request(launch(kind));
      expect(status).toBe(200);
      expect(body).toEqual({
        studyId: id,
        revision: 2,
        studyLockDigest: lock,
        valueCardDigest: identity.value_card_digest,
        launches: [{ kind, status: 'succeeded', runId: '99' }],
      });
      expect(spApiCall).toHaveBeenCalledTimes(2);
    }
  );
  it('distinguishes jobs that are active or failed from successful dispatch', async () => {
    expect((await request(launch(), { life: 'RUNNING', result: '' })).body).toMatchObject({
      launches: [{ status: 'running' }],
    });
    expect((await request(launch(), { result: 'FAILED' })).body).toMatchObject({ launches: [{ status: 'failed' }] });
    for (const life of ['INTERNAL_ERROR', 'SKIPPED', 'TERMINATED']) {
      expect((await request(launch(), { life, result: null })).body).toMatchObject({
        launches: [{ status: 'failed' }],
      });
    }
  });
  it.each([
    ['', 'pending'],
    ['failed', 'unknown'],
    ['partial', 'partial'],
    ['refused', 'absent'],
  ])('does not guess a run id for an unresolved or refused dispatch (%s)', async (outcome, status) => {
    const item = launch('measurement', outcome === 'partial' ? 'failed' : outcome);
    if (outcome === 'partial') item.rows[1][8] = 'PARTIAL_GROUP_LAUNCH';
    const result = await request(item);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ launches: status === 'absent' ? [] : [{ status, runId: null }] });
    expect(result.spApiCall).not.toHaveBeenCalled();
  });
  it('pairs a pending launch only with its own refusal without returning audit identifiers', async () => {
    const id = '12345678901234';
    const started = await request(launch('measurement', '', id));
    const refused = await request(launch('measurement', 'refused', id));
    const other = await request(launch('measurement', 'refused', id + '1'));
    const [pending] = studioLaunchHistory.parse(started.body).launches;
    expect(pending.reservation).toMatch(/^[a-f0-9]{64}$/);
    expect(studioLaunchHistory.parse(refused.body).refusedReservations).toEqual([pending.reservation]);
    expect(studioLaunchHistory.parse(other.body).refusedReservations).not.toContain(pending.reservation);
    expect(JSON.stringify([started.body, refused.body])).not.toContain('a' + id);
  });
  it('refuses ambiguous or truncated history and a mismatched study', async () => {
    const ambiguous = launch();
    ambiguous.rows.unshift(...launch('measurement', '', '98').rows);
    const drift = [...spec];
    drift[16] = 'd'.repeat(64);
    for (const result of [
      await request(ambiguous),
      await request(launch(), { limit: 12 }),
      await request(launch(), { specs: [spec, spec] }),
      await request(launch(), { specs: [drift] }),
    ]) {
      expect(result.status).toBe(503);
      expect(result.spApiCall).not.toHaveBeenCalled();
    }
  });
  it('does not expose unverified actors, targets, checks or stale run parameters', async () => {
    const denied = await request(launch(), { member: false });
    expect(denied.status).toBe(403);
    expect(denied.spApiCall).not.toHaveBeenCalled();
    const known = launch('known_answer');
    known.params.suite_digest = 'c'.repeat(64);
    const stale = launch();
    stale.params.study_revision = '8';
    for (const result of [
      await request(known),
      await request(stale),
      await request(launch(), { runAs: 'another' }),
      await request(launch(), { runId: '75' }),
    ]) {
      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'Could not verify recent study activity.' });
    }
  });
});

const startedAtMs = Date.now() - 3_600_000;
const lastRequestMs = startedAtMs + 600_000;
const activity = { trialIds: 17, requests: 61, errors: 2, lastRequestMs };
const task = (task_key: string, run_id: number, done = false) => ({
  task_key,
  run_id,
  state: done ? { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' } : { life_cycle_state: 'RUNNING' },
});
const deploy = task('deploy_check', 101, true);
const harbor = task('harbor', 102);
const live = { life: 'RUNNING', result: null, startTime: startedAtMs, tasks: [deploy, harbor] };
const marker = (arm: string, round = 1) => `[${arm}] [round ${round}] harbor exit 0 after 42s\n`;
const metadata = { job_id: 42, job_run_id: 99, run_id: 102 };
const noReads = (result: Awaited<ReturnType<typeof request>>) => {
  expect(result.usageReads).toEqual([]);
  expect(result.spApiCall.mock.calls.some(([, url]) => url.endsWith('/get-output'))).toBe(false);
};

describe('Live calibration in verified Studio launch history', () => {
  const running = { kind: 'calibration', status: 'running', runId: '99' };
  const basic = { jobId: '42', phase: 'running', startedAtMs, cases: 14, attempts: 5, setups: 3, concurrency: 2 };

  it.each([undefined, 'high'] as const)('checks Codex calibration effort (%s) and audit', async (effort) => {
    const arms_plan = validateArmsPlan({
      ...plan,
      arms: [],
      job_key: 'cap_harbor_codex',
      ...(effort && { reasoning_effort: effort }),
      shipped_components: 'none',
    });
    const study_lock_digest = computeStudyLockDigest({ ...sealed, arms_plan });
    const row = [...spec];
    row[15] = JSON.stringify(arms_plan);
    row[16] = study_lock_digest;
    const item = launch('calibration', 'succeeded', '99', {
      job_key: arms_plan.job_key,
      reasoning_effort: arms_plan.reasoning_effort,
      study_lock_digest,
      ...EXPLICIT_COMPONENTS,
    });
    const read = () => request(item, { ...live, specs: [row] });
    expect((await read()).body).toHaveProperty('launches', [{ ...running, calibration: basic }]);
    item.params.reasoning_effort = effort ? 'medium' : 'high';
    const drift = await read();
    expect(drift.body).toEqual({ error: 'Could not verify recent study activity.' });
    noReads(drift);
    item.params.reasoning_effort = effort ?? 'medium';
    for (const audit of item.rows) audit[4] = 'a'.repeat(64);
    expect((await read()).body).toEqual({ error: 'Could not verify recent study activity.' });
  });
  const usage = () => Promise.resolve([['17', '61', '2', String(lastRequestMs)]]);
  const fullRound = (round: number) => ['known-bad', 'current', 'aa-null'].map((name) => marker(name, round)).join('');
  const output = { metadata, logs_truncated: false, logs: fullRound(1) };
  it('preserves an expired session from the SQL client without exposing error text', async () => {
    const result = await request(launch('calibration'), { ...live, expired: true });
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: 'Could not verify recent study activity.' });
    expect(result.spApiCall).not.toHaveBeenCalled();
  });

  it('returns a permission response for required history tables without exposing their errors', async () => {
    for (const deniedTable of ['specs', 'actions'] as const) {
      const result = await request(launch('calibration'), { ...live, deniedTable });
      expect(result.status).toBe(403);
      expect(result.body).toEqual({ error: 'Could not verify recent study activity.' });
      expect(result.usageReads).toEqual([]);
      expect(result.spApiCall).not.toHaveBeenCalled();
    }
  });

  it('cancels slow optional warehouse work and returns verified status even if the transport stalls', async () => {
    const api = vi.fn<ApiCall>().mockResolvedValue({ status: { state: 'PENDING' } });
    await runSqlStatement('123', 'SELECT count(*) FROM example', {}, api, {
      waitTimeout: '5s',
      poll: false,
      cancelOnTimeout: true,
    });
    expect(api).toHaveBeenCalledExactlyOnceWith(
      'POST',
      '/api/2.0/sql/statements',
      undefined,
      expect.objectContaining({ wait_timeout: '5s', on_wait_timeout: 'CANCEL' })
    );
    vi.useFakeTimers();
    try {
      const result = request(launch('calibration'), {
        ...live,
        output: () => Promise.resolve(output),
        usage: () => new Promise(() => undefined),
      });
      await vi.advanceTimersByTimeAsync(6100);
      expect((await result).body).toHaveProperty('launches', [
        { ...running, calibration: { ...basic, roundsDone: 1 } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds Harbor output and signed-in gateway aggregates to the audited run, returning display fields only', async () => {
    const item = launch('calibration');
    item.params.model = 'private setting';
    const logs = 'private output https://example.invalid/logs\n' + fullRound(1) + fullRound(2) + marker('current', 3);
    const result = await request(item, { ...live, output: () => Promise.resolve({ ...output, logs }), usage });
    expect(result.status).toBe(200);
    expect(result.spApiCall).toHaveBeenCalledTimes(3);
    expect(result.spApiCall).toHaveBeenLastCalledWith('GET', '/api/2.2/jobs/runs/get-output', { run_id: '102' });
    expect(result.usageReads).toHaveLength(1);
    const [{ inUser, statement, args }] = result.usageReads;
    expect(inUser).toBe(true);
    expect(args).toEqual({
      usage: 'demo.cap_obs.gateway_requests',
      started: String(startedAtMs),
      tags: JSON.stringify(['job-99', 'job-99-aa-null', 'job-99-known-bad']),
    });
    expect(statement).toMatch(/count\(distinct .*cap\.run_id.*cap\.trial_id/i);
    expect(statement).toContain("service_type = 'MODEL_SERVICE'");
    expect(statement).toMatch(/array_contains\(from_json\(:tags, .*request_tags\['cap\.run_id'\]\)/i);
    expect(statement).toContain(':started');
    expect(result.body).toEqual({
      studyId: id,
      revision: 2,
      studyLockDigest: lock,
      valueCardDigest: identity.value_card_digest,
      launches: [{ ...running, calibration: { ...basic, roundsDone: 2, activity } }],
    });
  });

  it('uses the parent queue start and phase without reading logs or usage outside active Harbor', async () => {
    for (const [life, tasks, phase] of [
      ['QUEUED', undefined, 'queued'],
      ['PENDING', [], 'queued'],
      ['RUNNING', [task('deploy_check', 101)], 'preflight'],
      ...['quality', 'integrity', 'gate'].map(
        (name) => ['RUNNING', [deploy, task('harbor', 102, true), task(name, 103)], 'scoring'] as const
      ),
      ['TERMINATING', live.tasks, 'finishing'],
      [
        'RUNNING',
        [deploy, task('harbor', 102, true), { ...task('gate', 103), state: { life_cycle_state: 'BLOCKED' } }],
        'scoring',
      ],
      ['RUNNING', [deploy, task('harbor', 102, true), task('gate', 103, true)], 'finishing'],
    ] as const) {
      const result = await request(launch('calibration'), { ...live, life, tasks });
      expect(result.status).toBe(200);
      expect(result.body).toHaveProperty('launches', [{ ...running, calibration: { ...basic, phase } }]);
      noReads(result);
    }
  });

  it('counts only complete contiguous rounds across every setup, never a verdict even after all exits', async () => {
    const all = Array.from({ length: 5 }, (_, i) => fullRound(i + 1)).join('');
    const result = await request(launch('calibration'), {
      ...live,
      output: () => Promise.resolve({ ...output, logs: all }),
    });
    expect(result.body).toHaveProperty('launches', [{ ...running, calibration: { ...basic, roundsDone: 5 } }]);
    for (const logs of [
      marker('current') + marker('aa-null'),
      fullRound(2),
      fullRound(1) + fullRound(3),
      fullRound(1).replace('exit 0', 'exit 1'),
      fullRound(1).replace('[current]', 'quoted [current]'),
      fullRound(1).replace('42s', '42s extra'),
      fullRound(1).trimEnd(),
    ]) {
      const partial = await request(launch('calibration'), {
        ...live,
        output: () => Promise.resolve({ ...output, logs }),
      });
      expect(partial.body).toHaveProperty('launches', [{ ...running, calibration: basic }]);
    }
  });

  it('discards unbound, unavailable or truncated output independently of valid usage', async () => {
    for (const patch of [
      { metadata: { ...metadata, job_id: 43 } },
      { metadata: { ...metadata, job_run_id: 100 } },
      { metadata: { ...metadata, run_id: 101 } },
      { logs_truncated: true },
      { logs_truncated: undefined },
      { logs: output.logs + 'x'.repeat(1024 * 1024) },
      null,
    ]) {
      const result = await request(launch('calibration'), {
        ...live,
        usage,
        output: () =>
          patch ? Promise.resolve({ ...output, ...patch }) : Promise.reject(new Error('Private logs error')),
      });
      expect(result.body).toHaveProperty('launches', [{ ...running, calibration: { ...basic, activity } }]);
    }
  });

  it('keeps verified rounds when optional activity is missing, denied, stale or inconsistent', async () => {
    for (const rows of [
      [],
      [['0', '0', '0', '']],
      [['2', '1', '0', String(lastRequestMs)]],
      [['1', '1', '2', String(lastRequestMs)]],
      [['1', '1', '0', String(startedAtMs - 1)]],
      [['1', '1', '0', String(Date.now() + 600_000)]],
      [['1', '1', '0', String(lastRequestMs), 'private data']],
      null,
    ]) {
      const result = await request(launch('calibration'), {
        ...live,
        output: () => Promise.resolve(output),
        usage: () => (rows ? Promise.resolve(rows) : Promise.reject(new Error('Private usage error'))),
      });
      expect(result.body).toHaveProperty('launches', [{ ...running, calibration: { ...basic, roundsDone: 1 } }]);
    }
  });

  it('falls back to launch status without optional reads on missing, stale or ambiguous metadata', async () => {
    for (const options of [
      { tasks: undefined, startTime: undefined },
      { tasks: undefined },
      { tasks: [deploy, harbor, harbor] },
      { tasks: [deploy, task('harbor', 101)] },
      { tasks: [deploy, task('harbor', 99)] },
      { tasks: [{ ...harbor, state: { life_cycle_state: 'RUNNING', result_state: 'FAILED' } }] },
      { result: 'SUCCESS' },
      { startTime: Date.now() - 86_500_000 },
    ]) {
      const result = await request(launch('calibration'), { ...live, ...options });
      expect(result.body).toHaveProperty('launches', [running]);
      noReads(result);
    }
    for (const overrides of [{ attempts: '6' }, { n_concurrent: '0' }, { arms: 'malformed' }, { arms: '[]' }]) {
      const item = launch('calibration');
      Object.assign(item.params, overrides);
      const result = await request(item, live);
      expect(result.body).toHaveProperty('launches', [running]);
      noReads(result);
    }
  });

  it('does not fetch optional evidence for a measurement with the wrong plan or a terminal calibration', async () => {
    const measured = launch('measurement');
    const { attempts, n_concurrent, arms } = launch('calibration').params;
    Object.assign(measured.params, { attempts, n_concurrent, arms });
    const measurement = await request(measured, live);
    expect(measurement.body).toHaveProperty('launches', [{ ...running, kind: 'measurement' }]);
    noReads(measurement);
    for (const [result, status] of [
      ['SUCCESS', 'succeeded'],
      ['FAILED', 'failed'],
    ]) {
      const terminal = await request(launch('calibration'), { ...live, life: 'TERMINATED', result });
      expect(terminal.body).toHaveProperty('launches', [{ ...running, status }]);
      noReads(terminal);
    }
  });

  it('verifies actor, sealed study, Job and exact run before optional reads and returns no details on refusal', async () => {
    const refused = { error: 'Could not verify recent study activity.' };
    const drift = [...spec];
    drift[13] = JSON.stringify({ ...sealed.claims_matrix, rows: sealed.claims_matrix.rows.slice(1) });
    for (const { status, ...options } of [
      { actor: '', status: 401 },
      { member: false, status: 403 },
      { specs: [drift], status: 503 },
    ]) {
      const result = await request(launch('calibration'), { ...live, ...options });
      expect(result.status).toBe(status);
      expect(result.body).toEqual(refused);
      expect(result.spApiCall).not.toHaveBeenCalled();
      noReads(result);
    }
    const stale = launch('calibration');
    stale.params.study_revision = '1';
    const wrong = launch('calibration');
    wrong.params.study_lock_digest = 'b'.repeat(64);
    for (const result of [
      await request(stale, live),
      await request(wrong, live),
      await request(launch('calibration'), { ...live, runAs: 'another' }),
      await request(launch('calibration'), { ...live, runId: '1234567' }),
    ]) {
      expect(result.status).toBe(503);
      expect(result.body).toEqual(refused);
      noReads(result);
    }
  });
});

describe('Paired data readers in verified Studio launch history', () => {
  const pair = 'f'.repeat(64);
  const arm = { name: 'modeled-data', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS, reader_pair: pair };
  const pin = 'isolated_readers=' + pair;
  const lookup = 'CAP_ONTOLOGY_LOOKUP_V1 job-99 unverified\n';
  const failedTask = { ...harbor, state: { life_cycle_state: 'TERMINATED', result_state: 'FAILED' } };
  const failed = { life: 'TERMINATED', result: 'FAILED', tasks: [deploy, failedTask] };
  const output =
    (logs = lookup) =>
    () =>
      Promise.resolve({ metadata, logs_truncated: false, logs });
  const stopped = (reason: string) => ({
    kind: 'measurement',
    status: 'failed',
    runId: '99',
    stopped: { jobId: '42', reason },
  });

  function fixture(codex = true, changes: Partial<StudyArmsPlan> = {}) {
    const arms_plan: StudyArmsPlan = {
      job_key: codex ? 'cap_harbor_codex' : 'cap_harbor_regression',
      current_model: codex ? 'openai/demo.cap_gateway.coding_astra' : 'anthropic/demo.cap_gateway.coding_default',
      ...(codex && { reasoning_effort: 'high' }),
      attempts: 3,
      n_concurrent: 2,
      shipped_components: 'none',
      arms: [arm],
      ...changes,
    };
    const valueCard = { claims: [{ ...card.claims[0], pre_registered_claim: 'better' as const }] };
    const value_card_digest = computeValueCardDigest(valueCard);
    const study_lock_digest = computeStudyLockDigest({ ...sealed, value_card_digest, arms_plan });
    const row = [...spec];
    row[8] = JSON.stringify(valueCard);
    row[9] = value_card_digest;
    row[15] = JSON.stringify(arms_plan);
    row[16] = study_lock_digest;
    const common = {
      ...EXPLICIT_COMPONENTS,
      study_lock_digest,
      value_card_digest,
      job_key: arms_plan.job_key,
      model: arms_plan.current_model!,
      reasoning_effort: arms_plan.reasoning_effort,
    };
    const item = launch(
      'measurement',
      'succeeded',
      '99',
      {
        ...common,
        attempts: 3,
        n_concurrent: 2,
        arms: [arm],
        study_suite_digest: 'd'.repeat(64),
      },
      null
    );
    // The Job keeps ontology_access at its empty default. Only the sealed arm carries the reader reference.
    item.params.ontology_access = '';
    if (!codex) item.params.agent = 'claude-code';
    const read = (options?: Parameters<typeof request>[1]) => request(item, { specs: [row], ...options });
    return { item, read, row, common };
  }

  it.each([true, false])(
    'recovers the audited run and reports a bound lookup stop without any access claim (Codex %s)',
    async (codex) => {
      const { read } = fixture(codex);
      const logs =
        'private output ' +
        pair +
        '\nCAP_READER_ACCESS_V1 preparing\n' +
        'CAP_ONTOLOGY_ACCESS_V1 tools started\nCAP_ONTOLOGY_ACCESS_V1 tools verified\n' +
        marker('current') +
        marker('modeled-data') +
        lookup +
        'CAP_READER_ACCESS_V1 cleanup_requested\n';
      const result = await read({ ...failed, output: output(logs) });
      expect(result.status).toBe(200);
      expect(studioLaunchHistory.parse(result.body).launches).toEqual([stopped('lookup_unverified')]);
      expect(result.usageReads).toHaveLength(0);
      expect(result.spApiCall).toHaveBeenCalledTimes(3);
      expect(result.spApiCall).toHaveBeenLastCalledWith('GET', '/api/2.2/jobs/runs/get-output', { run_id: '102' });
      expect(JSON.stringify(result.body)).not.toMatch(
        /CAP_|private|isolated_readers|reader_pair|genie_one_mcp|ontology_search/
      );
      expect(JSON.stringify(result.body)).not.toContain(pair);
      const recovered = await read({
        ...failed,
        result: 'SUCCESS',
        tasks: [deploy, task('harbor', 102, true)],
        output: output(logs),
      });
      expect(recovered.body).toHaveProperty('launches', [{ kind: 'measurement', status: 'succeeded', runId: '99' }]);
      noReads(recovered);
    }
  );

  it('recovers both setup names and retries without guessing why paired trials were excluded', async () => {
    const { read } = fixture();
    const logs =
      marker('current') +
      marker('modeled-data') +
      '[modeled-data] [round 1] re-running 2 excluded trials\n[modeled-data] [round 1] harbor resume exit 0\n' +
      '[modeled-data] [round 1] retry left 1 excluded trials\n' +
      lookup;
    const response = await read({ ...live, output: output(logs) });
    expect(response.body).toHaveProperty('launches', [
      {
        kind: 'measurement',
        status: 'running',
        runId: '99',
        measurement: {
          jobId: '42',
          phase: 'running',
          startedAtMs,
          cases: 14,
          attempts: 3,
          concurrency: 2,
          setups: [
            { name: 'current', rounds: [{ state: 'reported' }] },
            { name: 'modeled-data', rounds: [{ state: 'retried', excluded: 2, remaining: 1, reason: 'other' }] },
          ],
        },
      },
    ]);
    expect(response.usageReads[0].args.tags).toBe(JSON.stringify(['job-99', 'job-99-modeled-data']));
    expect(JSON.stringify(response.body)).not.toContain(pair);
  });

  it('withholds the diagnosis on ambiguous, truncated, unavailable or unbound output and retries a fresh read', async () => {
    const { read } = fixture();
    for (const patch of [
      { logs: lookup.trimEnd() },
      { logs: 'quoted ' + lookup },
      { logs: 'quoted\r' + lookup },
      { logs: lookup + lookup },
      { logs: lookup.replace('job-99', 'job-98') },
      { logs: lookup + lookup.replace('unverified', 'observed') },
      { logs: lookup.replace('unverified', 'observed') },
      { logs: 'STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED\n' },
      { logs_truncated: true },
      { metadata: { ...metadata, run_id: 101 } },
      { metadata: { ...metadata, job_run_id: 98 } },
      null,
    ]) {
      const result = await read({
        ...failed,
        output: () =>
          patch
            ? Promise.resolve({ metadata, logs: lookup, logs_truncated: false, ...patch })
            : Promise.reject(new Error('private failure')),
      });
      expect(result.body).toHaveProperty('launches', [stopped('failed')]);
      expect(JSON.stringify(result.body)).not.toMatch(/private|CAP_|LOOKUP/);
    }
    const refreshed = await read({ ...failed, output: output(lookup.replace('\n', '\r\n')) });
    expect(refreshed.body).toHaveProperty('launches', [stopped('lookup_unverified')]);
  });

  it('never looks up output for a cancelled, skipped or timed out run or an unverified Harbor failure', async () => {
    const { read } = fixture();
    for (const [reason, options] of [
      ['cancelled', { result: 'CANCELED' }],
      ['timeout', { result: 'TIMEDOUT' }],
      ['skipped', { life: 'SKIPPED' }],
      ['failed', { tasks: [deploy, task('harbor', 102, true), { ...failedTask, task_key: 'gate', run_id: 103 }] }],
      ['failed', { tasks: [deploy, failedTask, failedTask] }],
      ['failed', { tasks: [deploy, { ...failedTask, run_id: 99 }] }],
    ] as const) {
      const result = await read({ ...failed, ...options, output: output() });
      expect(result.body).toHaveProperty('launches', [stopped(reason)]);
      noReads(result);
    }
  });

  it.each([true, false])(
    'checks paired calibration against its own controls and never expects reader access (Codex %s)',
    async (codex) => {
      const { row, common } = fixture(codex);
      const calibration = launch('calibration', 'succeeded', '99', { ...common, n_concurrent: 4 });
      const read = () => request(calibration, { specs: [row], ...live, output: output(lookup) });
      expect((await read()).body).toHaveProperty('launches.0.calibration.setups', 3);
      const terminal = await request(calibration, { specs: [row], ...failed, output: output(lookup) });
      expect(terminal.body).toHaveProperty('launches', [{ kind: 'calibration', status: 'failed', runId: '99' }]);
      noReads(terminal);
      calibration.params.arms = JSON.stringify([arm]);
      const drift = await read();
      expect(drift.status).toBe(503);
      noReads(drift);
    }
  );

  it('recovers the separate known-answer check without accepting reader parameters', async () => {
    const { row, common } = fixture();
    const check = {
      ...identity,
      suite,
      job_key: 'cap_known_answer' as const,
      value_card_digest: common.value_card_digest,
      study_lock_digest: common.study_lock_digest,
    };
    const item = launch('known_answer');
    for (const audit of item.rows) {
      audit[4] = computeKnownAnswerParamsSha256(check);
      audit[5] = buildKnownAnswerParamsSummary(check).summary;
    }
    const read = () => request(item, { specs: [row], output: output() });
    const complete = await read();
    expect(complete.body).toHaveProperty('launches', [{ kind: 'known_answer', status: 'succeeded', runId: '99' }]);
    noReads(complete);
    item.params.reader_pair = pair;
    const drift = await read();
    expect(drift.status).toBe(503);
    noReads(drift);
  });

  it('checks protected disclosures, preserves legacy checks and verifies the exact predecessor of a retry', async () => {
    const { row, common } = fixture(true, { attempts: 2 });
    const matrix = protectedMatrix(suite, 'correctness');
    const digest = computeStudyLockDigest({
      ...sealed,
      value_card_digest: common.value_card_digest,
      claims_matrix: matrix,
      arms_plan: JSON.parse(row[15]) as StudyArmsPlan,
    });
    row[13] = JSON.stringify(matrix);
    row[16] = digest;
    const check = {
      ...identity,
      suite,
      job_key: 'cap_known_answer' as const,
      study_lock_digest: digest,
      value_card_digest: common.value_card_digest,
    };
    function known(run: string, start: string, readerCheck?: ReaderCheck) {
      const item = launch('known_answer', 'succeeded', run);
      item.params.study_pilot = pilotJobParameter(id, 2, common.value_card_digest, digest, matrix.sealed_suite_digest!);
      for (const audit of item.rows) {
        audit[1] = start;
        audit[4] = computeKnownAnswerParamsSha256(check, readerCheck);
        audit[5] = buildKnownAnswerParamsSummary(
          check,
          readerCheck?.pair,
          readerCheck?.allowSyntheticNames,
          readerCheck?.restrictedSandbox,
          readerCheck?.controlledQuery
        ).summary;
      }
      return item;
    }
    const read = (item: ReturnType<typeof launch>, other?: ReturnType<typeof launch>) =>
      request(item, { specs: [row], other });
    expect((await read(known('98', '120'))).status).toBe(200);
    const first = known('98', '120', { pair });
    const retry = known('99', '121', { pair, retryAfter: '98' });
    expect((await read(first)).status).toBe(200);
    const history = await read(first, retry);
    expect(history.body).toHaveProperty('launches', [
      { kind: 'known_answer', status: 'succeeded', runId: '99', replacesChecks: ['98'] },
    ]);
    expect((await read(known('98', '120'), retry)).status).toBe(503);
    expect(JSON.stringify(history.body)).not.toContain(pair);
    expect((await read(retry)).status).toBe(503);
    const opted = known('98', '120', { pair, allowSyntheticNames: true });
    expect((await read(opted)).status).toBe(200);
    expect((await read(opted, retry)).status).toBe(503);
    expect((await read(opted, known('99', '121', { pair, retryAfter: '98', allowSyntheticNames: true }))).status).toBe(
      200
    );
    const paid = launch(
      'measurement',
      'succeeded',
      '100',
      {
        ...common,
        study_lock_digest: digest,
        attempts: 2,
        n_concurrent: 2,
        arms: [arm],
        study_suite_digest: matrix.sealed_suite_digest,
      },
      1,
      true
    );
    for (const audit of paid.rows) audit[3] = paid.key + ':43';
    expect((await read(first, paid)).status).toBe(503);
    expect((await read(opted, paid)).status).toBe(200);
    const scoped = known('98', '120', { pair, restrictedSandbox: true });
    const restrictedMeasurement = (controlledQuery?: true) =>
      launch(
        'measurement',
        'succeeded',
        '100',
        {
          ...common,
          study_lock_digest: digest,
          attempts: 2,
          n_concurrent: 2,
          arms: [arm],
          study_suite_digest: matrix.sealed_suite_digest,
        },
        1,
        undefined,
        true,
        controlledQuery
      );
    const scopedPaid = restrictedMeasurement();
    const v5 = { pair, restrictedSandbox: true, controlledQuery: true } as const;
    const controlled = known('98', '120', v5);
    const controlledPaid = restrictedMeasurement(true);
    for (const item of [scopedPaid, controlledPaid]) {
      for (const audit of item.rows) audit[3] = item.key + ':43';
    }
    const controlledResult = await read(controlled, controlledPaid);
    expect(controlledResult.status).toBe(200);
    expect(JSON.stringify(controlledResult.body)).not.toMatch(/controlled|restricted|isolated_readers/i);
    expect((await read(controlled, scopedPaid)).status).toBe(503);
    expect((await read(scoped, controlledPaid)).status).toBe(503);
    expect((await read(known('98', '120', { pair, controlledQuery: true }))).status).toBe(503);
    const controlledRetry = known('99', '121', { ...v5, retryAfter: '98' });
    expect((await read(controlled, controlledRetry)).status).toBe(200);
    expect((await read(scoped, controlledRetry)).status).toBe(503);
    expect(
      (await read(controlled, known('99', '121', { pair, retryAfter: '98', restrictedSandbox: true }))).status
    ).toBe(503);
    expect((await read(controlled, known('99', '121'))).status).toBe(503);
    for (const [item, legacy] of [
      [controlled, scoped],
      [controlledPaid, scopedPaid],
    ]) {
      const [, , , , hash, summary] = item.rows[0];
      expect(hash).not.toBe(legacy.rows[0][4]);
      for (const audit of item.rows) audit[4] = legacy.rows[0][4];
      expect((await read(controlled, controlledPaid)).status).toBe(503);
      for (const audit of item.rows) audit[4] = hash;
      for (const replacement of [
        '',
        ' controlledQuery=true',
        ' controlled_query=false',
        ' controlled_query=true controlled_query=true',
      ]) {
        for (const audit of item.rows) audit[5] = summary.replace(' controlled_query=true', replacement);
        expect((await read(controlled, controlledPaid)).status).toBe(503);
      }
      for (const audit of item.rows) audit[5] = summary;
    }
    const result = await read(scoped, scopedPaid);
    expect(result.status).toBe(200);
    expect(JSON.stringify(result.body)).not.toMatch(/knownAnswerRestrictedSandbox|restricted_sandbox/);
    expect((await read(scoped, paid)).status).toBe(503);
    expect((await read(opted, scopedPaid)).status).toBe(503);
    expect((await read(scoped, retry)).status).toBe(503);
    expect((await read(scoped, known('99', '121', { pair, retryAfter: '98', restrictedSandbox: true }))).status).toBe(
      200
    );
    for (const item of [scoped, scopedPaid]) {
      for (const override of [
        'restrictedSandbox',
        'restricted_sandbox',
        'controlledQuery',
        'controlled_query',
        'allow_synthetic_names',
        'broadMetastoreOwner',
      ]) {
        item.params[override] = 'true';
        expect((await read(scoped, scopedPaid)).status).toBe(503);
        delete item.params[override];
      }
      const summary = item.rows[0][5];
      const marker = ' restricted_sandbox=true';
      for (const replacement of ['', marker + marker, ' restricted_sandbox=false', marker + ' synthetic_names=true']) {
        for (const audit of item.rows) audit[5] = summary.replace(marker, replacement);
        expect((await read(scoped, scopedPaid)).status).toBe(503);
      }
      for (const audit of item.rows) audit[5] = summary;
    }
    for (const item of [paid, opted]) {
      const original = item.rows[0][5];
      for (const replacement of ['', ' synthetic_names=false', ' synthetic_names=true synthetic_names=true']) {
        for (const audit of item.rows) audit[5] = original.replace(' synthetic_names=true', replacement);
        expect((await read(opted, paid)).status).toBe(503);
      }
      for (const audit of item.rows) audit[5] = original;
    }
    for (const remove of ['verify_before_launch=true', pin, pin + ' verify_before_launch=true']) {
      const item = known('99', '123', { pair });
      for (const audit of item.rows) audit[5] = audit[5].replace(' ' + remove, '');
      expect((await read(item)).status).toBe(503);
    }
  });

  it('matches a pending reservation to its refusal without publishing the pair or looking up a run', async () => {
    const { item, read } = fixture();
    const outcome = item.rows.pop()!;
    const pending = await read();
    const [reservation] = studioLaunchHistory.parse(pending.body).launches;
    expect(reservation).toMatchObject({ kind: 'measurement', status: 'pending', runId: null });
    outcome[6] = 'refused';
    outcome[7] = '';
    item.rows.push(outcome);
    const refused = await read();
    expect(refused.body).toMatchObject({ launches: [], refusedReservations: [reservation.reservation] });
    for (const result of [pending, refused]) {
      expect(result.spApiCall).not.toHaveBeenCalled();
      expect(JSON.stringify(result.body)).not.toContain(pair);
    }
  });

  it('refuses wrong effective Job pins before active, failed or successful recovery', async () => {
    const { reader_pair: _pair, ...withoutReader } = arm;
    for (const params of [
      { arms: JSON.stringify([withoutReader]) },
      { arms: JSON.stringify([{ ...arm, reader_pair: 'a'.repeat(64) }]) },
      { arms: JSON.stringify([{ ...arm, mcp_servers: 'other' }]) },
      { arms: JSON.stringify([{ ...arm, mcp_tools: 'ontology_search' }]) },
      { arms: JSON.stringify([{ ...arm, agent: 'codex' }]) },
      { arms: JSON.stringify([arm, arm]) },
      { model: 'openai/demo.cap_gateway.coding_codex' },
      { reasoning_effort: 'medium' },
      { attempts: '1' },
      { n_concurrent: '4' },
      { shipped_components: 'config' },
      { variant: '' },
      { study_suite_digest: 'd'.repeat(63) + '0' },
      { study_revision: '1' },
      { study_lock_digest: '0'.repeat(64) },
      { ontology_access: 'tools' },
      { ontology_access: pair },
      { mcp_servers: STUDIO_MCP_SERVER },
      { reader_pair: pair },
      { pre_registered_claim: 'better' },
      { change_ref: 'another' },
    ]) {
      const { item, read } = fixture();
      Object.assign(item.params, params);
      for (const options of [live, failed, { life: 'TERMINATED', result: 'SUCCESS' }]) {
        const result = await read({ ...options, output: output() });
        expect(result.status, JSON.stringify(params)).toBe(503);
        expect(result.body).toEqual({ error: 'Could not verify recent study activity.' });
        noReads(result);
      }
    }
  });

  it('requires the exact reader pin on both audit rows, the complete dispatch hash and a valid seal', async () => {
    for (const changes of [
      { arms: [{ ...arm, reader_pair: pair.toUpperCase() }] },
      { arms: [{ ...arm, kind: 'harness' as const }] },
      { current_model: 'openai/other.cap_gateway.coding_astra' },
      { ontology_domain: 'Other' },
      { n_concurrent: undefined },
    ]) {
      const result = await fixture(true, changes).read({ ...failed, output: output() });
      expect(result.status).toBe(503);
      expect(result.spApiCall).not.toHaveBeenCalled();
    }
    for (const replacement of ['', 'isolated_readers=' + 'a'.repeat(64), pin + ' ' + pin]) {
      const { item, read } = fixture();
      item.rows[1][5] = item.rows[1][5].replace(pin, replacement);
      const result = await read({ ...failed, output: output() });
      expect(result.status).toBe(503);
      expect(result.spApiCall).not.toHaveBeenCalled();
    }
    const { item, read } = fixture();
    for (const row of item.rows) row[4] = '7'.repeat(64);
    const invalid = await read({ ...failed, output: output() });
    expect(invalid.status).toBe(503);
    noReads(invalid);
  });
});

describe('Live measurement in verified Studio launch history', () => {
  const tools = { name: 'with-tools', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS };
  const running = { kind: 'measurement', status: 'running', runId: '99' };
  const current = { name: 'current' };
  const candidate = { name: 'with-tools' };
  const basic = {
    jobId: '42',
    startedAtMs,
    cases: 14,
    attempts: 5,
    concurrency: 2,
    phase: 'running',
    setups: [current, candidate],
  };
  const reported = { state: 'reported' };
  const currentUsage = ['17', '61', '2', String(lastRequestMs), 'job-99'];
  const plain = '[round 1] harbor exit 0 after 42s\n';
  const output = (logs: string) => () => Promise.resolve({ metadata, logs_truncated: false, logs });

  function measure({
    baseline = false,
    codex = false,
    effort,
    domain,
    estimate = 1,
    params,
    ...options
  }: Parameters<typeof request>[1] & {
    baseline?: boolean;
    codex?: boolean;
    effort?: 'high';
    domain?: string;
    estimate?: number | null;
    params?: Record<string, string>;
  } = {}) {
    const inputs = {
      job_key: codex ? ('cap_harbor_codex' as const) : plan.job_key,
      ...(effort && { reasoning_effort: effort }),
      attempts: 5,
      n_concurrent: 2,
      arms: baseline ? [] : [tools],
    };
    const arms_plan = validateArmsPlan({
      ...inputs,
      ...(domain && { ontology_domain: domain }),
      ...(baseline ? { baseline_only: true } : { shipped_components: 'none' }),
    });
    const valueCard = baseline ? card : { claims: [{ ...card.claims[0], pre_registered_claim: 'better' as const }] };
    const value_card_digest = computeValueCardDigest(valueCard);
    const study_lock_digest = computeStudyLockDigest({ ...sealed, value_card_digest, arms_plan });
    const row = [...spec];
    row[8] = JSON.stringify(valueCard);
    row[9] = value_card_digest;
    row[15] = JSON.stringify(arms_plan);
    row[16] = study_lock_digest;
    const item = launch(
      'measurement',
      'succeeded',
      '99',
      {
        ...inputs,
        ...(baseline ? {} : EXPLICIT_COMPONENTS),
        study_suite_digest: 'd'.repeat(64),
        value_card_digest,
        study_lock_digest,
      },
      estimate
    );
    // Drift only the actual Job parameters, keeping the study and its dispatch receipt intact.
    Object.assign(item.params, params);
    return request(item, { ...live, specs: [row], ...options });
  }

  it('binds interleaved reports and one signed-in usage aggregate to the right setups', async () => {
    const logs = 'private output\n' + marker('current') + marker('with-tools') + marker('current', 2);
    const result = await measure({
      output: output(logs),
      usage: () => Promise.resolve([['3', '9', '1', String(lastRequestMs + 1), 'job-99-with-tools'], currentUsage]),
    });
    expect(result.spApiCall).toHaveBeenLastCalledWith('GET', '/api/2.2/jobs/runs/get-output', { run_id: '102' });
    expect(result.usageReads).toHaveLength(1);
    const [{ inUser, statement, args }] = result.usageReads;
    expect(inUser).toBe(true);
    expect(statement).toMatch(/GROUP BY/i);
    expect(args).toEqual({
      usage: 'demo.cap_obs.gateway_requests',
      started: String(startedAtMs),
      tags: JSON.stringify(['job-99', 'job-99-with-tools']),
    });
    const setups = [
      { ...current, rounds: [reported, reported], activity },
      {
        ...candidate,
        rounds: [reported],
        activity: { trialIds: 3, requests: 9, errors: 1, lastRequestMs: lastRequestMs + 1 },
      },
    ];
    expect(result.body).toHaveProperty('launches', [{ ...running, measurement: { ...basic, setups } }]);
    expect(JSON.stringify(result.body)).not.toMatch(/private output|job-99|genie_one_mcp|ontology_search/);
  });

  it('only shows a domain check for the exact locked name and the verified workspace run', async () => {
    const domain = 'North Retail';
    const scope = createHash('sha256').update('north retail').digest('hex');
    const options = { domain, params: { ontology_access: scope } };
    const marker = 'CAP_ONTOLOGY_ACCESS_V1 ' + scope + ' ';
    const start = marker + 'started\n';
    const verified = start + marker + 'verified\n';
    for (const [logs, state] of [
      [start, 'started'],
      [verified, 'verified'],
    ] as const) {
      const result = await measure({ ...options, output: output(logs) });
      expect(result.body).toHaveProperty('launches.0.access', { scope: 'domain', state });
      expect(result.spApiCall.mock.calls.filter(([, url]) => url.includes('get-output'))).toHaveLength(1);
      expect(JSON.stringify(result.body)).not.toContain(scope);
      expect(JSON.stringify(result.body)).not.toContain(domain);
    }
    for (const logs of [
      marker + 'verified\n',
      start + start,
      verified + verified,
      verified.replace(scope, 'a'.repeat(64)),
      start + marker + 'private failure\n',
    ]) {
      const result = await measure({ ...options, output: output(logs) });
      expect(result.body).not.toHaveProperty('launches.0.access');
    }
    const denied = await measure({
      ...options,
      life: 'TERMINATED',
      result: 'FAILED',
      tasks: [deploy, { ...task('harbor', 102), state: { life_cycle_state: 'TERMINATED', result_state: 'FAILED' } }],
      output: output(start + marker + 'domain_not_visible\n'),
    });
    expect(denied.body).toHaveProperty('launches.0.access', { scope: 'domain', state: 'domain_not_visible' });
    expect(denied.usageReads).toHaveLength(0);
    const closing = await measure({
      ...options,
      tasks: [
        deploy,
        { ...task('harbor', 102), state: { life_cycle_state: 'TERMINATED', result_state: 'FAILED' } },
        task('integrity', 103),
      ],
      output: output(start + marker + 'domain_not_visible\n'),
    });
    expect(closing.body).toHaveProperty('launches.0.access', { scope: 'domain', state: 'domain_not_visible' });
    expect(closing.usageReads).toHaveLength(0);
    for (const value of ['', 'tools', 'f'.repeat(64)]) {
      const changed = await measure({ domain, params: { ontology_access: value }, output: output(verified) });
      expect(changed.status).toBe(503);
      noReads(changed);
    }
  });

  it('keeps a tool-only discovery distinct from a named domain check', async () => {
    const prefix = 'CAP_ONTOLOGY_ACCESS_V1 tools ';
    const result = await measure({
      params: { ontology_access: 'tools' },
      output: output(prefix + 'started\n' + prefix + 'verified\n'),
    });
    expect(result.body).toHaveProperty('launches.0.access', { scope: 'tools', state: 'verified' });
  });

  it('distinguishes missing lookup evidence from discovery or a different failed run', async () => {
    for (const id of ['99', '98']) {
      const response = await measure({
        params: { ontology_access: 'tools' },
        life: 'TERMINATED',
        result: 'FAILED',
        tasks: [deploy, { ...task('harbor', 102), state: { life_cycle_state: 'TERMINATED', result_state: 'FAILED' } }],
        output: output(
          'CAP_ONTOLOGY_ACCESS_V1 tools started\nCAP_ONTOLOGY_ACCESS_V1 tools verified\n' +
            'CAP_ONTOLOGY_LOOKUP_V1 job-' +
            id +
            ' unverified\n'
        ),
      });
      expect(response.body).toHaveProperty('launches.0.stopped.reason', id === '99' ? 'lookup_unverified' : 'failed');
      expect(JSON.stringify(response.body)).not.toContain('CAP_ONTOLOGY_LOOKUP');
    }
  });

  it.each(['', undefined])('accepts plain Harbor reports for a baseline with arms=%j', async (arms) => {
    const result = await measure({ baseline: true, params: arms === undefined ? {} : { arms }, output: output(plain) });
    const setups = [{ ...current, rounds: [reported] }];
    expect(result.body).toHaveProperty('launches', [{ ...running, measurement: { ...basic, setups } }]);
  });

  it('matches an unpriced Codex launch with the recorded model and reasoning defaults', async () => {
    const result = await measure({ codex: true, estimate: null });
    expect(result.body).toHaveProperty('launches', [{ ...running, measurement: basic }]);
  });

  it('matches explicit high effort for Codex Ontology and withholds activity after effort drift', async () => {
    const result = await measure({ codex: true, effort: 'high' });
    expect(result.body).toHaveProperty('launches', [{ ...running, measurement: basic }]);
    for (const reasoning_effort of ['medium', '']) {
      const drift = await measure({ codex: true, effort: 'high', params: { reasoning_effort } });
      expect(drift.body).toHaveProperty('launches', [running]);
      noReads(drift);
    }
  });

  it('updates the same round through a Sandbox retry and reports a nonzero exit separately', async () => {
    const retry = marker('current') + '[current] [round 1] re-running 14 excluded trials (SandboxBuildFailedError)\n';
    const resume = retry + '[current] [round 1] harbor resume exit 0\n';
    for (const [logs, state] of [
      [retry, 'retrying'],
      [resume, 'retried'],
    ]) {
      const result = await measure({ output: output(logs + marker('with-tools').replace('exit 0', 'exit 1')) });
      const setups = [
        { ...current, rounds: [{ state, excluded: 14, reason: 'sandbox' }] },
        { ...candidate, rounds: [{ state: 'error' }] },
      ];
      expect(result.body).toHaveProperty('launches', [{ ...running, measurement: { ...basic, setups } }]);
    }
  });

  it('omits rounds for unbound, truncated, ambiguous or noncontiguous reports', async () => {
    const logs = marker('current');
    for (const patch of [
      { logs: plain },
      { logs: marker('unknown') },
      { logs: logs.trimEnd() },
      { logs: logs + logs },
      { logs: logs + marker('current', 3) },
      { metadata: { ...metadata, job_id: 43 } },
      { metadata: { ...metadata, job_run_id: 98 } },
      { metadata: { ...metadata, run_id: 101 } },
      { logs_truncated: true },
    ]) {
      const result = await measure({
        output: () => Promise.resolve({ metadata, logs_truncated: false, logs, ...patch }),
      });
      expect(result.body).toHaveProperty('launches', [{ ...running, measurement: basic }]);
    }
  });

  it('reports persistent exclusions only on the matching retry and never treats them as scores', async () => {
    const retry =
      marker('with-tools') + '[with-tools] [round 1] re-running 3 excluded trials (SandboxBuildFailedError)\n';
    const resumed = retry + '[with-tools] [round 1] harbor resume exit 0\n';
    const remaining = '[with-tools] [round 1] retry left 2 excluded trials\n';
    const result = await measure({ output: output(resumed + remaining) });
    expect(result.body).toHaveProperty('launches.0.measurement.setups.1.rounds', [
      { state: 'retried', reason: 'sandbox', excluded: 3, remaining: 2 },
    ]);
    const failed = await measure({
      output: output(marker('current') + resumed.replace('exit 0 after', 'exit 1 after')),
    });
    expect(failed.body).toHaveProperty('launches.0.measurement.setups', [
      { ...current, rounds: [reported] },
      { ...candidate, rounds: [{ state: 'error', initialError: true, excluded: 3, reason: 'sandbox' }] },
    ]);
    for (const logs of [
      retry + remaining,
      resumed + remaining + remaining,
      resumed + remaining.replace('2 excluded', '4 excluded'),
      resumed + remaining.replace('with-tools', 'current'),
    ]) {
      const invalid = await measure({ output: output(logs) });
      expect(invalid.body).toHaveProperty('launches.0.measurement', basic);
    }
  });

  it('keeps verified status and any independent evidence when output or usage is unavailable', async () => {
    const denied = () => Promise.reject(new Error('private error'));
    for (const [readOutput, usage, setup] of [
      [denied, denied, current],
      [denied, () => Promise.resolve([['1', '2', '0', String(lastRequestMs), 'job-99-unknown']]), current],
      [denied, () => Promise.resolve([currentUsage]), { ...current, activity }],
      [output(marker('current')), denied, { ...current, rounds: [reported] }],
    ] as const) {
      const result = await measure({ output: readOutput, usage });
      const setups = [setup, candidate];
      expect(result.body).toHaveProperty('launches', [{ ...running, measurement: { ...basic, setups } }]);
    }
  });

  it('skips optional reads outside active Harbor and drops details on terminal runs', async () => {
    for (const [life, tasks, phase] of [
      ['QUEUED', undefined, 'queued'],
      ['RUNNING', [task('deploy_check', 101)], 'preflight'],
      ['RUNNING', [deploy, task('harbor', 102, true), task('gate', 103)], 'scoring'],
      ['TERMINATING', live.tasks, 'finishing'],
    ] as const) {
      const result = await measure({ life, tasks });
      expect(result.body).toHaveProperty('launches', [{ ...running, measurement: { ...basic, phase } }]);
      noReads(result);
    }
    for (const [result, status] of [
      ['SUCCESS', 'succeeded'],
      ['FAILED', 'failed'],
    ]) {
      const terminal = await measure({ life: 'TERMINATED', result });
      expect(terminal.body).toHaveProperty('launches', [
        { ...running, status, ...(status === 'failed' && { stopped: { jobId: '42', reason: 'failed' } }) },
      ]);
      noReads(terminal);
    }
  });

  it('withholds details and optional reads for ambiguous tasks or drift from the locked plan', async () => {
    const scenarios: Parameters<typeof measure>[0][] = [
      { tasks: [deploy, { task_key: 'harbor', run_id: 102 }] },
      { tasks: [deploy, harbor, task('harbor', 103)] },
      { tasks: [deploy, task('harbor', 101)] },
      { tasks: [deploy, task('harbor', 99)] },
      { params: { arms: 'malformed' } },
      { baseline: true, params: { arms: '[]' } },
      { params: { study_suite_digest: '' } },
      { params: { study_suite_digest: 'd'.repeat(63) + 'a' } },
      { params: { model: 'anthropic/demo.cap_gateway.other' } },
      { codex: true, params: { model: 'openai/demo.cap_gateway.other' } },
      { codex: true, params: { reasoning_effort: 'high' } },
      { params: { arms: JSON.stringify([{ ...tools, name: 'other' }]) } },
      { params: { arms: JSON.stringify([{ ...tools, mcp_tools: 'ontology_search' }]) } },
      { params: { shipped_components: 'config' } },
      { params: { variant: '' } },
      { params: { attempts: '4' } },
      { params: { n_concurrent: '3' } },
    ];
    for (const options of scenarios) {
      const result = await measure(options);
      expect(result.body).toHaveProperty('launches', [running]);
      noReads(result);
    }
  });

  it('does not read optional evidence on an access, study or run refusal', async () => {
    for (const options of [{ member: false }, { params: { study_revision: '1' } }, { runId: '98' }]) {
      const result = await measure(options);
      expect(result.body).toEqual({ error: 'Could not verify recent study activity.' });
      noReads(result);
    }
  });
});
