// Closed App Actions Broker (`launch_eval_run`) for Release L.
//
// Security & trust invariants:
// 1. Closed action enum (`ALLOWED_APP_ACTIONS = ['launch_eval_run']`) — ZERO arbitrary URL, HTTP method, job_id, or free-form job_parameters.
// 2. Client NEVER supplies `estimated_cost_usd` — computed strictly on the server from OBO `prices.yaml` × calibrated per-trial tokens.
//    When unpriced (`null`), counts as `max_launch_usd` against BOTH per-launch and 24h daily caps (NEVER `$0`).
// 3. Job ID resolved via SP `jobs/list?name=<exact>` and verified via SP `jobs/get?job_id=<id>` (settings.name + run_as SP).
// 4. Fail-closed guardrails (`CAP_ALLOW_EVAL_LAUNCH === 'true'`, `0 < CAP_MAX_LAUNCH_USD <= 1000`, `0 < CAP_EVAL_DAILY_USD_CAP <= 1000`).
// 5. All SQL on `cap_obs.app_actions_v1` runs strictly via caller OBO (`oboRunSql` inside `asUser`). `cap-admin` SP has zero warehouse access.
// 6. Active-run refusal (HTTP 409) via SP `GET /api/2.2/jobs/runs/list?job_id=<id>&active_only=true&limit=1` at BOTH prepare and confirm.
// 7. Per-`job_key` in-process lock + post-`'started'` TOCTOU re-check of 24h daily spend and active runs before calling `jobs/run-now`.
// 8. 24h daily spend SQL sums EVERY `'started'` row using `COALESCE(estimated_cost_usd, CAST(:max_launch_usd AS DOUBLE))`;
//    completion rows (`'failed'`/`'refused'`/`'succeeded'`) NEVER reduce the sum.
// 9. Audit rows store structured fields ONLY in `params_summary` (never free-text `reason`/`target_part`) and fixed enum `error_code`.

import { createHash, randomUUID } from 'node:crypto';
import {
  ALLOWED_APP_ACTIONS,
  ALLOWED_EVAL_JOB_KEYS,
  ALLOWED_REASONING_EFFORTS,
  APP_ACTIONS_AUDIT_NOTICE,
  MAX_ARM_NAME_CHARS,
  MAX_EVAL_ATTEMPTS,
  MAX_EVAL_CONCURRENT,
  MAX_EVAL_SPEND_CAP_USD,
  MAX_REASON_CHARS,
  MAX_SUITE_PATH_CHARS,
  SPEND_COUNTING_NOTE,
  UNKNOWN_COST_WARNING,
  formatUnknownCostLimitNote,
  hasAsciiControlChars,
  hasInvisibleUnicode,
  type ActionConfirmCardData,
  type AppActionErrorCode,
  type AppActionName,
  type AppActionsStatusResponse,
  type ConfirmActionResponse,
  type EvalArmSpec,
  type EvalJobKey,
  type LaunchEvalRunInput,
  type PrepareActionResponse,
  type ReasoningEffort,
} from '../../shared/action-types';
import { loadPricesAsUser } from '../benchmarks';
import { PLAIN_CATALOG_RE, classifyDatabricksError, type ApiCall, type SqlRunner } from '../install-record';
import { errorMessage, summarizeService, type AppActionsEnv, type KitEnv } from '../kit';
import { ActionConfirmStore } from './confirm';

export const APP_ACTIONS_TABLE = 'cap_obs.app_actions_v1';

// Matches evals/harbor/cap_harbor/arms.py NAME = re.compile(r"[a-z][a-z0-9-]{0,39}")
const ARM_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
// Matches evals/harbor/harbor_job.py VARIANT = re.compile(r"[a-z0-9][a-z0-9._:@/+-]{0,79}")
const VARIANT_RE = /^[a-z0-9][a-z0-9._:@/+-]{0,79}$/;
const SKILL_ITEM_RE = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const MCP_FQN_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){2}$/;
const MODEL_FQN_RE = /^(anthropic|openai)\/([A-Za-z0-9_]+)\.cap_gateway\.([a-z0-9][a-z0-9_-]{0,62})$/;
const SUITE_CHARS_RE = /^[A-Za-z0-9._/-]+$/;
const PLAIN_DECIMAL_RE = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/;
const HARBOR_CONTROL_VARIANT = 'no-policy-tier';

export const EXPECTED_JOB_NAMES: Record<EvalJobKey, string> = {
  cap_harbor_regression: 'cap-harbor-regression',
  cap_harbor_codex: 'cap-harbor-codex',
};

const DEFAULT_GATEWAY_SERVICE: Record<EvalJobKey, string> = {
  cap_harbor_regression: 'coding_default',
  cap_harbor_codex: 'coding_codex',
};

