// Closed App Actions Broker (`launch_eval_run`) for Release L.
//
// Security & trust invariants:
// 1. Closed action enum (`ALLOWED_APP_ACTIONS = ['launch_eval_run']`) — ZERO arbitrary URL, HTTP method, job_id, or free-form job_parameters.
// 2. Job ID resolved ONLY via SP read of `cap-evals/<target>/state/resources.json` (`jobs.cap_harbor_regression` | `jobs.cap_harbor_codex`).
// 3. Fail-closed guardrails (`CAP_ALLOW_EVAL_LAUNCH === 'true'`, `0 < CAP_MAX_LAUNCH_USD <= 1000`, `0 < CAP_EVAL_DAILY_USD_CAP <= 1000`).
// 4. All SQL on `cap_obs.app_actions_v1` runs strictly via caller OBO (`oboRunSql` inside `asUser`). `cap-admin` SP has zero warehouse access.
// 5. Active-run refusal (HTTP 409) via SP read `GET /api/2.2/jobs/runs/list?job_id=<id>&active_only=true&limit=1` (fail-closed on error).
// 6. Mandatory Audit-Before-Launch: OBO SQL `INSERT` of `status = 'started'` MUST succeed BEFORE SP `POST /api/2.2/jobs/run-now` is ever called.
// 7. 24h daily spend query groups by `action_id` so `'started'` + `'succeeded'` rows are never double-counted, and `'failed'` actions are excluded.

import { createHash, randomUUID } from 'node:crypto';
import {
  ALLOWED_APP_ACTIONS,
  ALLOWED_EVAL_JOB_KEYS,
  APP_ACTIONS_AUDIT_NOTICE,
  MAX_ARM_NAME_CHARS,
  MAX_EVAL_ATTEMPTS,
  MAX_EVAL_CONCURRENT,
  MAX_EVAL_SPEND_CAP_USD,
  MAX_REASON_CHARS,
  MAX_SUITE_PATH_CHARS,
  UNKNOWN_COST_WARNING,
  escapeInvisibleUnicode,
  hasAsciiControlChars,
  hasInvisibleUnicode,
  type ActionConfirmCardData,
  type AppActionName,
  type AppActionsStatusResponse,
  type ConfirmActionResponse,
  type EvalJobKey,
  type LaunchEvalRunInput,
  type PrepareActionResponse,
} from '../../shared/action-types';
import { PLAIN_CATALOG_RE, classifyDatabricksError, type ApiCall, type SqlRunner } from '../install-record';
import { decodeExport, errorMessage, summarizeBundle, type AppActionsEnv, type KitEnv } from '../kit';
import { ActionConfirmStore } from './confirm';

export const APP_ACTIONS_TABLE = 'cap_obs.app_actions_v1';

const ARM_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SUITE_CHARS_RE = /^[A-Za-z0-9._/-]+$/;
const PLAIN_DECIMAL_RE = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/;
const FORBIDDEN_REQUEST_KEYS = new Set([
  'url',
  'method',
  'job_id',
  'jobId',
  'job_parameters',
  'jobParameters',
  'endpoint',
  'path',
  'headers',
]);
const ALLOWED_PREPARE_KEYS = new Set(['action_name', 'params']);
const ALLOWED_LAUNCH_PARAM_KEYS = new Set([
  'job_key',
  'suite',
  'arms',
  'attempts',
  'n_concurrent',
  'estimated_cost_usd',
  'reason',
  'target_part',
]);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null);

export class ActionRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly nextAction: string
  ) {
    super(message);
  }
}

export interface ParsedGuardrails {
  allowEvalLaunch: boolean;
  maxLaunchUsd: number;
  dailyUsdCap: number;
}

export function parsePositiveCapUsd(raw: string | undefined, envName: string): number {
  if (typeof raw !== 'string') {
    throw new ActionRefused(
      `${envName} is missing or invalid (must be a finite decimal 0 < v <= ${MAX_EVAL_SPEND_CAP_USD})`,
      503,
      `Configure ${envName} in bundles.admin and redeploy the app.`
    );
  }
  const trimmed = raw.trim();
  if (!PLAIN_DECIMAL_RE.test(trimmed)) {
    throw new ActionRefused(
      `${envName} is invalid (${JSON.stringify(raw)}; must be a finite decimal 0 < v <= ${MAX_EVAL_SPEND_CAP_USD})`,
      503,
      `Configure ${envName} in bundles.admin and redeploy the app.`
    );
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_EVAL_SPEND_CAP_USD) {
    throw new ActionRefused(
      `${envName} (${trimmed}) must be > 0 and <= ${MAX_EVAL_SPEND_CAP_USD}`,
      503,
      `Set ${envName} to a positive value <= ${MAX_EVAL_SPEND_CAP_USD} in config/<env>/kit.yaml.`
    );
  }
  return num;
}

