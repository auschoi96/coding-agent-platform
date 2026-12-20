import type { Application } from 'express';
import { z } from 'zod';
import { knownAnswerProgress, studioLaunchHistory, type StudioLaunchRecord } from '../shared/studio-launch-history';
import { STUDY_ID_RE, STUDY_SPECS_EXPLICIT_COLUMNS, STUDY_SPECS_TABLE } from '../shared/study-types';
import {
  ActionRefused,
  APP_ACTIONS_TABLE,
  EXPECTED_BROKER_JOB_NAMES,
  computeKnownAnswerParamsSha256,
  resolveCurrentUserObo,
  verifyApproverObo,
} from './actions/broker';
import { buildRepairJobParameters, isActiveLifeCycleState } from './actions/rejudge';
import {
  databricksRequest,
  PLAIN_CATALOG_RE,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import type { KitEnv } from './kit';
import { computeStudyLockDigest, computeValueCardDigest, rowToStudyRevision } from './studies';

type Env = KitEnv & { warehouse: string };
type Kind = StudioLaunchRecord['kind'];
const numericId = z.union([z.int().positive(), z.string().regex(/^[1-9]\d{0,17}$/)]).transform(String);
const metadata = z.object({
  job_id: numericId,
  run_id: numericId,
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

// Output is untrusted and may be delayed, missing or truncated. Only expose a contiguous
// series from this Job's counter. Completion and permission to launch still require Job state.
async function readCheckProgress(api: ApiCall, run: z.infer<typeof metadata>): Promise<StudioLaunchRecord['progress']> {
  const tasks = checkTasks.safeParse(run.tasks);
  if (!tasks.success) return;
  const taskId = tasks.data[0].run_id;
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
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}
const jobIdentity = z.object({
  job_id: numericId,
  settings: z.object({ name: z.string(), run_as: z.object({ service_principal_name: z.string() }) }),
});
type Audit = { kind: Kind; start: string; target: string; hash: string; terminal?: string; runId?: string };

async function receipts(sql: SqlRunner, env: Env, id: string) {
  const user = await resolveCurrentUserObo(sql);
  await verifyApproverObo(sql, env.workspaceId, env.target);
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
    computeValueCardDigest(value_card) !== value_card_digest ||
    computeStudyLockDigest({ value_card_digest, claims_matrix, metrics, environment, arms_plan }) !== study_lock_digest
  )
    throw new Error('Unverified study');

  // Audit success means dispatch only. Pair each reservation with its own outcome before choosing
  // the latest launch. An unresolved reservation, even an older one, must never look like absence.
  const actions = await sql(
    `SELECT action_id, CAST(unix_micros(clicked_at) AS STRING), action_name, target_resource, params_sha256,
            params_summary, status, result_run_id, error_code, COUNT(*) OVER () AS total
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
  for (const [action, at, name, target, hash, summary, status, runId, error] of actions) {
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
    if (
      target.split(':')[0] !== key ||
      !fields.includes('job=' + key) ||
      (!fields.includes('suite=' + claims_matrix.suite_name) && !fields.some((f) => f.startsWith('suites='))) ||
      (!known && !fields.includes('study_run_kind=' + kind))
    )
      throw new Error('Wrong configuration');
    const prev = byAction.get(action);
    if (status === 'started' && !prev) {
      byAction.set(action, { kind, start: at, target, hash });
    } else if (
      prev &&
      !prev.terminal &&
      prev.kind === kind &&
      prev.target === target &&
      prev.hash === hash &&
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
  for (const action of byAction.values()) {
    if (action.terminal === 'refused') continue;
    const prior = latest.get(action.kind);
    if (prior && (prior.start === action.start || prior.terminal !== 'succeeded'))
      throw new Error('Conflicting launches');
    latest.set(action.kind, action);
  }
  return {
    identity: {
      studyId: id,
      revision: study.revision_num,
      studyLockDigest: study_lock_digest,
      valueCardDigest: value_card_digest,
    },
    suite: claims_matrix.suite_name,
    job: arms_plan.job_key,
    latest,
  };
}

// The caller cannot supply a run ID. Only look up targets selected by the caller's OBO audit and sealed study.
async function statusOf(
  action: Audit,
  history: Awaited<ReturnType<typeof receipts>>,
  env: Env,
  api: ApiCall
): Promise<StudioLaunchRecord> {
  const { kind, terminal, runId } = action;
  if (terminal === 'partial') return { kind, status: 'partial', runId: null };
  if (terminal !== 'succeeded' || !runId) return { kind, status: terminal ? 'unknown' : 'pending', runId: null };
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
  const job = jobIdentity.parse(await api('GET', '/api/2.2/jobs/get', { job_id: jobId }));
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
  if (kind === 'known_answer') {
    // The check receives no study parameters. Recompute the full broker hash using the sealed
    // identity and actual run parameters. The shortened digest in the audit text alone is insufficient.
    const hash = computeKnownAnswerParamsSha256({
      job_key: 'cap_known_answer',
      suite,
      check_id: params.check_id || undefined,
      suite_digest: params.suite_digest || undefined,
      study_id: identity.studyId,
      study_revision: identity.revision,
      study_lock_digest: identity.studyLockDigest,
      value_card_digest: identity.valueCardDigest,
    });
    if (params.dry_run !== 'false' || hash !== action.hash) throw new Error('Different check');
  } else if (
    params.study_id !== identity.studyId ||
    params.study_revision !== String(identity.revision) ||
    params.study_lock_digest !== identity.studyLockDigest ||
    params.value_card_digest !== identity.valueCardDigest ||
    params.study_run_kind !== kind ||
    params.measurement_group
  )
    throw new Error('Different study');
  const state = run.state;
  const status = isActiveLifeCycleState(state.life_cycle_state)
    ? 'running'
    : state.life_cycle_state === 'TERMINATED' && state.result_state === 'SUCCESS'
      ? 'succeeded'
      : ['FAILED', 'CANCELED', 'TIMEDOUT'].includes(state.result_state ?? '')
        ? 'failed'
        : 'unknown';
  const progress =
    kind === 'known_answer' && state.life_cycle_state === 'RUNNING' ? await readCheckProgress(api, run) : undefined;
  return { kind, status, runId, ...(progress && { progress }) };
}

export function registerStudioLaunchHistory(
  app: Application,
  asUser: AsUser,
  env: Env,
  deps: { oboRunSql?: SqlRunner; spApiCall?: ApiCall } = {}
) {
  app.get('/api/cc/studies/:id/launch-history', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (!STUDY_ID_RE.test(id) || !PLAIN_CATALOG_RE.test(env.catalog) || !env.warehouse || !env.evalAppId?.trim()) {
      res.status(400).json({ error: 'Invalid study or workspace.' });
      return;
    }
    try {
      const sql: SqlRunner =
        deps.oboRunSql ?? ((statement, params) => runSqlStatement(env.warehouse, statement, params));
      const history = await asUser(req, () => receipts(sql, env, id));
      const launches = await Promise.all(
        [...history.latest.values()].map((entry) => statusOf(entry, history, env, deps.spApiCall ?? databricksRequest))
      );
      res.json(studioLaunchHistory.parse({ ...history.identity, launches }));
    } catch (e) {
      res
        .status(e instanceof ActionRefused ? e.status : 503)
        .json({ error: 'Could not verify recent study activity.' });
    }
  });
}
