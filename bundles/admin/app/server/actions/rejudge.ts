// Re-judge action: repairs ONLY the `gate` task of an existing kit eval Job run.
//
// Security & correctness invariants:
// 1. Reuses Measure's exact caller identity & permission checks:
//    - CSRF (`X-CAP-Request: 1`) + JSON content-type (enforced in routes.ts)
//    - `CAP_ALLOW_EVAL_LAUNCH === 'true'`
//    - OBO `SELECT current_user()` (rejects SP UUIDs)
//    - OBO `is_account_group_member('cap-approvers-<workspaceId>-<target>')`
// 2. Verifies the target run belongs to a kit eval Job (`cap-harbor-regression`,
//    `cap-harbor-codex`, or `cap-harbor-terminus`) running as `CAP_EVAL_APP_ID` with a `gate` task.
// 3. Refuses when any `gate` task attempt or the run itself is still active.
// 4. Reads `job_parameters` + `repair_history` from `GET /api/2.2/jobs/runs/get?include_history=true`
//    and ALWAYS sends `job_parameters` (flat object matching the run's own parameters — omitting it
//    resets `{{job.parameters.*}}` to Job defaults!), sets `rerun_tasks: ['gate']` ONLY, and sets
//    `latest_repair_id` iff earlier `type == "REPAIR"` entries exist.
// 5. Writes ZERO rows to `app_actions_v1` or any other table — the repaired `gate` task appends
//    one `harbor_gate_results` row (per arm) when it finishes.

import type { Request } from 'express';
import {
  REJUDGE_ALLOWED_JOB_NAMES,
  parseDatabricksEvalRunId,
  type RejudgeAllowedJobName,
  type RejudgeResponse,
  type RejudgeStatusResponse,
} from '../../shared/action-types';
import { type ApiCall, type SqlRunner } from '../install-record';
import { errorMessage, isEvalLaunchAllowed, type AppActionsEnv, type KitEnv } from '../kit';
import { readWatchTokenHeader, WATCH_TOKEN_REJECTED_CODE, type WatchTokenStore } from '../watch-token';
import { ActionRefused, resolveCurrentUserObo, verifyApproverObo } from './broker';

type Json = Record<string, unknown>;

const ACTIVE_LIFE_CYCLE_STATES = new Set([
  'PENDING',
  'RUNNING',
  'QUEUED',
  'WAITING_FOR_RETRY',
  'BLOCKED',
  'TERMINATING',
]);

const ALLOWED_JOB_NAME_SET: ReadonlySet<string> = new Set(REJUDGE_ALLOWED_JOB_NAMES);
const ALLOWED_REJUDGE_BODY_KEYS = new Set(['run_id']);
const NUMERIC_RUN_ID_RE = /^[1-9][0-9]{0,17}$/;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function strOrNull(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function safePositiveIntOrNull(v: unknown): number | null {
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) && v > 0 ? v : null;
  }
  if (typeof v === 'string' && NUMERIC_RUN_ID_RE.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function isActiveLifeCycleState(state: string | null | undefined): boolean {
  return typeof state === 'string' && ACTIVE_LIFE_CYCLE_STATES.has(state.trim().toUpperCase());
}

/**
 * Convert `jobs/runs/get`'s `job_parameters` array (`[{ name, default?, value? }]`) into the flat
 * `Record<string, string>` required by `POST /api/2.2/jobs/runs/repair`.
 *
 * Uses each parameter's recorded `value` whenever present (including explicit empty strings `""`),
 * falling back to its recorded `default` when `value` was omitted at launch so the repaired `gate`
 * task always receives the exact parameters the run ran with (never silently resetting to current
 * Job defaults). Refuses if `job_parameters` is missing or empty.
 */
function stringifyJobParam(v: unknown, name: string): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new ActionRefused(
    `Run job_parameter ${JSON.stringify(name)} has non-scalar value; refusing to repair.`,
    502,
    'Inspect the Job run parameters in Databricks Workflows and retry.'
  );
}