export function parseGuardrailsOrThrow(actionsEnv: AppActionsEnv, targetEnv: string): ParsedGuardrails {
  if (actionsEnv.allowEvalLaunchRaw !== 'true') {
    const current =
      actionsEnv.allowEvalLaunchRaw === undefined ? 'unset' : JSON.stringify(actionsEnv.allowEvalLaunchRaw);
    throw new ActionRefused(
      `Eval launch is disabled (bundles.admin.allow_eval_launch is ${current} — enable it via a change set in config/${targetEnv}/kit.yaml before launching from the app).`,
      403,
      `Set bundles.admin.allow_eval_launch: "true" in config/${targetEnv}/kit.yaml via a change set.`
    );
  }
  const maxLaunchUsd = parsePositiveCapUsd(actionsEnv.maxLaunchUsdRaw, 'CAP_MAX_LAUNCH_USD');
  const dailyUsdCap = parsePositiveCapUsd(actionsEnv.dailyUsdCapRaw, 'CAP_EVAL_DAILY_USD_CAP');
  return { allowEvalLaunch: true, maxLaunchUsd, dailyUsdCap };
}

function rejectForbiddenKeys(obj: Json, label: string): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_REQUEST_KEYS.has(key)) {
      throw new ActionRefused(
        `Forbidden field ${JSON.stringify(key)} in ${label}: arbitrary URLs, methods, job_id, and job_parameters are never accepted`,
        400,
        'Submit only the typed launch_eval_run parameters.'
      );
    }
  }
}

export function validateSuitePath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ActionRefused(
      'suite must be a string',
      400,
      'Provide a relative path under evals/suites/ ending in .yaml.'
    );
  }
  if (raw !== raw.trim() || raw.length === 0) {
    throw new ActionRefused(
      'suite must be a non-empty relative path without leading/trailing whitespace',
      400,
      'Provide a relative path under evals/suites/ ending in .yaml.'
    );
  }
  if (raw.length > MAX_SUITE_PATH_CHARS) {
    throw new ActionRefused(
      `suite must be at most ${MAX_SUITE_PATH_CHARS} characters`,
      400,
      'Shorten the suite path under evals/suites/.'
    );
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      'suite contains forbidden control or invisible Unicode characters',
      400,
      'Use only plain ASCII path characters [A-Za-z0-9._/-].'
    );
  }
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('..') || raw.includes('./') || raw.includes('//')) {
    throw new ActionRefused(
      'suite must be a shortest relative path under evals/suites/ (no leading /, backslashes, .., ./, or //)',
      400,
      'Provide a clean relative path like evals/suites/calibrated.yaml.'
    );
  }
  if (!SUITE_CHARS_RE.test(raw)) {
    throw new ActionRefused(
      'suite contains invalid characters (allowed: [A-Za-z0-9._/-])',
      400,
      'Provide a clean relative path like evals/suites/calibrated.yaml.'
    );
  }
  if (!raw.startsWith('evals/suites/') || !raw.endsWith('.yaml') || raw.length <= 'evals/suites/.yaml'.length) {
    throw new ActionRefused(
      'suite must be a relative path under evals/suites/ ending in .yaml',
      400,
      'Provide a suite path such as evals/suites/calibrated.yaml.'
    );
  }
  return raw;
}

function validateOptionalLabel(raw: unknown, field: 'reason' | 'target_part'): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new ActionRefused(`${field} must be a string`, 400, `Provide a plain text ${field}.`);
  }
  if (hasAsciiControlChars(raw)) {
    throw new ActionRefused(
      `${field} contains forbidden control characters`,
      400,
      `Remove control characters from ${field}.`
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_REASON_CHARS) {
    throw new ActionRefused(
      `${field} must be at most ${MAX_REASON_CHARS} characters`,
      400,
      `Shorten ${field} to ${MAX_REASON_CHARS} characters or fewer.`
    );
  }
  return trimmed;
}

