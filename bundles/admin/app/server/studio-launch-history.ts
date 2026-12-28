import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Application, Request } from 'express';
import { z } from 'zod';
import { EXPLICIT_COMPONENTS, type LaunchEvalRunInput } from '../shared/action-types';
import { defaultStudioEnvironment, matchesStudioEffort, studioEffortError } from '../shared/studio-arm-pins';
import {
  calibrationActivity,
  calibrationStatus,
  graderCheck,
  knownAnswerProgress,
  measurementSetupNames,
  measurementStatus,
  studioLaunchHistory,
  type CalibrationStatus,
  type MeasurementStatus,
  type StudioLaunchRecord,
  environmentIssue,
} from '../shared/studio-launch-history';
import {
  protectedQuestions,
  projectStudyArmsPlanToBrokerArms,
  STUDY_ID_RE,
  STUDY_SPECS_EXPLICIT_COLUMNS,
  STUDY_SPECS_TABLE,
  type StudyArmsPlan,
} from '../shared/study-types';
import {
  ActionRefused,
  APP_ACTIONS_TABLE,
  EXPECTED_BROKER_JOB_NAMES,
  buildKnownAnswerParamsSummary,
  buildJobParameters,
  buildParamsSummary,
  computeKnownAnswerParamsSha256,
  computeParamsSha256,
  type ReaderCheck,
  validateCalibrationArms,
} from './actions/broker';
import { buildRepairJobParameters, isActiveLifeCycleState } from './actions/rejudge';
import {
  classifyDatabricksError,
  databricksRequest,
  PLAIN_CATALOG_RE,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import type { KitEnv } from './kit';
import { parseJsonStrict } from './input-edits';
import {
  computeStudyLockDigest,
  computeValueCardDigest,
  rowToStudyRevision,
  validateArmsPlan,
  verifyStudyAccess,
} from './studies';
import { observedRounds } from './studio-rounds';
import { pilotJobParameter } from '../shared/study-calibration';
import { accessReport, ontologyAccessScope } from './studio-access';

type Env = KitEnv & { warehouse: string };
type Kind = StudioLaunchRecord['kind'];
const numericId = z.union([z.int().positive(), z.string().regex(/^[1-9]\d{0,17}$/)]).transform(String);
const metadata = z.object({
  job_id: numericId,
  run_id: numericId,
  start_time: z.unknown().optional(),
  tasks: z.unknown().optional(),
  job_parameters: z.array(z.object({ name: z.string().regex(/^[a-zA-Z0-9_]+$/) }).passthrough()),
  state: z.object({ life_cycle_state: z.string(), result_state: z.string().nullish() }),
});
const checkTasks = z.tuple([z.object({ task_key: z.literal('known_answer_check'), run_id: numericId })]);
const checkOutput = z.object({
  metadata: z.object({ job_id: numericId, job_run_id: numericId, run_id: numericId }),
  logs_truncated: z.literal(false),
  logs: z.string().max(1024 * 1024),
});

type VerifiedRun = z.infer<typeof metadata>;

// Output is untrusted and may be delayed, missing or truncated. Never return raw logs to a browser.
async function verifiedTaskOutput(api: ApiCall, run: VerifiedRun, taskId: string) {
  if (taskId === run.run_id) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      api('GET', '/api/2.2/jobs/runs/get-output', { run_id: taskId }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 3000);
      }),
    ]);
    const parsed = checkOutput.safeParse(response);
    if (!parsed.success) return;
    const { metadata: task, logs } = parsed.data;
    if (task.job_id !== run.job_id || task.job_run_id !== run.run_id || task.run_id !== taskId) return;
    return logs;
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}

type ReadOutput = (taskId: string) => Promise<string | undefined>;

// A successful task may have too little evidence to clear calibration. Only
// expose the bounded aggregate in its final report. A log can never grant an
// approval, set a score or stand in for the actual calibration receipt.
export function readGraderCheck(logs: string | undefined, runId: string, suite: string) {
  if (!logs) return;
  const line = logs.trimEnd().split('\n').pop();
  if (!line || !line.startsWith('{') || !line.includes('"calibration_precheck_v1"')) return;
  try {
    const data: unknown = parseJsonStrict(line, 'known-answer summary');
    const summary = z
      .object({
        job_run_id: numericId,
        suite: z.string(),
        suite_digest: z.string().regex(/^[a-f0-9]{64}$/),
        dry_run: z.literal(false),
        known_bad: z.int(),
        fp: z.int(),
        known_good: z.int(),
        calibration_precheck_v1: graderCheck,
      })
      .safeParse(data);
    if (!summary.success || summary.data.job_run_id !== runId || summary.data.suite !== suite) return;
    const result = summary.data.calibration_precheck_v1;
    if (
      result.tested !== summary.data.known_bad ||
      result.falsePasses !== summary.data.fp ||
      result.references !== summary.data.known_good
    )
      return;
    return { ...result, suiteDigest: summary.data.suite_digest };
  } catch {
    return;
  }
}