// Calibrated per-trial token estimator grounded in docs/evidence/m15-calibration.md (lines 35-47, 83-99):
// - Claude Code (10 tasks x 5 attempts = 50 trials -> ~$4.30 at list DBU rates; ~126k input w/ ~94% cache reads + ~3.8k output):
//   7,500 uncached/cache_write + 118,700 cache_read + 3,800 output tokens/trial (~$0.088/trial on claude-sonnet-5-5).
// - Codex (10 tasks x 5 attempts = 50 trials -> ~$9.20 at list DBU rates; ~146.5k input w/ ~27% cache writes + ~4.5k output):
//   40,000 uncached/cache_write + 106,500 cache_read + 4,500 output tokens/trial (~$0.176/trial on gpt-6-1-sol).
export const CALIBRATED_TOKENS_PER_TRIAL: Record<
  EvalJobKey,
  { inputAndCacheWrite: number; cacheRead: number; output: number }
> = {
  cap_harbor_regression: { inputAndCacheWrite: 7_500, cacheRead: 118_700, output: 3_800 },
  cap_harbor_codex: { inputAndCacheWrite: 40_000, cacheRead: 106_500, output: 4_500 },
};

const KNOWN_SUITE_TASK_COUNTS: Record<string, number> = {
  'suites/calibrated.yaml': 10,
  'suites/smoke.yaml': 1,
};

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
  'model',
  'skills',
  'mcp_servers',
  'variant',
  'reasoning_effort',
  'reason',
  'target_part',
]);
const ALLOWED_ARM_SPEC_KEYS = new Set(['name', 'model', 'skills', 'mcp_servers', 'variant']);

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
      'Provide a relative path under suites/ ending in .yaml (e.g. suites/calibrated.yaml).'
    );
  }
  if (raw !== raw.trim() || raw.length === 0) {
    throw new ActionRefused(
      'suite must be a non-empty relative path without leading/trailing whitespace',
      400,
      'Provide a relative path under suites/ ending in .yaml (e.g. suites/calibrated.yaml).'
    );
  }
  if (raw.length > MAX_SUITE_PATH_CHARS) {
    throw new ActionRefused(
      `suite must be at most ${MAX_SUITE_PATH_CHARS} characters`,
      400,
      'Shorten the suite path under suites/.'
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
      'suite must be a shortest relative path under suites/ (no leading /, backslashes, .., ./, or //)',
      400,
      'Provide a clean relative path like suites/calibrated.yaml.'
    );
  }
  if (!SUITE_CHARS_RE.test(raw)) {
    throw new ActionRefused(
      'suite contains invalid characters (allowed: [A-Za-z0-9._/-])',
      400,
      'Provide a clean relative path like suites/calibrated.yaml.'
    );
  }
  if (!raw.startsWith('suites/') || !raw.endsWith('.yaml') || raw.length <= 'suites/.yaml'.length) {
    throw new ActionRefused(
      'suite must be a relative path under suites/ ending in .yaml (relative to evals/harbor)',
      400,
      'Provide a suite path such as suites/calibrated.yaml.'
    );
  }
  return raw;
}

function validateModelFqn(raw: unknown, catalog: string, fieldLabel: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ActionRefused(
      `${fieldLabel} must be a non-empty model string`,
      400,
      'Provide <provider>/<catalog>.cap_gateway.<service>.'
    );
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      `${fieldLabel} contains forbidden control or invisible characters`,
      400,
      'Use plain ASCII.'
    );
  }
  const m = MODEL_FQN_RE.exec(raw);
  if (!m) {
    throw new ActionRefused(
      `Invalid ${fieldLabel} ${JSON.stringify(raw)} (expected <anthropic|openai>/<catalog>.cap_gateway.<service>)`,
      400,
      'Select an installed gateway model service.'
    );
  }
  if (PLAIN_CATALOG_RE.test(catalog) && m[2] !== catalog) {
    throw new ActionRefused(
      `Invalid ${fieldLabel} catalog ${JSON.stringify(m[2])} (expected ${catalog})`,
      400,
      `Use a model service in catalog ${catalog}.`
    );
  }
  return raw;
}

function validateSkillsCsv(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== 'string') {
    throw new ActionRefused(`${fieldLabel} must be a comma-separated string`, 400, 'Provide comma-separated skills.');
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      `${fieldLabel} contains forbidden control or invisible characters`,
      400,
      'Use plain ASCII.'
    );
  }
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of parts) {
    if (item.includes('..') || item.startsWith('/') || item.includes('//') || !SKILL_ITEM_RE.test(item)) {
      throw new ActionRefused(
        `Invalid skill entry ${JSON.stringify(item)} in ${fieldLabel}`,
        400,
        'Provide valid skill names or paths.'
      );
    }
  }
  return parts.join(',');
}