export function validatePrepareRequest(body: unknown): { action_name: AppActionName; params: LaunchEvalRunInput } {
  if (!isObj(body)) {
    throw new ActionRefused('Request body must be a JSON object', 400, 'Send a valid JSON payload.');
  }
  rejectForbiddenKeys(body, 'request');
  for (const key of Object.keys(body)) {
    if (!ALLOWED_PREPARE_KEYS.has(key)) {
      throw new ActionRefused(
        `Unknown field ${JSON.stringify(key)} in request`,
        400,
        'Send only action_name and params.'
      );
    }
  }
  if (typeof body.action_name !== 'string' || !(ALLOWED_APP_ACTIONS as readonly string[]).includes(body.action_name)) {
    throw new ActionRefused(
      `Unsupported action_name ${JSON.stringify(body.action_name)} (allowed: ${ALLOWED_APP_ACTIONS.join(', ')})`,
      400,
      'Use an allowlisted app action.'
    );
  }
  const action_name = body.action_name as AppActionName;

  if (!isObj(body.params)) {
    throw new ActionRefused('params must be a JSON object', 400, 'Provide typed launch_eval_run params.');
  }
  const p = body.params;
  rejectForbiddenKeys(p, 'params');
  for (const key of Object.keys(p)) {
    if (!ALLOWED_LAUNCH_PARAM_KEYS.has(key)) {
      throw new ActionRefused(
        `Unknown parameter ${JSON.stringify(key)} for ${action_name}`,
        400,
        'Provide only allowlisted launch_eval_run fields.'
      );
    }
  }

  if (typeof p.job_key !== 'string' || !(ALLOWED_EVAL_JOB_KEYS as readonly string[]).includes(p.job_key)) {
    throw new ActionRefused(
      `Invalid job_key ${JSON.stringify(p.job_key)} (allowed: ${ALLOWED_EVAL_JOB_KEYS.join(', ')})`,
      400,
      'Select either cap_harbor_regression or cap_harbor_codex.'
    );
  }
  const job_key = p.job_key as EvalJobKey;
  const suite = validateSuitePath(p.suite);

  if (!Array.isArray(p.arms) || p.arms.length !== 1) {
    throw new ActionRefused('arms must be an array of exact length 1', 400, 'Select exactly 1 arm for the eval run.');
  }
  const arm: unknown = (p.arms as unknown[])[0];
  if (
    typeof arm !== 'string' ||
    arm.length === 0 ||
    arm.length > MAX_ARM_NAME_CHARS ||
    hasAsciiControlChars(arm) ||
    hasInvisibleUnicode(arm) ||
    !ARM_NAME_RE.test(arm)
  ) {
    throw new ActionRefused(
      `Invalid arm name ${JSON.stringify(arm)} (must match ^[a-z0-9][a-z0-9_-]{0,62}$ with no invisible/control chars)`,
      400,
      'Provide a valid model/arm name.'
    );
  }

  if (
    typeof p.attempts !== 'number' ||
    !Number.isInteger(p.attempts) ||
    p.attempts < 1 ||
    p.attempts > MAX_EVAL_ATTEMPTS
  ) {
    throw new ActionRefused(
      `attempts must be an integer between 1 and ${MAX_EVAL_ATTEMPTS}`,
      400,
      `Choose attempts between 1 and ${MAX_EVAL_ATTEMPTS}.`
    );
  }

  if (
    typeof p.n_concurrent !== 'number' ||
    !Number.isInteger(p.n_concurrent) ||
    p.n_concurrent < 1 ||
    p.n_concurrent > MAX_EVAL_CONCURRENT
  ) {
    throw new ActionRefused(
      `n_concurrent must be an integer between 1 and ${MAX_EVAL_CONCURRENT}`,
      400,
      `Choose n_concurrent between 1 and ${MAX_EVAL_CONCURRENT}.`
    );
  }

  let estimated_cost_usd: number | null;
  if (p.estimated_cost_usd === null) {
    estimated_cost_usd = null;
  } else if (
    typeof p.estimated_cost_usd === 'number' &&
    Number.isFinite(p.estimated_cost_usd) &&
    p.estimated_cost_usd >= 0
  ) {
    estimated_cost_usd = p.estimated_cost_usd;
  } else {
    throw new ActionRefused(
      'estimated_cost_usd must be a finite non-negative number or null (unknown)',
      400,
      'Provide a valid cost estimate or null when unpriced.'
    );
  }

  const reason = validateOptionalLabel(p.reason, 'reason');
  const target_part = validateOptionalLabel(p.target_part, 'target_part');

  return {
    action_name,
    params: {
      job_key,
      suite,
      arms: [arm],
      attempts: p.attempts,
      n_concurrent: p.n_concurrent,
      estimated_cost_usd,
      ...(reason !== undefined ? { reason } : {}),
      ...(target_part !== undefined ? { target_part } : {}),
    },
  };
}