async function readCheckProgress(output: ReadOutput, run: VerifiedRun): Promise<StudioLaunchRecord['progress']> {
  const tasks = checkTasks.safeParse(run.tasks);
  if (!tasks.success) return;
  const logs = await output(tasks.data[0].run_id);
  if (!logs) return;
  let completed = -1;
  let total: number | undefined;
  for (const line of logs.split('\n').slice(0, -1)) {
    if (!line.startsWith('CAP_KNOWN_ANSWER_PROGRESS_V1 ')) continue;
    const fields = /^CAP_KNOWN_ANSWER_PROGRESS_V1 ([1-9]\d{0,17}) (0|[1-9]\d{0,3}) ([1-9]\d{0,3})\r?$/.exec(line);
    if (!fields || fields[1] !== run.run_id || Number(fields[2]) !== completed + 1) return;
    total ??= Number(fields[3]);
    if (Number(fields[3]) !== total || Number(fields[2]) > total) return;
    completed++;
  }
  return knownAnswerProgress.safeParse({ completed, total }).data;
}

const controlNames = z
  .array(z.object({ name: z.enum(['aa-null', 'known-bad', 'known-good-oracle-hint']) }))
  .min(2)
  .max(3);
const runTasks = z
  .array(
    z.object({
      task_key: z.string(),
      run_id: numericId,
      state: z.object({ life_cycle_state: z.string(), result_state: z.string().nullish() }),
    })
  )
  .max(32);

// The caller's warehouse permissions apply. Read counts from this workspace and run only.
// Usage may be unavailable or delayed. Never use it to decide whether the Job finished.
async function observedActivity(
  sql: SqlRunner,
  catalog: string,
  runId: string,
  names: string[],
  start: number,
  bySetup: boolean
) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const base = 'job-' + runId;
    const tags = names.map((name) => (name === 'current' ? base : base + '-' + name));
    const query = sql(
      "SELECT COUNT(DISTINCT request_tags['cap.run_id'], request_tags['cap.trial_id']), COUNT(*), " +
        'count_if(status_code >= 400), unix_millis(max(event_time))' +
        (bySetup ? ", request_tags['cap.run_id']" : '') +
        ' FROM IDENTIFIER(:usage) ' +
        'WHERE event_time >= timestamp_millis(CAST(:started AS BIGINT)) AND event_time <= current_timestamp() ' +
        "AND service_type = 'MODEL_SERVICE' AND array_contains(from_json(:tags, 'ARRAY<STRING>'), request_tags['cap.run_id']) " +
        "AND nullif(request_tags['cap.trial_id'], '') IS NOT NULL" +
        (bySetup ? " GROUP BY request_tags['cap.run_id']" : ''),
      { usage: catalog + '.cap_obs.gateway_requests', started: String(start), tags: JSON.stringify(tags) }
    );
    // The warehouse cancels a slow statement. A separate deadline also covers
    // a stalled network request so optional activity cannot hide the Job status.
    const rows = await Promise.race([
      query,
      new Promise<string[][]>((resolve) => {
        timeout = setTimeout(() => resolve([]), 6000);
      }),
    ]);
    if (!rows.length || rows.length > (bySetup ? names.length : 1)) return;
    const activity = new Map<string, z.infer<typeof calibrationActivity>>();
    for (const row of rows) {
      const key = bySetup ? names[tags.indexOf(row[4])] : 'total';
      const counts = row.slice(0, 4);
      if (!key || activity.has(key) || row.length !== (bySetup ? 5 : 4)) return;
      if (!counts.every((x) => typeof x === 'string' && /^\d{1,15}$/.test(x))) return;
      const [trialIds, requests, errors, lastRequestMs] = counts.map(Number);
      if (lastRequestMs < start || lastRequestMs > Date.now() + 60000) return;
      const parsed = calibrationActivity.safeParse({ trialIds, requests, errors, lastRequestMs });
      if (!parsed.success) return;
      activity.set(key, parsed.data);
    }
    return activity;
  } catch {
    return;
  } finally {
    clearTimeout(timeout);
  }
}

function runPhase(run: VerifiedRun) {
  if (
    run.state.result_state ||
    typeof run.start_time !== 'number' ||
    run.start_time > Date.now() + 60000 ||
    run.start_time < Date.now() - 86400000
  )
    return;
  const parent = run.state.life_cycle_state;
  const tasks = runTasks.safeParse(run.tasks ?? []);
  if (
    !tasks.success ||
    new Set(tasks.data.map((t) => t.task_key)).size !== tasks.data.length ||
    new Set(tasks.data.map((t) => t.run_id)).size !== tasks.data.length ||
    tasks.data.some((t) => t.run_id === run.run_id)
  )
    return;
  const ongoing = (key: string) =>
    tasks.data.find((t) => t.task_key === key && t.state.life_cycle_state === 'RUNNING' && !t.state.result_state);
  const harbor = ongoing('harbor');
  const scoringTasks = ['gate', 'quality', 'integrity', 'mlflow_run', 'review'];
  let phase: CalibrationStatus['phase'];
  if (parent === 'QUEUED' || parent === 'PENDING') phase = 'queued';
  else if (parent === 'TERMINATING') phase = 'finishing';
  else if (parent !== 'RUNNING') return;
  else if (ongoing('deploy_check')) phase = 'preflight';
  else if (harbor) phase = 'running';
  else if (scoringTasks.some(ongoing)) phase = 'scoring';
  else if (tasks.data.some((t) => t.task_key === 'harbor' && t.state.result_state === 'SUCCESS'))
    phase = tasks.data.some(
      (t) => scoringTasks.includes(t.task_key) && isActiveLifeCycleState(t.state.life_cycle_state)
    )
      ? 'scoring'
      : 'finishing';
  else return;
  return { jobId: run.job_id, phase, startedAtMs: run.start_time, harbor };
}