export function buildRepairJobParameters(jobParametersRaw: unknown): Record<string, string> {
  if (!Array.isArray(jobParametersRaw) || jobParametersRaw.length === 0) {
    throw new ActionRefused(
      'Run metadata is missing job_parameters; refusing to repair without explicit parameters.',
      502,
      'Inspect the Job run in Databricks Workflows and retry once run metadata is available.'
    );
  }
  const params: Record<string, string> = {};
  for (const item of jobParametersRaw) {
    if (!isObj(item)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    if (item.value !== undefined && item.value !== null) {
      params[name] = stringifyJobParam(item.value, name);
    } else if (item.default !== undefined && item.default !== null) {
      params[name] = stringifyJobParam(item.default, name);
    }
  }
  if (Object.keys(params).length === 0) {
    throw new ActionRefused(
      'Run metadata contained no usable job_parameters; refusing to repair without explicit parameters.',
      502,
      'Inspect the Job run in Databricks Workflows and retry once run metadata is available.'
    );
  }
  return params;
}

/**
 * Extract `latest_repair_id` from `jobs/runs/get?include_history=true`'s `repair_history`.
 * Returns `undefined` when the run has no earlier `REPAIR` entries (1st repair) and the newest
 * `REPAIR` entry's integer `id` (ordered by `(start_time, id)`) on the 2nd+ repair.
 */
export function extractLatestRepairId(repairHistoryRaw: unknown): number | undefined {
  if (!Array.isArray(repairHistoryRaw)) return undefined;
  let best: { startTime: number; id: number } | undefined;
  for (const entry of repairHistoryRaw) {
    if (!isObj(entry)) continue;
    if (entry.type !== 'REPAIR') continue;
    const id = safePositiveIntOrNull(entry.id);
    if (id === null) continue;
    const rawStart = entry.start_time;
    const startTime = typeof rawStart === 'number' && Number.isFinite(rawStart) ? rawStart : 0;
    if (!best || startTime > best.startTime || (startTime === best.startTime && id > best.id)) {
      best = { startTime, id };
    }
  }
  return best?.id;
}

export interface GateRepairPayload {
  run_id: number;
  rerun_tasks: ['gate'];
  job_parameters: Record<string, string>;
  latest_repair_id?: number;
}

/**
 * Build the exact `POST /api/2.2/jobs/runs/repair` body for repairing ONLY the `gate` task.
 */
export function buildGateRepairPayload(runObj: unknown, databricksRunId: number): GateRepairPayload {
  if (!isObj(runObj)) {
    throw new ActionRefused('Invalid run metadata returned by jobs/runs/get.', 502, 'Retry in a few seconds.');
  }
  const jobParameters = buildRepairJobParameters(runObj.job_parameters);
  const latestRepairId = extractLatestRepairId(runObj.repair_history);
  const payload: GateRepairPayload = {
    run_id: databricksRunId,
    rerun_tasks: ['gate'],
    job_parameters: jobParameters,
  };
  if (latestRepairId !== undefined) {
    payload.latest_repair_id = latestRepairId;
  }
  return payload;
}

/**
 * Verify that `jobObj` (from `GET /api/2.2/jobs/get`) is an allowlisted kit eval Job running as
 * the kit's eval SP (`CAP_EVAL_APP_ID`) and declaring a `gate` task.
 */
export function verifyKitEvalJobForRun(jobObj: unknown, jobId: string, evalAppId: string): RejudgeAllowedJobName {
  if (!isObj(jobObj) || !isObj(jobObj.settings)) {
    throw new ActionRefused(
      `Job ${jobId} returned invalid settings; refusing to re-judge.`,
      403,
      'Only kit eval Job runs (cap-harbor-regression, cap-harbor-codex, cap-harbor-terminus) can be re-judged.'
    );
  }
  const actualName = strOrNull(jobObj.settings.name);
  if (!actualName || !ALLOWED_JOB_NAME_SET.has(actualName)) {
    throw new ActionRefused(
      `Run belongs to non-kit job ${JSON.stringify(actualName)} (job ${jobId}); refusing to re-judge.`,
      403,
      'Only kit eval Job runs (cap-harbor-regression, cap-harbor-codex, cap-harbor-terminus) can be re-judged.'
    );
  }
  const pinnedEvalSp = evalAppId.trim();
  if (!pinnedEvalSp) {
    throw new ActionRefused(
      `CAP_EVAL_APP_ID is unset; cannot verify run_as identity for job ${jobId}.`,
      409,
      'Redeploy cap-admin with eval_application_id configured.'
    );
  }
  const runAs = isObj(jobObj.settings.run_as) ? jobObj.settings.run_as : null;
  const runAsSp = runAs ? strOrNull(runAs.service_principal_name) : null;
  if (!runAsSp || runAsSp !== pinnedEvalSp) {
    throw new ActionRefused(
      `Job ${jobId} (${actualName}) does not run as the kit eval service principal (${pinnedEvalSp}); refusing to re-judge.`,
      403,
      'Ensure the eval job runs as the kit eval service principal.'
    );
  }
  const tasks = Array.isArray(jobObj.settings.tasks) ? jobObj.settings.tasks : null;
  if (!tasks || !tasks.some((t) => isObj(t) && t.task_key === 'gate')) {
    throw new ActionRefused(
      `Job ${jobId} (${actualName}) has no gate task; refusing to re-judge.`,
      409,
      'Verify cap-evals is deployed with the gate task.'
    );
  }
  return actualName as RejudgeAllowedJobName;
}

function validateRejudgeBody(body: unknown): { runId: string; databricksRunId: number } {
  if (!isObj(body)) {
    throw new ActionRefused('Request body must be a JSON object with run_id.', 400, 'Retry from the Evals page.');
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_REJUDGE_BODY_KEYS.has(key)) {
      throw new ActionRefused(
        `Unexpected request field ${JSON.stringify(key)}; only run_id is accepted.`,
        400,
        'Retry from the Evals page.'
      );
    }
  }
  const rawRunId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
  if (!rawRunId) {
    throw new ActionRefused('Missing required field run_id.', 400, 'Select a measurement run and retry.');
  }
  const databricksRunId = parseDatabricksEvalRunId(rawRunId);
  if (databricksRunId === null) {
    throw new ActionRefused(
      `Run ${JSON.stringify(rawRunId)} is not a Databricks eval Job run (expected job-<id>).`,
      400,
      'Only runs executed by a kit eval Job can be re-judged.'
    );
  }
  return { runId: rawRunId, databricksRunId };
}