export function computeParamsSha256(params: LaunchEvalRunInput): string {
  const canonical = JSON.stringify({
    job_key: params.job_key,
    suite: params.suite,
    arms: params.arms,
    attempts: params.attempts,
    n_concurrent: params.n_concurrent,
    estimated_cost_usd: params.estimated_cost_usd,
    reason: params.reason ?? null,
    target_part: params.target_part ?? null,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function buildParamsSummary(params: LaunchEvalRunInput): {
  summary: string;
  hasInvisibleUnicode: boolean;
} {
  const costStr = params.estimated_cost_usd === null ? 'unknown' : `$${params.estimated_cost_usd.toFixed(2)}`;
  const parts = [
    `job=${params.job_key}`,
    `suite=${params.suite}`,
    `arm=${params.arms[0]}`,
    `attempts=${params.attempts}`,
    `n_concurrent=${params.n_concurrent}`,
    `est_cost=${costStr}`,
  ];
  let hasInvisible = false;
  if (params.target_part) {
    const esc = escapeInvisibleUnicode(params.target_part);
    if (esc.hasInvisible) hasInvisible = true;
    parts.push(`part=${esc.escaped}`);
  }
  if (params.reason) {
    const esc = escapeInvisibleUnicode(params.reason);
    if (esc.hasInvisible) hasInvisible = true;
    parts.push(`reason=${esc.escaped}`);
  }
  return {
    summary: parts.join(' '),
    hasInvisibleUnicode: hasInvisible,
  };
}

export interface ActionBrokerDeps {
  env: KitEnv & { warehouse: string };
  actionsEnv: () => AppActionsEnv;
  confirmStore: ActionConfirmStore;
  spApiCall: ApiCall;
  now?: () => number;
}

function tableName(catalog: string): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new ActionRefused('CAP_CATALOG is missing or invalid', 503, 'Check app environment configuration.');
  }
  return `${catalog}.${APP_ACTIONS_TABLE}`;
}

function classifyActionsSqlError(e: unknown, action: 'read' | 'write'): ActionRefused {
  const kind = classifyDatabricksError(e);
  if (kind === 'not_found') {
    return new ActionRefused(
      'Upgrade still in progress: cap_obs.app_actions_v1 is not available yet',
      503,
      'Wait for the Terraform workspace apply to create cap_obs.app_actions_v1, then retry.'
    );
  }
  if (kind === 'permission_denied') {
    return new ActionRefused(
      `Permission denied (${action}) on cap_obs.app_actions_v1: your account must be a direct member of cap-approvers-<workspace_id>-<env>`,
      403,
      'Ask a workspace admin to add your account as a direct member of cap-approvers-<workspace_id>-<env>.'
    );
  }
  return new ActionRefused(
    `Audit table ${action} failed (${errorMessage(e)})`,
    502,
    'Verify the SQL warehouse is running and retry.'
  );
}

async function resolveCurrentUserObo(oboRunSql: SqlRunner): Promise<string> {
  let rows: string[][];
  try {
    rows = await oboRunSql('SELECT current_user()');
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'permission_denied') {
      throw new ActionRefused(
        `Unable to verify signed-in user via OBO SQL (${errorMessage(e)})`,
        403,
        'Ensure your account has CAN_USE on the app SQL warehouse.'
      );
    }
    throw new ActionRefused(`Failed to query current_user() (${errorMessage(e)})`, 502, 'Retry in a few seconds.');
  }
  const user = String(rows[0]?.[0] ?? '').trim();
  if (!user) {
    throw new ActionRefused('Signed-in user identity is empty', 401, 'Sign in again and retry.');
  }
  return user;
}