async function readCalibration(
  run: VerifiedRun,
  params: Record<string, string>,
  cases: number,
  output: ReadOutput,
  sql: SqlRunner,
  catalog: string
): Promise<CalibrationStatus | undefined> {
  const status = runPhase(run);
  if (
    !status ||
    !/^[1-5]$/.test(params.attempts) ||
    !/^[1-4]$/.test(params.n_concurrent) ||
    !params.arms ||
    params.arms.length > 32768
  )
    return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(params.arms);
  } catch {
    return;
  }
  const controls = controlNames.safeParse(parsed);
  if (!controls.success) return;
  const names = ['current', ...controls.data.map((a) => a.name)];
  if (new Set(names).size !== names.length || !names.includes('aa-null') || !names.includes('known-bad')) return;
  const basic = calibrationStatus.safeParse({
    ...status,
    cases,
    attempts: Number(params.attempts),
    setups: names.length,
    concurrency: Number(params.n_concurrent),
  });
  if (!basic.success || status.phase !== 'running' || !status.harbor) return basic.data;
  const [logs, usage] = await Promise.all([
    output(status.harbor.run_id),
    observedActivity(sql, catalog, run.run_id, names, status.startedAtMs, false),
  ]);
  const activity = usage?.get('total');
  const reports = observedRounds(logs, names, basic.data.attempts, cases);
  const roundsDone =
    reports &&
    Math.min(
      ...Array.from(reports.values(), (rounds) => {
        const blocked = rounds.findIndex(
          (r) => r.state === 'retrying' || r.state === 'error' || ('remaining' in r && r.remaining)
        );
        return blocked === -1 ? rounds.length : blocked;
      })
    );
  return { ...basic.data, ...(activity && { activity }), ...(roundsDone && { roundsDone }) };
}

async function readMeasurement(
  run: VerifiedRun,
  params: Record<string, string>,
  history: Awaited<ReturnType<typeof receipts>>,
  output: ReadOutput,
  sql: SqlRunner,
  catalog: string
): Promise<MeasurementStatus | undefined> {
  const status = runPhase(run);
  const { plan, cases } = history;
  const concurrency = plan.n_concurrent ?? 2;
  if (!status || params.attempts !== String(plan.attempts) || params.n_concurrent !== String(concurrency)) return;
  const names = measurementSetupNames(plan);
  const basic = measurementStatus.safeParse({
    ...status,
    cases,
    attempts: plan.attempts,
    concurrency,
    setups: names.map((name) => ({ name })),
  });
  if (!basic.success || status.phase !== 'running' || !status.harbor) return basic.data;
  const [logs, usage] = await Promise.all([
    output(status.harbor.run_id),
    observedActivity(sql, catalog, run.run_id, names, status.startedAtMs, true),
  ]);
  // The paired runner omits exception types. Preserve the count and let the
  // existing round parser validate sequence, retry and remaining exclusions.
  const roundLogs = history.paired
    ? logs?.replace(
        /^(\[(?:current|modeled-data)\] \[round \d{1,3}\] re-running [1-9]\d{0,2} excluded trials)(?=\r?\n)/gm,
        '$1 (other)'
      )
    : logs;
  const reports = observedRounds(roundLogs, names, plan.attempts, cases);
  for (const setup of basic.data.setups) {
    const rounds = reports?.get(setup.name);
    if (rounds?.length) setup.rounds = rounds;
    const activity = usage?.get(setup.name);
    if (activity) setup.activity = activity;
  }
  return basic.data;
}

// Keep the broker's serialization order when recomputing its audit hash.
function matchesPlanArms(
  value: unknown,
  plan: StudyArmsPlan,
  calibration: boolean
): value is ReturnType<typeof projectStudyArmsPlanToBrokerArms> {
  // Controls replace the candidates during calibration. Keep their original
  // serialized fields for the exact dispatch hash below.
  if (calibration) return controlNames.safeParse(value).success;
  return isDeepStrictEqual(value, projectStudyArmsPlanToBrokerArms(plan));
}