function validateMcpServersCsv(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== 'string') {
    throw new ActionRefused(
      `${fieldLabel} must be a comma-separated string`,
      400,
      'Provide comma-separated 3-part Unity Catalog names.'
    );
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      `${fieldLabel} contains forbidden control or invisible characters`,
      400,
      'Use plain ASCII.'
    );
  }
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of parts) {
    if (!MCP_FQN_RE.test(item)) {
      throw new ActionRefused(
        `Invalid MCP server FQN ${JSON.stringify(item)} in ${fieldLabel} (expected <catalog>.<schema>.<name>)`,
        400,
        'Provide 3-part Unity Catalog MCP server names.'
      );
    }
  }
  return parts.join(',');
}

function validateVariant(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== 'string' || !raw) {
    throw new ActionRefused(`${fieldLabel} must be a non-empty string`, 400, 'Provide a valid variant tag.');
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw) || !VARIANT_RE.test(raw)) {
    throw new ActionRefused(
      `Invalid ${fieldLabel} ${JSON.stringify(raw)} (must match ${VARIANT_RE.source})`,
      400,
      'Provide a valid variant tag.'
    );
  }
  if (raw.split('+').includes(HARBOR_CONTROL_VARIANT)) {
    throw new ActionRefused(
      `${fieldLabel} cannot include ${HARBOR_CONTROL_VARIANT}`,
      400,
      `Remove ${HARBOR_CONTROL_VARIANT} from ${fieldLabel}.`
    );
  }
  return raw;
}

function validateArmSpec(raw: unknown, catalog: string): EvalArmSpec {
  if (!isObj(raw)) {
    throw new ActionRefused('Each entry in arms must be a JSON object', 400, 'Provide an arm object with a name.');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ARM_SPEC_KEYS.has(key)) {
      throw new ActionRefused(
        `Unknown key ${JSON.stringify(key)} in arm spec (allowed: name, model, skills, mcp_servers, variant)`,
        400,
        'Provide only allowed cap_harbor/arms.py keys.'
      );
    }
  }
  const name = raw.name;
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > MAX_ARM_NAME_CHARS ||
    hasAsciiControlChars(name) ||
    hasInvisibleUnicode(name) ||
    !ARM_NAME_RE.test(name) ||
    name === 'current'
  ) {
    throw new ActionRefused(
      `Invalid arm name ${JSON.stringify(name)} (must match ^[a-z][a-z0-9-]{0,39}$ and cannot be "current")`,
      400,
      'Provide a valid candidate arm name.'
    );
  }
  const spec: EvalArmSpec = { name };
  if (raw.model !== undefined) {
    spec.model = validateModelFqn(raw.model, catalog, `arm ${name} model`);
  }
  if (raw.skills !== undefined) {
    spec.skills = validateSkillsCsv(raw.skills, `arm ${name} skills`);
  }
  if (raw.mcp_servers !== undefined) {
    spec.mcp_servers = validateMcpServersCsv(raw.mcp_servers, `arm ${name} mcp_servers`);
  }
  if (raw.variant !== undefined) {
    spec.variant = validateVariant(raw.variant, `arm ${name} variant`);
  }
  return spec;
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

