import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { registerStudioLaunchHistory } from '@app/server/studio-launch-history';
import { computeStudyLockDigest, computeValueCardDigest } from '@app/server/studies';
import {
  buildKnownAnswerParamsSummary,
  buildParamsSummary,
  computeKnownAnswerParamsSha256,
  EXPECTED_BROKER_JOB_NAMES,
} from '@app/server/actions/broker';
import type { ApiCall, SqlRunner } from '@app/server/install-record';
import type { StudioLaunchRecord } from '@app/shared/studio-launch-history';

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
const id = 'study-1';
const suite = 'envs/prod/suites/example.yaml';
const card = { claims: [] };
const plan = {
  job_key: 'cap_harbor_regression' as const,
  attempts: 3,
  n_concurrent: 2,
  arms: [{ name: 'current' }],
  baseline_only: true as const,
};
const sealed = {
  value_card_digest: computeValueCardDigest(card),
  claims_matrix: { suite_name: suite, rows: [] },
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

function launch(kind: StudioLaunchRecord['kind'] = 'measurement', outcome = 'succeeded', run = '99') {
  const known = kind === 'known_answer';
  const key: keyof typeof EXPECTED_BROKER_JOB_NAMES = known ? 'cap_known_answer' : plan.job_key;
  const check = { ...identity, suite, job_key: 'cap_known_answer' as const };
  const summary = known
    ? buildKnownAnswerParamsSummary(check).summary
    : buildParamsSummary({ ...identity, ...plan, suite, study_run_kind: kind, arms: [] }, 1).summary;
  const prefix = [
    'a' + run,
    '123',
    known ? 'launch_known_answer' : 'launch_eval_run',
    key + ':42',
    known ? computeKnownAnswerParamsSha256(check) : 'f'.repeat(64),
    summary,
  ];
  const rows = [[...prefix, 'started', '', '']];
  if (outcome) rows.push([...prefix, outcome, run, '']);
  const params: Record<string, string> = known
    ? { suite, dry_run: 'false', check_id: '', suite_digest: '' }
    : { ...identity, suite, study_revision: '2', study_run_kind: kind, measurement_group: '' };
  return { rows, params, key, run };
}

function request(
  item = launch(),
  options: {
    member?: boolean;
    runAs?: string;
    specs?: string[][];
    life?: string;
    result?: string;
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
  const oboRunSql: SqlRunner = (statement, args) => {
    expect(inUser).toBe(true);
    expect(statement).toMatch(/^SELECT /);
    if (statement === 'SELECT current_user()') return Promise.resolve([[user]]);
    if (statement.includes('is_account_group_member')) return Promise.resolve([[String(options.member ?? true)]]);
    if (args?.specs) return Promise.resolve(options.specs ?? [spec]);
    expect(args).toMatchObject({
      user,
      study: 'study=' + id,
      revision: 'study_rev=2',
      actions: 'demo.cap_obs.app_actions_v1',
    });
    expect(statement).toContain('clicked_by = current_user()');
    return Promise.resolve(item.rows.map((row) => [...row, String(options.limit ?? item.rows.length)]));
  };
  const spApiCall = vi.fn<ApiCall>((method, path, args) => {
    expect(inUser).toBe(false);
    expect(method).toBe('GET');
    if (path === '/api/2.2/jobs/get') {
      expect(args).toEqual({ job_id: '42' });
      return Promise.resolve({
        job_id: 42,
        settings: {
          name: EXPECTED_BROKER_JOB_NAMES[item.key],
          run_as: { service_principal_name: options.runAs ?? 'runner' },
        },
      });
    }
    if (path === '/api/2.2/jobs/runs/get-output' && options.output) return options.output();
    expect(path).toBe('/api/2.2/jobs/runs/get');
    expect(args).toEqual({ run_id: item.run });
    return Promise.resolve({
      job_id: 42,
      run_id: options.runId ?? item.run,
      tasks: options.tasks,
      job_parameters: Object.entries(item.params).map(([name, value]) => ({ name, value })),
      state: { life_cycle_state: options.life ?? 'TERMINATED', result_state: options.result ?? 'SUCCESS' },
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
    return { status, body, spApiCall };
  });
}

describe('Recover Studio launches from the signed-in user’s action history', () => {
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