// Only query activity tags for the sealed setups. Never return Job arguments,
// commands, headers, or a name taken directly from an unverified log line.
function sameSetups(plan: StudyArmsPlan, run: VerifiedRun, params: Record<string, string>, action: Audit) {
  try {
    const calibration = action.kind === 'calibration';
    if ((params.arms?.length ?? 0) > 32768) return false;
    const arms: unknown = JSON.parse(params.arms || '[]');
    if (!matchesPlanArms(arms, plan, calibration)) return false;
    const price = action.estimate === 'unknown' ? null : Number(action.estimate);
    const policy = [action.allowSyntheticNames, action.restrictedSandbox, action.controlledQuery] as const;
    // An omitted setting in the sealed plan inherits the Job default at launch.
    // The effective value alone cannot distinguish that default from an override.
    const inherited = (key: string) => {
      const original = run.job_parameters.find((entry) => entry.name === key)?.default;
      return typeof original === 'string' && original.length > 0 && params[key] === original;
    };
    // The broker hashes the full calibrated digest at confirmation. Rebuild
    // that exact payload. The audit label alone contains only a short prefix.
    const submitted: LaunchEvalRunInput = {
      job_key: plan.job_key,
      suite: params.suite,
      attempts: calibration ? Number(params.attempts) : plan.attempts,
      n_concurrent: Number(params.n_concurrent),
      arms,
      ...(plan.current_model ? { model: plan.current_model } : {}),
      ...(plan.reasoning_effort ? { reasoning_effort: plan.reasoning_effort } : {}),
      ...(plan.shipped_components === 'none' ? EXPLICIT_COMPONENTS : {}),
      study_id: params.study_id,
      study_revision: Number(params.study_revision),
      study_lock_digest: params.study_lock_digest,
      value_card_digest: params.value_card_digest,
      ...(params.study_suite_digest && { study_suite_digest: params.study_suite_digest }),
      ...(calibration && { calibration_mode: true }),
      study_run_kind: calibration ? 'calibration' : 'measurement',
    };
    if (plan.arms[0]?.reader_pair) {
      if (calibration) validateCalibrationArms(arms);
      else if (submitted.n_concurrent !== plan.n_concurrent) return false;
      // Reader launches have an explicit model and no independent access
      // check or setup overrides. Ignore only empty Job defaults and the
      // harness selector checked below.
      const actual = Object.fromEntries(
        Object.entries(params).filter(([key, value]) => key !== 'agent' && value !== '')
      );
      if (
        !isDeepStrictEqual(actual, buildJobParameters(submitted)) ||
        action.summary !== buildParamsSummary(submitted, price, ...policy).summary
      )
        return false;
    }
    return (
      !!action.estimate &&
      (price === null || (Number.isFinite(price) && price >= 0)) &&
      ((calibration && !params.study_suite_digest) || /^[a-f0-9]{64}$/.test(params.study_suite_digest)) &&
      (arms.length > 0 ? JSON.stringify(arms) === params.arms : !params.arms) &&
      (params.shipped_components || 'config') === (plan.shipped_components ?? 'config') &&
      (params.variant || '') === (plan.shipped_components === 'none' ? EXPLICIT_COMPONENTS.variant : '') &&
      (plan.current_model ? params.model === plan.current_model : inherited('model')) &&
      (plan.reasoning_effort
        ? params.reasoning_effort === plan.reasoning_effort
        : plan.job_key === 'cap_harbor_codex'
          ? inherited('reasoning_effort')
          : !params.reasoning_effort) &&
      (!params.agent || params.agent === (plan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code')) &&
      !params.skills &&
      !params.mcp_servers &&
      !params.subagents_dir &&
      computeParamsSha256(submitted, price, ...policy) === action.hash
    );
  } catch {
    return false;
  }
}
const jobIdentity = z.object({
  job_id: numericId,
  settings: z.object({ name: z.string(), run_as: z.object({ service_principal_name: z.string() }) }),
});
type Audit = {
  reservation: string;
  kind: Kind;
  start: string;
  target: string;
  hash: string;
  summary: string;
  estimate: string;
  terminal?: string;
  runId?: string;
  readerCheck?: ReaderCheck;
  allowSyntheticNames?: true;
  restrictedSandbox?: true;
  controlledQuery?: true;
  replacesChecks?: string[];
};

async function receipts(sql: SqlRunner, env: Env, id: string) {
  const { user } = await verifyStudyAccess(sql, env, 'require-approver');
  const rows = await sql(
    `SELECT ${STUDY_SPECS_EXPLICIT_COLUMNS.join(', ')} FROM IDENTIFIER(:specs)
     WHERE study_id = :id ORDER BY revision_num DESC, created_at DESC LIMIT 2`,
    { specs: env.catalog + '.' + STUDY_SPECS_TABLE, id }
  );
  if (!rows.length || rows[0][1] === rows[1]?.[1]) throw new Error('Ambiguous study');
  const study = rowToStudyRevision(rows[0]);
  const { value_card, value_card_digest, study_lock_digest, claims_matrix, metrics, environment, arms_plan } = study;
  if (
    study.study_id !== id ||
    !['study_locked', 'calibrated', 'running', 'completed'].includes(study.status) ||
    !value_card ||
    !value_card_digest ||
    !study_lock_digest ||
    !claims_matrix?.suite_name ||
    !metrics ||
    !environment ||
    !arms_plan ||
    studioEffortError(arms_plan) ||
    computeValueCardDigest(value_card) !== value_card_digest ||
    computeStudyLockDigest({ value_card_digest, claims_matrix, metrics, environment, arms_plan }) !== study_lock_digest
  )
    throw new Error('Unverified study');

  // Inspect the original seal before projection. Dropping a malformed pin
  // must never turn a two-reader measurement into a classic tool study.
  const paired = 'reader_pair' in arms_plan || arms_plan.arms.some((arm) => 'reader_pair' in arm);
  if (
    paired &&
    (!arms_plan.n_concurrent ||
      !defaultStudioEnvironment(environment) ||
      !isDeepStrictEqual(validateArmsPlan(arms_plan, env.catalog), arms_plan))
  )
    throw new Error('Unverified reader plan');
  const protectedPair =
    paired && claims_matrix.measurement_mode === 'pilot' && protectedQuestions(claims_matrix)
      ? arms_plan.arms[0].reader_pair
      : undefined;

  // Audit success means dispatch only. Pair each reservation with its own outcome before choosing
  // the latest launch. An unresolved reservation, even an older one, must never look like absence.
  const actions = await sql(
    `SELECT action_id, CAST(unix_micros(clicked_at) AS STRING), action_name, target_resource, params_sha256,
            params_summary, status, result_run_id, error_code, COUNT(*) OVER () AS total,
            COALESCE(CAST(estimated_cost_usd AS STRING), 'unknown')
       FROM IDENTIFIER(:actions)
      WHERE clicked_by = :user AND clicked_by = current_user()
        AND action_name IN ('launch_eval_run','launch_known_answer')
        AND array_contains(split(params_summary,' '), :study)
        AND array_contains(split(params_summary,' '), :revision)
      ORDER BY clicked_at, action_id, CASE WHEN status = 'started' THEN 0 ELSE 1 END LIMIT 101`,
    {
      actions: env.catalog + '.' + APP_ACTIONS_TABLE,
      user,
      study: 'study=' + id,
      revision: 'study_rev=' + study.revision_num,
    }
  );
  if (actions.length > 100 || actions.some((r) => Number(r[9]) !== actions.length))
    throw new Error('Incomplete history');
  const byAction = new Map<string, Audit>();
  for (const [action, at, name, target, hash, summary, status, runId, error, , estimate] of actions) {
    const fields = summary.split(' ');
    if (
      !action ||
      !['launch_known_answer', 'launch_eval_run'].includes(name) ||
      !/^\d+$/.test(at) ||
      !fields.includes('study_lock=' + study_lock_digest.slice(0, 12)) ||
      !fields.includes('study=' + id) ||
      !fields.includes('study_rev=' + study.revision_num) ||
      !/^[a-f0-9]{64}$/.test(hash)
    )
      throw new Error('Invalid reservation');
    const known = name === 'launch_known_answer';
    if (known && fields.includes('dry_run=true')) continue;
    const kind = known ? 'known_answer' : fields.includes('study_run_kind=calibration') ? 'calibration' : 'measurement';
    const key = known ? 'cap_known_answer' : arms_plan.job_key;
    const readerPins = fields.filter((field) => field.startsWith('isolated_readers='));
    // Legacy checks have neither disclosure nor pair. Never infer verification
    // from the sealed pair alone or accept either field on an ordinary check.
    const verification = fields.filter((field) => field.startsWith('verify_before_launch='));
    const names = fields.filter((field) => field.startsWith('synthetic_names='));
    const scopes = fields.filter((field) => field.startsWith('restricted_sandbox='));
    const queries = fields.filter((field) => /^controlled[_-]?query(?:=|$)/i.test(field));
    const allowSyntheticNames = names.length ? (true as const) : undefined;
    const restrictedSandbox = scopes.length ? (true as const) : undefined;
    const controlledQuery = queries.length ? (true as const) : undefined;
    const readerCheck =
      known && protectedPair && verification.length
        ? { pair: protectedPair, allowSyntheticNames, restrictedSandbox, controlledQuery }
        : undefined;
    const expectedPair = paired && kind === 'measurement' ? arms_plan.arms[0].reader_pair : readerCheck?.pair;
    if (
      target.split(':')[0] !== key ||
      !fields.includes('job=' + key) ||
      (!fields.includes('suite=' + claims_matrix.suite_name) && !fields.some((f) => f.startsWith('suites='))) ||
      (!known && !fields.includes('study_run_kind=' + kind)) ||
      !isDeepStrictEqual(verification, readerCheck ? ['verify_before_launch=true'] : []) ||
      ((allowSyntheticNames || restrictedSandbox) &&
        (!protectedPair || !(readerCheck || kind === 'measurement') || (allowSyntheticNames && restrictedSandbox))) ||
      !isDeepStrictEqual(names, allowSyntheticNames ? ['synthetic_names=true'] : []) ||
      !isDeepStrictEqual(scopes, restrictedSandbox ? ['restricted_sandbox=true'] : []) ||
      (controlledQuery &&
        (!restrictedSandbox ||
          arms_plan.job_key !== 'cap_harbor_codex' ||
          !isDeepStrictEqual(queries, ['controlled_query=true']))) ||
      !isDeepStrictEqual(readerPins, expectedPair ? ['isolated_readers=' + expectedPair] : []) ||
      !matchesStudioEffort(summary, known ? undefined : arms_plan.reasoning_effort)
    )
      throw new Error('Wrong configuration');
    const prev = byAction.get(action);
    if (status === 'started' && !prev) {
      // Correlate only the observed reservation and its verified refusal.
      // Keep the raw action identifier and caller out of the response.
      const reservation = createHash('sha256')
        .update(JSON.stringify([user, study_lock_digest, action, at, kind, hash]))
        .digest('hex');
      byAction.set(action, {
        kind,
        start: at,
        target,
        hash,
        summary,
        estimate,
        reservation,
        readerCheck,
        allowSyntheticNames,
        restrictedSandbox,
        controlledQuery,
      });
    } else if (
      prev &&
      !prev.terminal &&
      prev.kind === kind &&
      prev.target === target &&
      prev.hash === hash &&
      (!paired || prev.summary === summary) &&
      prev.estimate === estimate &&
      ['succeeded', 'failed', 'refused'].includes(status)
    ) {
      prev.terminal =
        error === 'PARTIAL_GROUP_LAUNCH'
          ? 'partial'
          : status === 'succeeded' && fields.some((f) => f.startsWith('suites='))
            ? 'unverified_group'
            : status;
      prev.runId = runId;
    } else throw new Error('Mismatched outcome');
  }
  const latest = new Map<Kind, Audit>();
  const refusedReservations: string[] = [];
  for (const action of byAction.values()) {
    if (action.terminal === 'refused') {
      refusedReservations.push(action.reservation);
      continue;
    }
    const prior = latest.get(action.kind);
    if (
      prior &&
      (prior.start === action.start ||
        prior.terminal !== 'succeeded' ||
        prior.controlledQuery !== action.controlledQuery)
    )
      throw new Error('Conflicting launches');
    if (prior && action.readerCheck) {
      if (
        !prior.readerCheck ||
        prior.allowSyntheticNames !== action.allowSyntheticNames ||
        prior.restrictedSandbox !== action.restrictedSandbox ||
        prior.target !== action.target ||
        !prior.runId ||
        !numericId.safeParse(prior.runId).success ||
        prior.runId === action.runId ||
        (action.runId && prior.replacesChecks?.includes(action.runId))
      )
        throw new Error('Unverified retry');
      action.readerCheck.retryAfter = prior.runId;
      action.replacesChecks = [...(prior.replacesChecks ?? []), prior.runId];
    }
    const known = latest.get('known_answer');
    if (
      action.kind === 'measurement' &&
      (action.allowSyntheticNames !== known?.allowSyntheticNames ||
        action.restrictedSandbox !== known?.restrictedSandbox ||
        action.controlledQuery !== known?.controlledQuery)
    )
      throw new Error('Mismatched reader visibility policy');
    latest.set(action.kind, action);
  }
  return {
    identity: {
      studyId: id,
      revision: study.revision_num,
      studyLockDigest: study_lock_digest,
      valueCardDigest: value_card_digest,
      ...(refusedReservations.length ? { refusedReservations } : {}),
    },
    suite: claims_matrix.suite_name,
    ...(claims_matrix.measurement_mode === 'pilot' && {
      pilot: pilotJobParameter(
        id,
        study.revision_num,
        value_card_digest,
        study_lock_digest,
        claims_matrix.sealed_suite_digest ?? ''
      ),
    }),
    cases: claims_matrix.rows.length,
    job: arms_plan.job_key,
    plan: arms_plan,
    paired,
    latest,
  };
}

// Harbor emits one parent-run marker after checking both readers in round
// one. A partial line, duplicate or conflicting report cannot explain a stop.
function pairedLookupStopped(logs: string | undefined, runId: string) {
  const prefix = 'CAP_ONTOLOGY_LOOKUP_V1';
  const lines = logs?.split(/\r?\n/);
  if (!lines || lines.pop()?.startsWith(prefix)) return false;
  const markers = lines.filter((line) => line.startsWith(prefix));
  return markers.length === 1 && markers[0] === `${prefix} job-${runId} unverified`;
}

// The caller cannot supply a run ID. Only look up targets selected by the caller's OBO audit and sealed study.
async function statusOf(
  action: Audit,
  history: Awaited<ReturnType<typeof receipts>>,
  env: Env,
  api: ApiCall,
  jobs: Map<string, Promise<unknown>>,
  usage: SqlRunner
): Promise<StudioLaunchRecord> {
  const { kind, terminal, runId } = action;
  if (terminal === 'partial') return { kind, status: 'partial', runId: null };
  if (!terminal) return { kind, status: 'pending', runId: null, reservation: action.reservation };
  if (terminal !== 'succeeded' || !runId) return { kind, status: 'unknown', runId: null };
  const { identity, suite } = history;
  const key = kind === 'known_answer' ? 'cap_known_answer' : history.job;
  const [jobKey, jobId, extra] = action.target.split(':');
  if (
    !env.evalAppId ||
    jobKey !== key ||
    extra !== undefined ||
    !numericId.safeParse(jobId).success ||
    !numericId.safeParse(runId).success
  )
    throw new Error('Invalid target');
  // Calibration and measurement can target the same Job. Share only the concurrent
  // metadata request, still checking each target before fetching its individual run.
  const lookup = jobs.get(jobId) ?? api('GET', '/api/2.2/jobs/get', { job_id: jobId });
  jobs.set(jobId, lookup);
  const job = jobIdentity.parse(await lookup);
  if (
    job.job_id !== jobId ||
    job.settings.name !== EXPECTED_BROKER_JOB_NAMES[key] ||
    job.settings.run_as.service_principal_name !== env.evalAppId
  )
    throw new Error('Unverified job');
  const run = metadata.parse(await api('GET', '/api/2.2/jobs/runs/get', { run_id: runId }));
  if (
    run.run_id !== runId ||
    run.job_id !== jobId ||
    new Set(run.job_parameters.map((p) => p.name)).size !== run.job_parameters.length
  )
    throw new Error('Wrong run');
  const params = buildRepairJobParameters(run.job_parameters);
  if (params.suite !== suite) throw new Error('Different suite');
  // Reader scope is authenticated by the sealed profile and audited launch.
  // Neither Job accepts a policy override, even when it matches the marker.
  if (
    history.paired &&
    [
      'restricted_sandbox',
      'restrictedSandbox',
      'controlled_query',
      'controlledQuery',
      'synthetic_names',
      'allow_synthetic_names',
      'allowSyntheticNames',
      'broadMetastoreOwner',
      'broad_metastore_owner',
    ].some((key) => key in params)
  )
    throw new Error('Unexpected reader policy parameter');
  const expected = ontologyAccessScope(history.plan);
  // Pre-upgrade jobs without a named domain have no check on record.
  if ((params.ontology_access || history.plan.ontology_domain) && params.ontology_access !== expected)
    throw new Error('Different access check');
  const matched =
    kind === 'known_answer' ||
    (kind === 'calibration' && key !== 'cap_harbor_codex' && !history.paired) ||
    sameSetups(history.plan, run, params, action);
  if (kind === 'known_answer') {
    // Recompute the full broker hash using the sealed
    // identity and actual run parameters. The shortened digest in the audit text alone is insufficient.
    const check = {
      job_key: 'cap_known_answer' as const,
      suite,
      check_id: params.check_id || undefined,
      suite_digest: params.suite_digest || undefined,
      study_id: identity.studyId,
      study_revision: identity.revision,
      study_lock_digest: identity.studyLockDigest,
      value_card_digest: identity.valueCardDigest,
    };
    if (
      params.dry_run !== 'false' ||
      (params.study_pilot || undefined) !== history.pilot ||
      (history.pilot && (params.check_id || params.suite_digest || params.sandbox_check || params.diagnose_lookup)) ||
      computeKnownAnswerParamsSha256(check, action.readerCheck) !== action.hash ||
      (action.readerCheck &&
        buildKnownAnswerParamsSummary(
          check,
          action.readerCheck.pair,
          action.allowSyntheticNames,
          action.restrictedSandbox,
          action.controlledQuery
        ).summary !== action.summary) ||
      (history.paired &&
        (params.arms ||
          params.reader_pair ||
          params.mcp_servers ||
          params.mcp_tools ||
          params.sandbox_check ||
          params.diagnose_lookup))
    )
      throw new Error('Different check');
  } else if (
    params.study_id !== identity.studyId ||
    params.study_revision !== String(identity.revision) ||
    params.study_lock_digest !== identity.studyLockDigest ||
    params.value_card_digest !== identity.valueCardDigest ||
    params.study_run_kind !== kind ||
    ((history.paired || kind === 'calibration' || history.pilot) && !matched) ||
    (history.pilot && kind === 'calibration') ||
    params.measurement_group
  )
    throw new Error('Different study');
  const state = run.state;
  const status = isActiveLifeCycleState(state.life_cycle_state)
    ? 'running'
    : state.life_cycle_state === 'TERMINATED' && state.result_state === 'SUCCESS'
      ? 'succeeded'
      : ['SKIPPED', 'INTERNAL_ERROR', 'TERMINATED'].includes(state.life_cycle_state) ||
          ['FAILED', 'CANCELED', 'TIMEDOUT'].includes(state.result_state ?? '')
        ? 'failed'
        : 'unknown';
  let logs: string | undefined;
  const output: ReadOutput = async (id) => {
    logs = await verifiedTaskOutput(api, run, id);
    return logs;
  };
  const progress =
    kind === 'known_answer' && state.life_cycle_state === 'RUNNING' ? await readCheckProgress(output, run) : undefined;
  const calibration =
    kind === 'calibration' && status === 'running'
      ? await readCalibration(run, params, history.cases, output, usage, env.catalog)
      : undefined;
  const measurement =
    kind === 'measurement' && status === 'running' && matched
      ? await readMeasurement(run, params, history, output, usage, env.catalog)
      : undefined;
  const latest =
    history.latest.get('measurement') ?? history.latest.get('calibration') ?? history.latest.get('known_answer');
  let grader: StudioLaunchRecord['grader'];
  // An explicit digest overrides the one Harbor computed from its references.
  // It cannot attest which tasks actually ran.
  if (kind === 'known_answer' && status === 'succeeded' && latest === action && !params.suite_digest) {
    const tasks = runTasks.safeParse(run.tasks).data;
    if (
      tasks?.length === 1 &&
      tasks[0].task_key === 'known_answer_check' &&
      tasks[0].state.life_cycle_state === 'TERMINATED' &&
      tasks[0].state.result_state === 'SUCCESS'
    ) {
      grader = readGraderCheck(await output(tasks[0].run_id), runId, suite);
    }
  }
  let access: StudioLaunchRecord['access'];
  const readerFailure =
    history.paired &&
    kind === 'measurement' &&
    state.life_cycle_state === 'TERMINATED' &&
    state.result_state === 'FAILED';
  const environmentFailure =
    kind === 'known_answer' &&
    history.pilot &&
    !history.paired &&
    !expected &&
    history.plan.arms.some((arm) => arm.runtime_image || arm.mcp_servers) &&
    state.life_cycle_state === 'TERMINATED' &&
    state.result_state === 'FAILED';
  if (latest === action && (environmentFailure || readerFailure || (expected && params.ontology_access === expected))) {
    let taskEnded = false;
    if (status !== 'unknown' && logs === undefined) {
      const tasks = runTasks.safeParse(run.tasks).data;
      const key = kind === 'known_answer' ? 'known_answer_check' : 'harbor';
      const task = tasks?.find((t) => t.task_key === key);
      if (
        tasks &&
        task &&
        task.state.life_cycle_state === 'TERMINATED' &&
        (!(readerFailure || environmentFailure) || task.state.result_state === 'FAILED') &&
        (!environmentFailure || tasks.length === 1) &&
        new Set(tasks.map((t) => t.run_id)).size === tasks.length &&
        new Set(tasks.map((t) => t.task_key)).size === tasks.length &&
        !tasks.some((t) => t.run_id === run.run_id) &&
        matched
      ) {
        taskEnded = true;
        await output(task.run_id);
      }
    }
    if (expected) access = accessReport(logs, expected, status === 'running' && !taskEnded);
  }
  const lookupStopped =
    kind === 'measurement' &&
    status === 'failed' &&
    (readerFailure
      ? pairedLookupStopped(logs, runId)
      : expected && logs?.split(/\r?\n/).includes(`CAP_ONTOLOGY_LOOKUP_V1 job-${runId} unverified`));
  const issue = environmentFailure ? readEnvironmentIssue(logs, runId) : undefined;
  const stopped: StudioLaunchRecord['stopped'] =
    kind === 'measurement' && status === 'failed'
      ? {
          jobId,
          reason:
            state.result_state === 'CANCELED'
              ? 'cancelled'
              : state.result_state === 'TIMEDOUT'
                ? 'timeout'
                : state.life_cycle_state === 'SKIPPED'
                  ? 'skipped'
                  : lookupStopped
                    ? 'lookup_unverified'
                    : 'failed',
        }
      : undefined;
  return {
    kind,
    status,
    runId,
    ...(action.replacesChecks && status !== 'unknown' && { replacesChecks: action.replacesChecks }),
    ...(issue && { environmentIssue: issue }),
    ...(progress && { progress }),
    ...(grader && { grader }),
    ...(calibration && { calibration }),
    ...(measurement && { measurement }),
    ...(access && { access }),
    ...(stopped && { stopped }),
  };
}

// Display-only. A log cannot supply positive evidence or authorize a retry.
export function readEnvironmentIssue(logs: string | undefined, runId: string) {
  const prefix = 'CAP_STUDY_ENVIRONMENT_V1 ';
  const lines = logs?.split(/\r?\n/);
  if (!lines || lines.pop()?.startsWith(prefix)) return;
  const markers = lines.filter((line) => line.startsWith(prefix));
  if (markers.length !== 1 || !markers[0].startsWith(prefix + runId + ' ')) return;
  return environmentIssue.safeParse(markers[0].slice(prefix.length + runId.length + 1)).data;
}

type LaunchDeps = { oboRunSql?: SqlRunner; spApiCall?: ApiCall };

// The panel and the assistant use the same caller-scoped reservation and Job checks.
// A tool cannot choose a run ID, workspace or principal.
export async function readStudioLaunchHistory(req: Request, asUser: AsUser, env: Env, id: string, deps: LaunchDeps) {
  if (!STUDY_ID_RE.test(id) || !PLAIN_CATALOG_RE.test(env.catalog) || !env.warehouse || !env.evalAppId?.trim())
    throw new ActionRefused('Invalid study or workspace.', 400, 'Reopen the study in its workspace.');
  const sql: SqlRunner = deps.oboRunSql ?? ((statement, params) => runSqlStatement(env.warehouse, statement, params));
  const history = await asUser(req, () => receipts(sql, env, id));
  const usage: SqlRunner = (statement, params) =>
    asUser(req, () =>
      deps.oboRunSql
        ? deps.oboRunSql(statement, params)
        : runSqlStatement(env.warehouse, statement, params, databricksRequest, {
            waitTimeout: '5s',
            poll: false,
            cancelOnTimeout: true,
          })
    );
  const jobs = new Map<string, Promise<unknown>>();
  const launches = await Promise.all(
    [...history.latest.values()].map((entry) =>
      statusOf(entry, history, env, deps.spApiCall ?? databricksRequest, jobs, usage)
    )
  );
  // Match the audit bit in broker and readiness checks. The public progress contract lives
  // on /reader-access, including the controller's actual visibility result.
  return {
    ...studioLaunchHistory.parse({ ...history.identity, launches }),
    ...(history.latest.get('known_answer')?.allowSyntheticNames && { knownAnswerSyntheticNames: true as const }),
    ...(history.latest.get('known_answer')?.restrictedSandbox && { knownAnswerRestrictedSandbox: true as const }),
    ...(history.latest.get('known_answer')?.controlledQuery && { knownAnswerControlledQuery: true as const }),
  };
}

export function registerStudioLaunchHistory(app: Application, asUser: AsUser, env: Env, deps: LaunchDeps = {}) {
  app.get('/api/cc/studies/:id/launch-history', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    try {
      const {
        knownAnswerSyntheticNames: _policy,
        knownAnswerRestrictedSandbox: _sandbox,
        knownAnswerControlledQuery: _controlledQuery,
        ...history
      } = await readStudioLaunchHistory(req, asUser, env, id, deps);
      res.json(history);
    } catch (e) {
      const unauthenticated =
        typeof e === 'object' &&
        e !== null &&
        (('status' in e && e.status === 401) || ('statusCode' in e && e.statusCode === 401));
      const status = unauthenticated
        ? 401
        : classifyDatabricksError(e) === 'permission_denied'
          ? 403
          : e instanceof ActionRefused
            ? e.status
            : 503;
      res.status(status).json({ error: 'Could not verify recent study activity.' });
    }
  });
}