async function verifyApproverScimIfAvailable(spApiCall: ApiCall, user: string, targetEnv: string): Promise<void> {
  const groupPrefix = `cap-approvers-`;
  let res: unknown;
  try {
    res = await spApiCall('GET', '/api/2.0/preview/scim/v2/Groups', {
      filter: `displayName sw "${groupPrefix}"`,
      attributes: 'displayName,members',
      count: '20',
    });
  } catch {
    // If SCIM is unavailable in this environment, UC's MODIFY grant on app_actions_v1 still enforces approver membership.
    return;
  }
  if (!isObj(res) || !Array.isArray(res.Resources)) return;
  const suffix = `-${targetEnv}`;
  const matching = res.Resources.filter(
    (g): g is Json => isObj(g) && typeof g.displayName === 'string' && g.displayName.endsWith(suffix)
  );
  if (matching.length === 0) return;

  const group = matching[0];
  if (!Array.isArray(group.members)) return;
  const lower = user.toLowerCase();
  const isMember = group.members.some((m) => {
    if (!isObj(m)) return false;
    const disp = typeof m.display === 'string' ? m.display.toLowerCase() : '';
    const uname = typeof m.userName === 'string' ? m.userName.toLowerCase() : '';
    return disp === lower || uname === lower;
  });
  if (!isMember) {
    throw new ActionRefused(
      `User ${user} is not a direct member of ${String(group.displayName)}`,
      403,
      `Ask a workspace admin to add ${user} directly to ${String(group.displayName)}.`
    );
  }
}

async function lookupEvalJobIdSp(spApiCall: ApiCall, env: KitEnv, jobKey: EvalJobKey): Promise<string> {
  const path = `${env.kitFolder.replace(/\/+$/, '')}/.bundle/cap-evals/${env.target}/state/resources.json`;
  let exported: unknown;
  try {
    exported = await spApiCall('GET', '/api/2.0/workspace/export', { path, format: 'SOURCE' });
  } catch (e) {
    throw new ActionRefused(
      `Failed to read cap-evals bundle state for ${jobKey} (${errorMessage(e)})`,
      502,
      'Verify cap-evals is deployed and cap-admin can read its bundle state.'
    );
  }
  const resources = decodeExport(exported);
  const summary = summarizeBundle('cap-evals', {}, {}, resources);
  const jobId = summary.ids[`jobs.${jobKey}`];
  if (!jobId) {
    throw new ActionRefused(
      `Job ${jobKey} was not found in cap-evals bundle state (${path})`,
      404,
      'Deploy cap-evals for this environment and retry.'
    );
  }
  return jobId;
}

async function ensureNoActiveRunSp(spApiCall: ApiCall, jobId: string, jobKey: EvalJobKey): Promise<void> {
  let raw: unknown;
  try {
    raw = await spApiCall('GET', '/api/2.2/jobs/runs/list', {
      job_id: jobId,
      active_only: 'true',
      limit: '1',
    });
  } catch (e) {
    throw new ActionRefused(
      `Active-run check failed for ${jobKey} (job ${jobId}): ${errorMessage(e)}`,
      502,
      'Retry once the Databricks Jobs API is reachable.'
    );
  }
  const runs = isObj(raw) && Array.isArray(raw.runs) ? raw.runs : [];
  if (runs.length > 0 && isObj(runs[0])) {
    const activeRunId = strOrNull(runs[0].run_id) ?? 'unknown';
    const stateObj = isObj(runs[0].state) ? runs[0].state : {};
    const lifeCycle = typeof stateObj.life_cycle_state === 'string' ? stateObj.life_cycle_state : 'ACTIVE';
    throw new ActionRefused(
      `Refused: ${jobKey} already has an active run (${activeRunId}, state ${lifeCycle})`,
      409,
      `Wait for active run ${activeRunId} to finish before launching another.`
    );
  }
}