export function validatePrepareRequest(
  body: unknown,
  catalog = ''
): { action_name: AppActionName; params: LaunchEvalRunInput } {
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

  if (!Array.isArray(p.arms) || p.arms.length > 1) {
    throw new ActionRefused(
      'arms must be an array of length 0 (single-arm current) or 1 (one candidate arm)',
      400,
      'Provide [] or a single candidate arm object.'
    );
  }
  if (job_key === 'cap_harbor_codex' && p.arms.length > 0) {
    throw new ActionRefused(
      'cap_harbor_codex does not accept candidate arms (use top-level model/skills/mcp_servers/variant instead)',
      400,
      'Set arms: [] for cap_harbor_codex.'
    );
  }
  const arms: EvalArmSpec[] = p.arms.map((a) => validateArmSpec(a, catalog));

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

  const model = p.model !== undefined ? validateModelFqn(p.model, catalog, 'model') : undefined;
  const skills = p.skills !== undefined ? validateSkillsCsv(p.skills, 'skills') : undefined;
  const mcp_servers = p.mcp_servers !== undefined ? validateMcpServersCsv(p.mcp_servers, 'mcp_servers') : undefined;
  const variant = p.variant !== undefined ? validateVariant(p.variant, 'variant') : undefined;

  let reasoning_effort: ReasoningEffort | undefined;
  if (p.reasoning_effort !== undefined) {
    if (job_key !== 'cap_harbor_codex') {
      throw new ActionRefused(
        'reasoning_effort is only supported for cap_harbor_codex',
        400,
        'Remove reasoning_effort for cap_harbor_regression.'
      );
    }
    if (
      typeof p.reasoning_effort !== 'string' ||
      !(ALLOWED_REASONING_EFFORTS as readonly string[]).includes(p.reasoning_effort)
    ) {
      throw new ActionRefused(
        `Invalid reasoning_effort ${JSON.stringify(p.reasoning_effort)} (allowed: ${ALLOWED_REASONING_EFFORTS.join(', ')})`,
        400,
        'Choose low, medium, or high.'
      );
    }
    reasoning_effort = p.reasoning_effort as ReasoningEffort;
  }

  const reason = validateOptionalLabel(p.reason, 'reason');
  const target_part = validateOptionalLabel(p.target_part, 'target_part');

  return {
    action_name,
    params: {
      job_key,
      suite,
      arms,
      attempts: p.attempts,
      n_concurrent: p.n_concurrent,
      ...(model !== undefined ? { model } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(mcp_servers !== undefined ? { mcp_servers } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(reasoning_effort !== undefined ? { reasoning_effort } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(target_part !== undefined ? { target_part } : {}),
    },
  };
}

export function buildJobParameters(params: LaunchEvalRunInput): Record<string, string> {
  const base: Record<string, string> = {
    suite: params.suite,
    attempts: String(params.attempts),
    n_concurrent: String(params.n_concurrent),
  };
  if (params.model !== undefined) base.model = params.model;
  if (params.skills !== undefined) base.skills = params.skills;
  if (params.mcp_servers !== undefined) base.mcp_servers = params.mcp_servers;
  if (params.variant !== undefined) base.variant = params.variant;

  if (params.job_key === 'cap_harbor_regression') {
    if (params.arms.length > 0) {
      base.arms = JSON.stringify(params.arms);
    }
    return base;
  }

  // cap_harbor_codex has NO `arms` parameter in bundles/evals/resources/jobs.yml.
  if (params.reasoning_effort !== undefined) {
    base.reasoning_effort = params.reasoning_effort;
  }
  return base;
}

export function computeParamsSha256(params: LaunchEvalRunInput, estimatedCostUsd: number | null): string {
  const canonical = JSON.stringify({
    job_key: params.job_key,
    suite: params.suite,
    arms: params.arms,
    attempts: params.attempts,
    n_concurrent: params.n_concurrent,
    model: params.model ?? null,
    skills: params.skills ?? null,
    mcp_servers: params.mcp_servers ?? null,
    variant: params.variant ?? null,
    reasoning_effort: params.reasoning_effort ?? null,
    estimated_cost_usd: estimatedCostUsd,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// Structured fields ONLY in `params_summary` (written to `cap_obs.app_actions_v1` where `obs_readers` can read).
// Free-text `reason` and `target_part` are NEVER persisted in `params_summary`.
export function buildParamsSummary(
  params: LaunchEvalRunInput,
  estimatedCostUsd: number | null
): {
  summary: string;
  hasInvisibleUnicode: boolean;
} {
  const costStr = estimatedCostUsd === null ? 'unknown' : `$${estimatedCostUsd.toFixed(2)}`;
  const armsStr = params.arms.length === 0 ? 'current' : `current,${params.arms.map((a) => a.name).join(',')}`;
  const parts = [
    `job=${params.job_key}`,
    `suite=${params.suite}`,
    `arms=${armsStr}`,
    `attempts=${params.attempts}`,
    `n_concurrent=${params.n_concurrent}`,
    `est_cost=${costStr}`,
  ];
  if (params.model) parts.push(`model=${params.model}`);
  if (params.reasoning_effort) parts.push(`effort=${params.reasoning_effort}`);
  if (params.variant) parts.push(`variant=${params.variant}`);
  if (params.skills) parts.push(`skills=${params.skills}`);
  if (params.mcp_servers) parts.push(`mcp=${params.mcp_servers}`);
  if (params.arms[0]) {
    const a = params.arms[0];
    if (a.model) parts.push(`arm_model=${a.model}`);
    if (a.variant) parts.push(`arm_variant=${a.variant}`);
    if (a.skills) parts.push(`arm_skills=${a.skills}`);
    if (a.mcp_servers) parts.push(`arm_mcp=${a.mcp_servers}`);
  }

  const hasInvisible = Boolean(
    (params.reason && hasInvisibleUnicode(params.reason)) ||
      (params.target_part && hasInvisibleUnicode(params.target_part))
  );

  return {
    summary: parts.join(' '),
    hasInvisibleUnicode: hasInvisible,
  };
}

export function countSuiteTasksFromYaml(yamlText: string): number | null {
  const lines = yamlText.split(/\r?\n/);
  let inTaskNames = false;
  let taskNamesIndent = -1;
  let taskNamesCount = 0;

  let inTasks = false;
  let tasksIndent = -1;
  let tasksCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (/^task_names\s*:\s*$/.test(trimmed)) {
      inTaskNames = true;
      taskNamesIndent = indent;
      continue;
    }
    if (inTaskNames) {
      if (indent > taskNamesIndent && trimmed.startsWith('- ')) {
        taskNamesCount += 1;
        continue;
      }
      if (indent <= taskNamesIndent) {
        inTaskNames = false;
      }
    }

    if (/^tasks\s*:\s*$/.test(trimmed)) {
      inTasks = true;
      tasksIndent = indent;
      continue;
    }
    if (inTasks) {
      if (indent > tasksIndent && /^-\s+path\s*:/.test(trimmed)) {
        tasksCount += 1;
        continue;
      }
      if (indent <= tasksIndent) {
        inTasks = false;
      }
    }
  }

  if (taskNamesCount > 0) return taskNamesCount;
  if (tasksCount > 0) return tasksCount;
  return null;
}

export interface ActionBrokerDeps {
  env: KitEnv & { warehouse: string; workspaceId?: string };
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function verifyApproverScimIfAvailable(
  spApiCall: ApiCall,
  user: string,
  targetEnv: string,
  workspaceId?: string
): Promise<void> {
  const wsId =
    workspaceId && /^[0-9]+$/.test(workspaceId)
      ? workspaceId
      : process.env.DATABRICKS_WORKSPACE_ID && /^[0-9]+$/.test(process.env.DATABRICKS_WORKSPACE_ID)
        ? process.env.DATABRICKS_WORKSPACE_ID
        : undefined;

  const exactName = wsId ? `cap-approvers-${wsId}-${targetEnv}` : null;
  const filter = exactName ? `displayName eq "${exactName}"` : `displayName sw "cap-approvers-"`;

  let res: unknown;
  try {
    res = await spApiCall('GET', '/api/2.0/preview/scim/v2/Groups', {
      filter,
      attributes: 'displayName,members',
      count: '50',
    });
  } catch {
    // If SCIM is unavailable in this environment, UC's MODIFY grant on app_actions_v1 still enforces approver membership.
    return;
  }
  if (!isObj(res) || !Array.isArray(res.Resources)) return;

  const exactPattern = exactName
    ? new RegExp(`^${escapeRegExp(exactName)}$`)
    : new RegExp(`^cap-approvers-[0-9]+-${escapeRegExp(targetEnv)}$`);
  const matching = res.Resources.filter(
    (g): g is Json => isObj(g) && typeof g.displayName === 'string' && exactPattern.test(g.displayName)
  );
  if (matching.length === 0) return;
  if (matching.length > 1) {
    throw new ActionRefused(
      `Ambiguous approvers groups (${matching.length} matching cap-approvers-*-${targetEnv} groups found)`,
      403,
      'Set DATABRICKS_WORKSPACE_ID or ensure only one approvers group matches this workspace and environment.'
    );
  }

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

function verifyJobIdentity(jobObj: unknown, jobKey: EvalJobKey, jobId: string): void {
  const expectedName = EXPECTED_JOB_NAMES[jobKey];
  if (!isObj(jobObj) || !isObj(jobObj.settings)) {
    throw new ActionRefused(
      `Job ${jobId} returned invalid settings during identity verification`,
      502,
      'Verify cap-evals is deployed properly and retry.'
    );
  }
  const actualName = strOrNull(jobObj.settings.name);
  if (actualName !== expectedName) {
    throw new ActionRefused(
      `Job identity mismatch for ${jobKey} (job ${jobId}): expected name ${expectedName}, got ${JSON.stringify(actualName)}`,
      409,
      'Redeploy cap-evals so the job name matches the allowlisted kit job.'
    );
  }
  const runAs = isObj(jobObj.settings.run_as) ? jobObj.settings.run_as : null;
  const runAsSp = runAs ? strOrNull(runAs.service_principal_name) : null;
  if (!runAsSp || !runAsSp.trim() || runAsSp.includes('@')) {
    throw new ActionRefused(
      `Job identity mismatch for ${jobKey} (job ${jobId}): expected service_principal_name run_as identity`,
      409,
      'Ensure the eval job runs as the kit eval service principal.'
    );
  }
}

async function lookupAndVerifyEvalJobSp(spApiCall: ApiCall, jobKey: EvalJobKey): Promise<string> {
  const expectedName = EXPECTED_JOB_NAMES[jobKey];
  let listRes: unknown;
  try {
    listRes = await spApiCall('GET', '/api/2.2/jobs/list', { name: expectedName });
  } catch (e) {
    throw new ActionRefused(
      `Failed to look up ${expectedName} via jobs/list (${errorMessage(e)})`,
      502,
      'Verify cap-evals is deployed and cap-admin can view the eval jobs.'
    );
  }
  const jobs = isObj(listRes) && Array.isArray(listRes.jobs) ? listRes.jobs : [];
  const exactMatches = jobs.filter((j): j is Json => isObj(j) && isObj(j.settings) && j.settings.name === expectedName);
  if (exactMatches.length === 0) {
    throw new ActionRefused(
      `Job ${expectedName} was not found via jobs/list`,
      404,
      'Deploy cap-evals for this environment and retry.'
    );
  }
  if (exactMatches.length > 1) {
    throw new ActionRefused(
      `Multiple jobs named ${expectedName} found (${exactMatches.length}); refusing ambiguous target`,
      409,
      'Remove duplicate eval jobs so exactly one matches.'
    );
  }
  const jobId = strOrNull(exactMatches[0].job_id);
  if (!jobId) {
    throw new ActionRefused(`Job ${expectedName} returned no job_id`, 502, 'Retry in a few seconds.');
  }
  await verifyJobByIdSp(spApiCall, jobKey, jobId);
  return jobId;
}

async function verifyJobByIdSp(spApiCall: ApiCall, jobKey: EvalJobKey, jobId: string): Promise<void> {
  let jobGet: unknown;
  try {
    jobGet = await spApiCall('GET', '/api/2.2/jobs/get', { job_id: jobId });
  } catch (e) {
    throw new ActionRefused(
      `Failed to verify job identity for ${jobKey} (job ${jobId}): ${errorMessage(e)}`,
      502,
      'Verify cap-evals job exists and retry.'
    );
  }
  verifyJobIdentity(jobGet, jobKey, jobId);
}

async function resolveModelDestinationSp(
  spApiCall: ApiCall,
  catalog: string,
  modelFqn: string | undefined,
  defaultServiceName: string,
  requireInstalled: boolean
): Promise<string | null> {
  if (!PLAIN_CATALOG_RE.test(catalog)) return null;
  let serviceFqn = `${catalog}.cap_gateway.${defaultServiceName}`;
  if (modelFqn) {
    const m = MODEL_FQN_RE.exec(modelFqn);
    if (!m) {
      if (requireInstalled) {
        throw new ActionRefused(`Invalid model ${modelFqn}`, 400, 'Select an installed gateway model.');
      }
      return null;
    }
    serviceFqn = `${m[2]}.cap_gateway.${m[3]}`;
  }
  try {
    const svc = await spApiCall('GET', `/api/2.1/unity-catalog/model-services/${serviceFqn}`);
    const summary = summarizeService(serviceFqn, svc, null);
    return summary.destinations[0] ?? null;
  } catch (e) {
    if (requireInstalled) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') {
        throw new ActionRefused(
          `Model service ${serviceFqn} is not installed`,
          400,
          'Select an installed gateway model service.'
        );
      }
      throw new ActionRefused(
        `Failed to verify model service ${serviceFqn} (${errorMessage(e)})`,
        502,
        'Retry once Unity Catalog model-services API is reachable.'
      );
    }
    return null;
  }
}

async function resolveSuiteTaskCountObo(
  oboRunSql: SqlRunner,
  catalog: string,
  target: string,
  inputsDigest: string | null,
  suite: string
): Promise<number | null> {
  if (inputsDigest && PLAIN_CATALOG_RE.test(catalog)) {
    const suitePath = `/Volumes/${catalog}/cap_ops/inputs/${target}/${inputsDigest}/evals/harbor/${suite}`;
    try {
      const rows = await oboRunSql(
        `SELECT value FROM read_files('${suitePath}', format => 'text', wholeText => true) LIMIT 1`
      );
      const raw = rows[0]?.[0];
      if (typeof raw === 'string' && raw.trim()) {
        const parsed = countSuiteTasksFromYaml(raw);
        if (parsed !== null) return parsed;
      }
    } catch {
      // Fall back to safe known suite table when suite file isn't in applied inputs yet.
    }
  }
  return KNOWN_SUITE_TASK_COUNTS[suite] ?? null;
}

async function estimateEvalCostServerSide(opts: {
  env: KitEnv;
  oboRunSql: SqlRunner;
  spApiCall: ApiCall;
  params: LaunchEvalRunInput;
}): Promise<{ estimatedCostUsd: number | null; costBasisNote: string }> {
  const { env, oboRunSql, spApiCall, params } = opts;
  const defaultSvc = DEFAULT_GATEWAY_SERVICE[params.job_key];

  // Verify explicitly requested models are installed and resolve destinations for pricing.
  const currentDest = await resolveModelDestinationSp(
    spApiCall,
    env.catalog,
    params.model,
    defaultSvc,
    Boolean(params.model)
  );
  const candidateArm = params.arms[0];
  let candidateDest: string | null = null;
  if (candidateArm) {
    if (candidateArm.model) {
      candidateDest = await resolveModelDestinationSp(spApiCall, env.catalog, candidateArm.model, defaultSvc, true);
    } else {
      candidateDest = currentDest;
    }
  }

  const priceResult = await loadPricesAsUser({
    catalog: env.catalog,
    target: env.target,
    kitFolder: env.kitFolder,
    runSql: oboRunSql,
    exportWorkspace: (path) => spApiCall('GET', '/api/2.0/workspace/export', { path, format: 'SOURCE' }),
  });

  const taskCount = await resolveSuiteTaskCountObo(
    oboRunSql,
    env.catalog,
    env.target,
    priceResult.installInputsDigest,
    params.suite
  );
  const armCount = 1 + params.arms.length;
  const tok = CALIBRATED_TOKENS_PER_TRIAL[params.job_key];

  if (taskCount === null || !currentDest) {
    return {
      estimatedCostUsd: null,
      costBasisNote:
        'Cost unknown (suite task count or model destination unavailable; docs/evidence/m15-calibration.md)',
    };
  }
  const currentPrice = priceResult.prices[currentDest];
  if (!currentPrice) {
    return {
      estimatedCostUsd: null,
      costBasisNote: `Cost unknown (${currentDest} missing from prices.yaml; docs/evidence/m15-calibration.md)`,
    };
  }

  const costForEntry = (entry: { input: number; cache_read: number; output: number }) =>
    (tok.inputAndCacheWrite * entry.input + tok.cacheRead * entry.cache_read + tok.output * entry.output) / 1_000_000;

  let totalUsd = costForEntry(currentPrice) * taskCount * params.attempts;
  if (candidateArm) {
    if (!candidateDest || !priceResult.prices[candidateDest]) {
      return {
        estimatedCostUsd: null,
        costBasisNote: `Cost unknown (candidate ${candidateDest ?? 'model'} missing from prices.yaml; docs/evidence/m15-calibration.md)`,
      };
    }
    totalUsd += costForEntry(priceResult.prices[candidateDest]) * taskCount * params.attempts;
  }

  const rounded = Math.round(totalUsd * 100) / 100;
  return {
    estimatedCostUsd: rounded,
    costBasisNote: `Estimated from prices.yaml × calibrated per-trial tokens (docs/evidence/m15-calibration.md): ${taskCount} tasks × ${params.attempts} attempts × ${armCount} arm(s)`,
  };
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

// 24h daily spend SQL sums EVERY `'started'` row using `COALESCE(estimated_cost_usd, CAST(:max_launch_usd AS DOUBLE))`.
// Completion rows (`'failed'` / `'refused'` / `'succeeded'`) NEVER reduce the sum and NEVER double-count.
export async function queryDailySpendUsdObo(
  oboRunSql: SqlRunner,
  table: string,
  maxLaunchUsd: number
): Promise<number> {
  const sql = [
    'SELECT COALESCE(SUM(COALESCE(estimated_cost_usd, CAST(:max_launch_usd AS DOUBLE))), 0) AS daily_spent_usd',
    'FROM IDENTIFIER(:tbl)',
    'WHERE clicked_at >= current_timestamp() - INTERVAL 24 HOURS',
    "  AND status = 'started'",
  ].join('\n');

  let rows: string[][];
  try {
    rows = await oboRunSql(sql, { tbl: table, max_launch_usd: String(maxLaunchUsd) });
  } catch (e) {
    throw classifyActionsSqlError(e, 'read');
  }
  const rawCell = rows[0]?.[0];
  if (rows.length === 0 || rawCell === null || rawCell === undefined || String(rawCell).trim() === '') {
    throw new ActionRefused('Empty 24h daily spend result from cap_obs.app_actions_v1', 502, 'Retry in a few seconds.');
  }
  const val = Number(rawCell);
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
    status: 'started' | 'succeeded' | 'failed' | 'refused';
    result_run_id?: string | null;
    result_ref?: string | null;
    error_code?: AppActionErrorCode | null;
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
  const effectiveCost = estimatedCostUsd ?? maxLaunchUsd;
  if (effectiveCost > maxLaunchUsd) {
    throw new ActionRefused(
      `Estimated cost ($${effectiveCost.toFixed(2)}) exceeds per-launch cap ($${maxLaunchUsd.toFixed(2)})`,
      403,
      'Reduce attempts or suite scope, or raise bundles.admin.max_launch_usd via a change set.'
    );
  }
  if (dailySpentUsd + effectiveCost > dailyUsdCap) {
    const label =
      estimatedCostUsd === null ? `unknown (counted as $${effectiveCost.toFixed(2)})` : `$${effectiveCost.toFixed(2)}`;
    throw new ActionRefused(
      `24h eval spend limit exceeded: spent $${dailySpentUsd.toFixed(2)} + requested ${label} > daily cap $${dailyUsdCap.toFixed(2)}`,
      403,
      'Wait for the 24h window to roll over or raise bundles.admin.eval_daily_usd_cap via a change set.'
    );
  }
}

export function createActionBroker(deps: ActionBrokerDeps) {
  const { env, actionsEnv, confirmStore, spApiCall } = deps;
  const inFlightJobs = new Set<EvalJobKey>();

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
      const effectiveMax = maxLaunchUsd ?? MAX_EVAL_SPEND_CAP_USD;
      dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, effectiveMax);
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
    const { action_name, params } = validatePrepareRequest(body, env.catalog);
    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverScimIfAvailable(spApiCall, clickedBy, env.target, env.workspaceId);

    const { estimatedCostUsd, costBasisNote } = await estimateEvalCostServerSide({
      env,
      oboRunSql,
      spApiCall,
      params,
    });

    const table = tableName(env.catalog);
    const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd);
    checkSpendCeilings(estimatedCostUsd, guardrails.maxLaunchUsd, dailySpentUsd, guardrails.dailyUsdCap);

    const jobId = await lookupAndVerifyEvalJobSp(spApiCall, params.job_key);
    await ensureNoActiveRunSp(spApiCall, jobId, params.job_key);

    const targetResource = `${params.job_key}:${jobId}`;
    const paramsSha256 = computeParamsSha256(params, estimatedCostUsd);
    const { summary, hasInvisibleUnicode: hasInvisible } = buildParamsSummary(params, estimatedCostUsd);

    const { confirmToken, confirmTokenId, expiresAt } = confirmStore.sign({
      clicked_by: clickedBy,
      action_name,
      job_key: params.job_key,
      target_resource: targetResource,
      job_id: jobId,
      params_sha256: paramsSha256,
      params_summary: summary,
      estimated_cost_usd: estimatedCostUsd,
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
      estimated_cost_usd: estimatedCostUsd,
      cost_basis_note: costBasisNote,
      spend_counting_note: SPEND_COUNTING_NOTE,
      requires_unknown_cost_ack: estimatedCostUsd === null,
      unknown_cost_warning:
        estimatedCostUsd === null
          ? `${UNKNOWN_COST_WARNING} (${formatUnknownCostLimitNote(guardrails.maxLaunchUsd)})`
          : null,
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
    await verifyApproverScimIfAvailable(spApiCall, clickedBy, env.target, env.workspaceId);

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

    if (inFlightJobs.has(payload.job_key)) {
      throw new ActionRefused(
        `Another launch confirmation is already in progress for ${payload.job_key}`,
        409,
        'Wait for the in-progress launch to finish before confirming another.'
      );
    }
    inFlightJobs.add(payload.job_key);

    try {
      const table = tableName(env.catalog);
      const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd);
      checkSpendCeilings(payload.estimated_cost_usd, guardrails.maxLaunchUsd, dailySpentUsd, guardrails.dailyUsdCap);

      await verifyJobByIdSp(spApiCall, payload.job_key, payload.job_id);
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

      // Post-'started' TOCTOU re-check (covers multi-instance races before calling jobs/run-now):
      const postInsertDailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd);
      if (postInsertDailySpentUsd > guardrails.dailyUsdCap) {
        await insertAuditRowObo(oboRunSql, table, {
          action_id: actionId,
          clicked_by: clickedBy,
          action_name: payload.action_name,
          target_resource: payload.target_resource,
          params_sha256: payload.params_sha256,
          params_summary: payload.params_summary,
          confirm_token_id: payload.confirm_token_id,
          estimated_cost_usd: payload.estimated_cost_usd,
          status: 'refused',
          error_code: 'DAILY_CAP_RACE',
        }).catch(() => undefined);
        throw new ActionRefused(
          `24h eval spend limit exceeded after audit reservation ($${postInsertDailySpentUsd.toFixed(2)} > $${guardrails.dailyUsdCap.toFixed(2)})`,
          403,
          'Wait for the 24h window to roll over or raise bundles.admin.eval_daily_usd_cap via a change set.'
        );
      }

      try {
        await ensureNoActiveRunSp(spApiCall, payload.job_id, payload.job_key);
      } catch (e) {
        const errCode: AppActionErrorCode =
          e instanceof ActionRefused && e.status === 409 ? 'ACTIVE_RUN_RACE' : 'ACTIVE_RUN_CHECK_FAILED';
        await insertAuditRowObo(oboRunSql, table, {
          action_id: actionId,
          clicked_by: clickedBy,
          action_name: payload.action_name,
          target_resource: payload.target_resource,
          params_sha256: payload.params_sha256,
          params_summary: payload.params_summary,
          confirm_token_id: payload.confirm_token_id,
          estimated_cost_usd: payload.estimated_cost_usd,
          status: 'refused',
          error_code: errCode,
        }).catch(() => undefined);
        throw e;
      }

      const jobParams = buildJobParameters(payload.validated_params);

      let runId = '';
      let runNowErrorCode: AppActionErrorCode = 'RUN_NOW_FAILED';
      try {
        const launched = (await spApiCall('POST', '/api/2.2/jobs/run-now', undefined, {
          job_id: Number(payload.job_id) || payload.job_id,
          job_parameters: jobParams,
        })) as Json;
        runId = isObj(launched) ? (strOrNull(launched.run_id) ?? '') : '';
        if (!runId) {
          runNowErrorCode = 'MISSING_RUN_ID';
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
          error_code: runNowErrorCode,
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
    } finally {
      inFlightJobs.delete(payload.job_key);
    }
  }

  return {
    getStatus,
    prepareLaunchEval,
    confirmLaunchEval,
  };
}