function parseStatusRunIdParam(raw: string): number {
  const trimmed = raw.trim();
  const fromLabel = parseDatabricksEvalRunId(trimmed);
  if (fromLabel !== null) return fromLabel;
  const direct = safePositiveIntOrNull(trimmed);
  if (direct !== null) return direct;
  throw new ActionRefused(
    `Invalid run ID ${JSON.stringify(raw)} for re-judge status.`,
    400,
    'Provide a valid kit eval Job run ID.'
  );
}

function extractGateTasks(runObj: Json): Json[] {
  const tasks = Array.isArray(runObj.tasks) ? runObj.tasks : [];
  return tasks.filter((t): t is Json => isObj(t) && t.task_key === 'gate');
}

function taskState(obj: Json): { lifeCycle: string; result: string | null; message: string | null } {
  const st = isObj(obj.state) ? obj.state : {};
  return {
    lifeCycle: strOrNull(st.life_cycle_state) ?? 'UNKNOWN',
    result: strOrNull(st.result_state),
    message: strOrNull(st.state_message),
  };
}

export interface RejudgeHandlerDeps {
  env: KitEnv & { warehouse: string };
  actionsEnv: () => AppActionsEnv;
  spApiCall: ApiCall;
  watchTokens?: WatchTokenStore;
}