export async function queryDailySpendUsdObo(oboRunSql: SqlRunner, table: string): Promise<number> {
  const sql = [
    'SELECT COALESCE(SUM(action_cost), 0) AS daily_spent_usd',
    'FROM (',
    '  SELECT',
    '    action_id,',
    '    MAX(COALESCE(estimated_cost_usd, 0)) AS action_cost,',
    "    MAX(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS has_failed",
    '  FROM IDENTIFIER(:tbl)',
    '  WHERE clicked_at >= current_timestamp() - INTERVAL 24 HOURS',
    "    AND status IN ('started', 'succeeded', 'failed')",
    '  GROUP BY action_id',
    ')',
    'WHERE has_failed = 0',
  ].join('\n');

  let rows: string[][];
  try {
    rows = await oboRunSql(sql, { tbl: table });
  } catch (e) {
    throw classifyActionsSqlError(e, 'read');
  }
  const val = Number(rows[0]?.[0] ?? 0);
  if (!Number.isFinite(val) || val < 0) {
    throw new ActionRefused(
      'Invalid 24h daily spend result from cap_obs.app_actions_v1',
      502,
      'Retry in a few seconds.'
    );
  }
  return val;
}

async function insertAuditRowObo(
  oboRunSql: SqlRunner,
  table: string,
  row: {
    action_id: string;
    clicked_by: string;
    action_name: AppActionName;
    target_resource: string;
    params_sha256: string;
    params_summary: string;
    confirm_token_id: string;
    estimated_cost_usd: number | null;
    status: 'started' | 'succeeded' | 'failed';
    result_run_id?: string | null;
    result_ref?: string | null;
    error_code?: string | null;
  }
): Promise<void> {
  const sql = [
    'INSERT INTO IDENTIFIER(:tbl) (',
    '  action_id, clicked_at, clicked_by, action_name, target_resource,',
    '  params_sha256, params_summary, confirm_token_id, estimated_cost_usd,',
    '  status, result_run_id, result_ref, error_code',
    ') VALUES (',
    '  :action_id, current_timestamp(), :clicked_by, :action_name, :target_resource,',
    "  :params_sha256, :params_summary, :confirm_token_id, CAST(NULLIF(:estimated_cost_usd, '') AS DOUBLE),",
    "  :status, NULLIF(:result_run_id, ''), NULLIF(:result_ref, ''), NULLIF(:error_code, '')",
    ')',
  ].join('\n');

  await oboRunSql(sql, {
    tbl: table,
    action_id: row.action_id,
    clicked_by: row.clicked_by,
    action_name: row.action_name,
    target_resource: row.target_resource,
    params_sha256: row.params_sha256,
    params_summary: row.params_summary,
    confirm_token_id: row.confirm_token_id,
    estimated_cost_usd: row.estimated_cost_usd === null ? '' : String(row.estimated_cost_usd),
    status: row.status,
    result_run_id: row.result_run_id ?? '',
    result_ref: row.result_ref ?? '',
    error_code: row.error_code ?? '',
  });
}

function checkSpendCeilings(
  estimatedCostUsd: number | null,
  maxLaunchUsd: number,
  dailySpentUsd: number,
  dailyUsdCap: number
): void {
  if (estimatedCostUsd !== null && estimatedCostUsd > maxLaunchUsd) {
    throw new ActionRefused(
      `Estimated cost ($${estimatedCostUsd.toFixed(2)}) exceeds per-launch cap ($${maxLaunchUsd.toFixed(2)})`,
      403,
      'Reduce attempts or suite scope, or raise bundles.admin.max_launch_usd via a change set.'
    );
  }
  const requested = estimatedCostUsd ?? 0;
  if (dailySpentUsd + requested > dailyUsdCap) {
    throw new ActionRefused(
      `24h eval spend limit exceeded: spent $${dailySpentUsd.toFixed(2)} + requested $${requested.toFixed(2)} > daily cap $${dailyUsdCap.toFixed(2)}`,
      403,
      'Wait for the 24h window to roll over or raise bundles.admin.eval_daily_usd_cap via a change set.'
    );
  }
}

export function createActionBroker(deps: ActionBrokerDeps) {
  const { env, actionsEnv, confirmStore, spApiCall } = deps;

  async function getStatus(oboRunSql: SqlRunner): Promise<AppActionsStatusResponse> {
    await resolveCurrentUserObo(oboRunSql);
    const rawEnv = actionsEnv();
    const allowEvalLaunch = rawEnv.allowEvalLaunchRaw === 'true';

    let maxLaunchUsd: number | null = null;
    let dailyUsdCap: number | null = null;
    let problem: string | null = null;

    try {
      maxLaunchUsd = parsePositiveCapUsd(rawEnv.maxLaunchUsdRaw, 'CAP_MAX_LAUNCH_USD');
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
    }
    try {
      dailyUsdCap = parsePositiveCapUsd(rawEnv.dailyUsdCapRaw, 'CAP_EVAL_DAILY_USD_CAP');
    } catch (e) {
      problem = problem ?? (e instanceof Error ? e.message : String(e));
    }
    if (!allowEvalLaunch && !problem) {
      problem = `bundles.admin.allow_eval_launch is "false" — enable it via a change set in config/${env.target}/kit.yaml before launching from the app.`;
    }

    let dailySpentUsd = 0;
    let auditTableReady = true;
    try {
      const table = tableName(env.catalog);
      dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table);
    } catch (e) {
      auditTableReady = false;
      problem = problem ?? (e instanceof Error ? e.message : String(e));
    }

    const dailyRemainingUsd =
      dailyUsdCap === null ? null : Math.max(0, Number((dailyUsdCap - dailySpentUsd).toFixed(4)));

    return {
      allowEvalLaunch,
      maxLaunchUsd,
      dailyUsdCap,
      dailySpentUsd,
      dailyRemainingUsd,
      auditTableReady,
      problem,
    };
  }

  async function prepareLaunchEval(oboRunSql: SqlRunner, body: unknown): Promise<PrepareActionResponse> {
    const { action_name, params } = validatePrepareRequest(body);
    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverScimIfAvailable(spApiCall, clickedBy, env.target);

    const table = tableName(env.catalog);
    const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table);
    checkSpendCeilings(params.estimated_cost_usd, guardrails.maxLaunchUsd, dailySpentUsd, guardrails.dailyUsdCap);

    const jobId = await lookupEvalJobIdSp(spApiCall, env, params.job_key);
    await ensureNoActiveRunSp(spApiCall, jobId, params.job_key);

    const targetResource = `${params.job_key}:${jobId}`;
    const paramsSha256 = computeParamsSha256(params);
    const { summary, hasInvisibleUnicode: hasInvisible } = buildParamsSummary(params);

    const { confirmToken, confirmTokenId, expiresAt } = confirmStore.sign({
      clicked_by: clickedBy,
      action_name,
      job_key: params.job_key,
      target_resource: targetResource,
      job_id: jobId,
      params_sha256: paramsSha256,
      params_summary: summary,
      estimated_cost_usd: params.estimated_cost_usd,
      validated_params: params,
    });

    const card: ActionConfirmCardData = {
      action_name,
      job_key: params.job_key,
      target_resource: targetResource,
      suite: params.suite,
      arms: params.arms,
      attempts: params.attempts,
      n_concurrent: params.n_concurrent,
      estimated_cost_usd: params.estimated_cost_usd,
      requires_unknown_cost_ack: params.estimated_cost_usd === null,
      unknown_cost_warning: params.estimated_cost_usd === null ? UNKNOWN_COST_WARNING : null,
      reason: params.reason ?? null,
      target_part: params.target_part ?? null,
      params_sha256: paramsSha256,
      params_summary: summary,
      clicked_by: clickedBy,
      audit_notice: APP_ACTIONS_AUDIT_NOTICE,
      daily_spent_usd: dailySpentUsd,
      daily_cap_usd: guardrails.dailyUsdCap,
      max_launch_usd: guardrails.maxLaunchUsd,
      has_invisible_unicode: hasInvisible,
      expires_at: expiresAt,
    };

    return {
      confirm_token: confirmToken,
      confirm_token_id: confirmTokenId,
      expires_at: expiresAt,
      card,
    };
  }

  async function confirmLaunchEval(oboRunSql: SqlRunner, body: unknown): Promise<ConfirmActionResponse> {
    if (!isObj(body)) {
      throw new ActionRefused('Request body must be a JSON object', 400, 'Submit a valid confirmation payload.');
    }
    rejectForbiddenKeys(body, 'confirm');

    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverScimIfAvailable(spApiCall, clickedBy, env.target);

    const verified = confirmStore.consume(body.confirm_token, clickedBy);
    if (!verified.ok) {
      throw new ActionRefused(verified.error, verified.status, 'Prepare the action again from the UI.');
    }
    const payload = verified.payload;

    if (payload.estimated_cost_usd === null && body.acknowledge_unknown_cost !== true) {
      throw new ActionRefused(
        `${UNKNOWN_COST_WARNING} — explicit acknowledge_unknown_cost: true is required`,
        400,
        'Check the unknown-cost acknowledgement box before confirming.'
      );
    }

    const table = tableName(env.catalog);
    const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table);
    checkSpendCeilings(payload.estimated_cost_usd, guardrails.maxLaunchUsd, dailySpentUsd, guardrails.dailyUsdCap);

    await ensureNoActiveRunSp(spApiCall, payload.job_id, payload.job_key);

    const actionId = randomUUID();

    // CRITICAL INVARIANT: Insert 'started' via OBO SQL BEFORE calling jobs/run-now.
    // If this insert fails for any reason, refuse immediately — NEVER call jobs/run-now unaudited.
    try {
      await insertAuditRowObo(oboRunSql, table, {
        action_id: actionId,
        clicked_by: clickedBy,
        action_name: payload.action_name,
        target_resource: payload.target_resource,
        params_sha256: payload.params_sha256,
        params_summary: payload.params_summary,
        confirm_token_id: payload.confirm_token_id,
        estimated_cost_usd: payload.estimated_cost_usd,
        status: 'started',
      });
    } catch (e) {
      throw classifyActionsSqlError(e, 'write');
    }

    // Strictly allowlisted job_id + job_parameters (never user-supplied raw keys).
    const jobParams: Record<string, string> = {
      suite: payload.validated_params.suite,
      arms: payload.validated_params.arms[0],
      attempts: String(payload.validated_params.attempts),
      n_concurrent: String(payload.validated_params.n_concurrent),
    };

    let runId = '';
    try {
      const launched = (await spApiCall('POST', '/api/2.2/jobs/run-now', undefined, {
        job_id: Number(payload.job_id) || payload.job_id,
        job_parameters: jobParams,
      })) as Json;
      runId = isObj(launched) ? (strOrNull(launched.run_id) ?? '') : '';
      if (!runId) {
        throw new Error('jobs/run-now returned no run_id');
      }
    } catch (e) {
      const errMsg = errorMessage(e);
      await insertAuditRowObo(oboRunSql, table, {
        action_id: actionId,
        clicked_by: clickedBy,
        action_name: payload.action_name,
        target_resource: payload.target_resource,
        params_sha256: payload.params_sha256,
        params_summary: payload.params_summary,
        confirm_token_id: payload.confirm_token_id,
        estimated_cost_usd: payload.estimated_cost_usd,
        status: 'failed',
        error_code: errMsg.slice(0, 120),
      }).catch(() => undefined);
      throw new ActionRefused(
        `Failed to launch ${payload.job_key}: ${errMsg}`,
        502,
        'Check the job permissions and retry.'
      );
    }

    const baseHost = env.workspaceUrl.replace(/\/+$/, '');
    const resultRef = baseHost ? `${baseHost}/jobs/${payload.job_id}/runs/${runId}` : null;

    let auditWarning: string | undefined;
    try {
      await insertAuditRowObo(oboRunSql, table, {
        action_id: actionId,
        clicked_by: clickedBy,
        action_name: payload.action_name,
        target_resource: payload.target_resource,
        params_sha256: payload.params_sha256,
        params_summary: payload.params_summary,
        confirm_token_id: payload.confirm_token_id,
        estimated_cost_usd: payload.estimated_cost_usd,
        status: 'succeeded',
        result_run_id: runId,
        result_ref: resultRef,
      });
    } catch (e) {
      auditWarning = `Run ${runId} launched and 'started' row is recorded, but post-launch 'succeeded' audit write failed: ${errorMessage(e)}`;
    }

    return {
      action_id: actionId,
      action_name: payload.action_name,
      job_key: payload.job_key,
      job_id: payload.job_id,
      run_id: runId,
      result_ref: resultRef,
      estimated_cost_usd: payload.estimated_cost_usd,
      ...(auditWarning ? { audit_warning: auditWarning } : {}),
    };
  }

  return {
    getStatus,
    prepareLaunchEval,
    confirmLaunchEval,
  };
}