export function createRejudgeHandler(deps: RejudgeHandlerDeps) {
  const { env, actionsEnv, spApiCall, watchTokens } = deps;
  const evalAppId = env.evalAppId ?? '';
  const watchScope = `rejudge_status:${env.workspaceId || env.catalog}:${env.target}`;

  async function fetchVerifiedKitEvalRun(databricksRunId: number): Promise<{
    runObj: Json;
    jobName: RejudgeAllowedJobName;
  }> {
    let runRaw: unknown;
    try {
      runRaw = await spApiCall('GET', '/api/2.2/jobs/runs/get', {
        run_id: String(databricksRunId),
        include_history: 'true',
      });
    } catch (e) {
      throw new ActionRefused(
        `Failed to load Databricks Job run ${databricksRunId} (${errorMessage(e)}).`,
        502,
        'Verify the run still exists and cap-admin can view kit eval Jobs.'
      );
    }
    if (!isObj(runRaw)) {
      throw new ActionRefused(
        `Databricks jobs/runs/get returned invalid metadata for run ${databricksRunId}.`,
        502,
        'Retry in a few seconds.'
      );
    }
    const jobId = strOrNull(runRaw.job_id);
    if (!jobId) {
      throw new ActionRefused(
        `Run ${databricksRunId} is not associated with a kit eval Job (missing job_id).`,
        403,
        'Only runs executed by a kit eval Job can be re-judged.'
      );
    }
    let jobRaw: unknown;
    try {
      jobRaw = await spApiCall('GET', '/api/2.2/jobs/get', { job_id: jobId });
    } catch (e) {
      throw new ActionRefused(
        `Failed to verify job ${jobId} for run ${databricksRunId} (${errorMessage(e)}).`,
        502,
        'Verify cap-evals is deployed and retry.'
      );
    }
    const jobName = verifyKitEvalJobForRun(jobRaw, jobId, evalAppId);
    return { runObj: runRaw, jobName };
  }

  async function rejudgeRun(oboRunSql: SqlRunner, body: unknown): Promise<RejudgeResponse> {
    const { runId, databricksRunId } = validateRejudgeBody(body);

    const rawEnv = actionsEnv();
    if (!isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: rawEnv.allowEvalLaunchRaw })) {
      throw new ActionRefused(
        `Eval Job actions are disabled (bundles.admin.allow_eval_launch is not "true" for ${env.target}).`,
        403,
        `Enable bundles.admin.allow_eval_launch in config/${env.target}/kit.yaml via a change set.`
      );
    }

    await resolveCurrentUserObo(oboRunSql);
    await verifyApproverObo(oboRunSql, env.workspaceId, env.target);

    const { runObj, jobName } = await fetchVerifiedKitEvalRun(databricksRunId);

    const gateTasks = extractGateTasks(runObj);
    if (gateTasks.length === 0) {
      throw new ActionRefused(
        `Run ${databricksRunId} has no gate task to repair.`,
        409,
        'Re-judge only applies to eval runs that include a gate task.'
      );
    }
    for (const gt of gateTasks) {
      const st = taskState(gt);
      if (isActiveLifeCycleState(st.lifeCycle)) {
        throw new ActionRefused(
          `The gate task for run ${databricksRunId} is already running (${st.lifeCycle}).`,
          409,
          'Wait for the active gate task to finish before re-judging again.'
        );
      }
    }
    const overallState = taskState(runObj);
    if (isActiveLifeCycleState(overallState.lifeCycle)) {
      throw new ActionRefused(
        `Run ${databricksRunId} is still active (${overallState.lifeCycle}); cannot repair while running.`,
        409,
        'Wait for the active eval Job run to finish before re-judging.'
      );
    }

    const payload = buildGateRepairPayload(runObj, databricksRunId);

    let repairRaw: unknown;
    try {
      repairRaw = await spApiCall('POST', '/api/2.2/jobs/runs/repair', undefined, payload);
    } catch (e) {
      throw new ActionRefused(
        `Failed to submit gate repair for run ${databricksRunId} (${errorMessage(e)}).`,
        502,
        'Verify cap-admin has CAN_MANAGE_RUN on the eval Job and retry.'
      );
    }

    const repairId = isObj(repairRaw) ? safePositiveIntOrNull(repairRaw.repair_id) : null;
    return {
      run_id: runId,
      databricks_run_id: databricksRunId,
      repair_id: repairId,
      job_name: jobName,
      run_page_url: strOrNull(runObj.run_page_url),
      repaired_tasks: ['gate'],
      previous_repair_id: payload.latest_repair_id ?? null,
    };
  }

  async function getRejudgeStatus(
    oboRunSql: SqlRunner,
    runIdParam: string,
    repairIdRaw?: string | null,
    req?: Request
  ): Promise<RejudgeStatusResponse> {
    const databricksRunId = parseStatusRunIdParam(runIdParam);
    const runIdKey = String(databricksRunId);

    // Check optional HMAC watch_token before running OBO SQL so long-running Jobs API polls
    // let the Serverless SQL warehouse auto-stop. Invalid / cross-user / wrong-run / wrong-scope
    // tokens fail closed immediately with HTTP 403; expired valid tokens re-verify live via OBO SQL.
    let verifiedUserForMint: string | null = null;
    const rawWatchToken = req && watchTokens ? readWatchTokenHeader(req) : null;
    if (rawWatchToken !== null && req && watchTokens) {
      const verdict = watchTokens.verify(req, rawWatchToken, { runId: runIdKey, scope: watchScope });
      if (verdict.status === 'invalid') {
        throw new ActionRefused(
          `Watch token rejected (${verdict.reason}).`,
          403,
          'Reload the page to resume live status updates.',
          WATCH_TOKEN_REJECTED_CODE
        );
      }
      if (verdict.status === 'expired') {
        verifiedUserForMint = await resolveCurrentUserObo(oboRunSql);
        await verifyApproverObo(oboRunSql, env.workspaceId, env.target);
      }
    } else {
      verifiedUserForMint = await resolveCurrentUserObo(oboRunSql);
      await verifyApproverObo(oboRunSql, env.workspaceId, env.target);
    }

    const { runObj, jobName } = await fetchVerifiedKitEvalRun(databricksRunId);
    const mintedWatchToken =
      verifiedUserForMint !== null && req && watchTokens
        ? watchTokens.mint(req, { runId: runIdKey, scope: watchScope, verifiedUser: verifiedUserForMint })
        : undefined;
    const withWatchToken = (payload: RejudgeStatusResponse): RejudgeStatusResponse =>
      mintedWatchToken ? { ...payload, watch_token: mintedWatchToken } : payload;
    const runPageUrl = strOrNull(runObj.run_page_url);
    let requestedRepairId: number | null = null;
    if (repairIdRaw !== undefined && repairIdRaw !== null && repairIdRaw.trim() !== '') {
      requestedRepairId = safePositiveIntOrNull(repairIdRaw);
      if (requestedRepairId === null) {
        throw new ActionRefused(
          `Invalid repair_id ${JSON.stringify(repairIdRaw)} for re-judge status.`,
          400,
          'Provide a positive integer repair_id or omit the parameter.'
        );
      }
    }

    const epochMsOrNull = (val: unknown): number | null =>
      typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
    const runStartTime = epochMsOrNull(runObj.start_time);
    const runEndTime = epochMsOrNull(runObj.end_time);

    // When a specific repair_id is tracked, read that exact repair_history entry so polling
    // right after `runs/repair` never mistakes an earlier finished `gate` attempt for completion.
    if (requestedRepairId !== null) {
      const history = Array.isArray(runObj.repair_history) ? runObj.repair_history : [];
      const matching = history.find(
        (h): h is Json => isObj(h) && h.type === 'REPAIR' && safePositiveIntOrNull(h.id) === requestedRepairId
      );
      if (!matching) {
        return withWatchToken({
          databricks_run_id: databricksRunId,
          job_name: jobName,
          life_cycle_state: 'PENDING',
          result_state: null,
          state_message: null,
          run_page_url: runPageUrl,
          done: false,
          succeeded: false,
          start_time: runStartTime,
          end_time: null,
        });
      }
      const st = taskState(matching);
      const done = !isActiveLifeCycleState(st.lifeCycle);
      return withWatchToken({
        databricks_run_id: databricksRunId,
        job_name: jobName,
        life_cycle_state: st.lifeCycle,
        result_state: st.result,
        state_message: st.message,
        run_page_url: runPageUrl,
        done,
        succeeded: done && st.lifeCycle === 'TERMINATED' && st.result === 'SUCCESS',
        start_time: epochMsOrNull(matching.start_time) ?? runStartTime,
        end_time: epochMsOrNull(matching.end_time) ?? (done ? runEndTime : null),
      });
    }

    const overall = taskState(runObj);
    const gateTasks = extractGateTasks(runObj);
    const latestGate =
      gateTasks.length > 0
        ? gateTasks.reduce((best, cur) => {
            const bestStart = typeof best.start_time === 'number' ? best.start_time : 0;
            const curStart = typeof cur.start_time === 'number' ? cur.start_time : 0;
            const bestAttempt = typeof best.attempt_number === 'number' ? best.attempt_number : 0;
            const curAttempt = typeof cur.attempt_number === 'number' ? cur.attempt_number : 0;
            if (curStart !== bestStart) return curStart > bestStart ? cur : best;
            return curAttempt >= bestAttempt ? cur : best;
          })
        : null;

    const latestGateState = latestGate ? taskState(latestGate) : null;
    // When the overall run has ended and an upstream task failed before gate ran, gate is SKIPPED —
    // prefer the overall run state so measurement-run watchers see the real failure state and message.
    const chosen = isActiveLifeCycleState(overall.lifeCycle)
      ? overall
      : latestGateState && latestGateState.lifeCycle !== 'SKIPPED'
        ? latestGateState
        : overall;
    const done = !isActiveLifeCycleState(chosen.lifeCycle);
    return withWatchToken({
      databricks_run_id: databricksRunId,
      job_name: jobName,
      life_cycle_state: chosen.lifeCycle,
      result_state: chosen.result,
      state_message: chosen.message,
      run_page_url: runPageUrl,
      done,
      succeeded: done && chosen.lifeCycle === 'TERMINATED' && chosen.result === 'SUCCESS',
      start_time: runStartTime,
      end_time: done ? runEndTime : null,
    });
  }

  return {
    rejudgeRun,
    getRejudgeStatus,
  };
}
