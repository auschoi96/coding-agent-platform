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
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_APP_ACTIONS,
  ALLOWED_EVAL_JOB_KEYS,
  ALLOWED_EVAL_SUITE_ROLES,
  ALLOWED_PRE_REGISTERED_CLAIMS,
  ALLOWED_REASONING_EFFORTS,
  APP_ACTIONS_AUDIT_NOTICE,
  MAX_ARM_NAME_CHARS,
  MAX_EVAL_ATTEMPTS,
  MAX_EVAL_CANDIDATE_ARMS,
  MAX_EVAL_CONCURRENT,
  MAX_EVAL_SPEND_CAP_USD,
  MAX_MEASUREMENT_GROUP_SUITES,
  MAX_REASON_CHARS,
  MAX_SUITE_PATH_CHARS,
  SPEND_COUNTING_NOTE,
  UNKNOWN_COST_WARNING,
  formatUnknownCostWarning,
  hasAsciiControlChars,
  hasInvisibleUnicode,
  type ActionConfirmCardData,
  type AppActionErrorCode,
  type AppActionName,
  type AppActionsStatusResponse,
  type ChildCancelResult,
  type ChildRunResult,
  type ConfirmActionResponse,
  type EvalArmSpec,
  type EvalJobKey,
  type EvalPreRegisteredClaim,
  type EvalSuiteRole,
  type FailedChildLaunch,
  type LaunchEvalRunInput,
  type PrepareActionResponse,
  type ReasoningEffort,
  type SuiteLaunchSpec,
} from '../../shared/action-types';
import type { BenchmarkSuiteProfileSummary } from '../../shared/benchmark-types';
import { getClaimRefusalReason, hasValidSuiteMargin } from '../../shared/claim-eligibility';
import { lookupPrice } from '../assistant/runtime';
import { loadPricesAsUser } from '../benchmarks';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  readInstallRecord,
  type ApiCall,
  type SqlRunner,
} from '../install-record';
import { errorMessage, isEvalLaunchAllowed, summarizeService, type AppActionsEnv, type KitEnv } from '../kit';
import { parseSimpleSuiteTaskPaths, parseSuiteProfileYamlStrict } from '../tasks-staging';
import { ActionConfirmStore, type SignedChildProfileMeta } from './confirm';
import {
  MAX_DATASET_ARMS,
  SHIPPED_REGISTRY_DATASET_SUITES,
  SHIPPED_SUITE_COUNTS,
  classifySuiteYamlForDatasets,
  isShippedRegistryDatasetSuite,
  lookupShippedSuiteTaskCount,
  resolveShippedSuiteRepoPath,
  yamlDeclaresNonEmptyDatasets,
  type ShippedSuiteEntry,
  type SuiteYamlDatasetClassification,
} from './shipped-suites';

export {
  MAX_DATASET_ARMS,
  SHIPPED_REGISTRY_DATASET_SUITES,
  SHIPPED_SUITE_COUNTS,
  classifySuiteYamlForDatasets,
  isShippedRegistryDatasetSuite,
  lookupShippedSuiteTaskCount,
  yamlDeclaresNonEmptyDatasets,
  type ShippedSuiteEntry,
  type SuiteYamlDatasetClassification,
};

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

// Pinned against `bundles/evals/resources/jobs.yml` model defaults for each eval Job.
export const REQUIRED_MODEL_PROVIDER_PREFIX: Readonly<Record<EvalJobKey, 'anthropic/' | 'openai/'>> = {
  cap_harbor_regression: 'anthropic/',
  cap_harbor_codex: 'openai/',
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

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATE_REPO_ROOT = path.resolve(MODULE_DIR, '../../../../..');
// In a deployed Databricks App container only bundles/admin/app/dist is packaged (no evals/harbor/suites
// checkout on disk), so DEFAULT_CHECKOUT_ROOT is null there and resolveSuiteTaskCount falls back to
// SHIPPED_SUITE_COUNTS by path lookup (safe because the eval Job runs the anchored release's file and
// change-set overlays cannot write under evals/harbor/suites/).
const DEFAULT_CHECKOUT_ROOT: string | null = fs.existsSync(path.join(CANDIDATE_REPO_ROOT, 'evals/harbor/suites'))
  ? CANDIDATE_REPO_ROOT
  : null;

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
  'suites',
  'pre_registered_claim',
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
const ALLOWED_SUITE_SPEC_KEYS = new Set([
  'suite',
  'role',
  'false_approve_rate',
  'false_block_rate',
  'guard_false_alarm_rate',
  'guard_catch_15pt',
]);
export const MAX_GROUP_CONCURRENT_RUNS = 3;
const CANONICAL_ROLE_ORDER: Record<EvalSuiteRole, number> = {
  value: 0,
  guard: 1,
  diagnostic: 2,
};

export function canonicalGroupRoles(suites: ReadonlyArray<Pick<SuiteLaunchSpec, 'role'>>): string {
  const unique = Array.from(new Set(suites.map((s) => s.role)));
  unique.sort((a, b) => CANONICAL_ROLE_ORDER[a] - CANONICAL_ROLE_ORDER[b]);
  return unique.join(',');
}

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
  if (!isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: actionsEnv.allowEvalLaunchRaw })) {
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

const SUITE_ROOTS = ['evals/harbor/suites/', 'evals/kit-tests/suites/'] as const;
const OWN_SUITE_RE = /^evals\/harbor\/envs\/[a-z][a-z0-9-]{0,39}\/suites\/[a-z0-9][a-z0-9_-]*\.yaml$/;

export function validateSuitePath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ActionRefused(
      'suite must be a string',
      400,
      'Provide a relative path under suites/ or envs/<env>/suites/ ending in .yaml (e.g. suites/calibrated.yaml).'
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
    throw new ActionRefused(`suite must be at most ${MAX_SUITE_PATH_CHARS} characters`, 400, 'Shorten the suite path.');
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      'suite contains forbidden control or invisible Unicode characters',
      400,
      'Use only plain ASCII path characters [A-Za-z0-9._/-].'
    );
  }
  if (raw.includes(':') || raw.startsWith('/') || raw.includes('\\') || !SUITE_CHARS_RE.test(raw)) {
    throw new ActionRefused(
      'suite must be a relative path from evals/harbor with no scheme or backslashes',
      400,
      'Provide a clean relative path like suites/calibrated.yaml.'
    );
  }
  const resolved = path.posix.normalize(path.posix.join('evals/harbor', raw));
  const plain = path.posix.relative('evals/harbor', resolved);
  if (raw !== plain) {
    throw new ActionRefused(
      `suite must be a shortest relative path from evals/harbor (write ${JSON.stringify(plain)})`,
      400,
      'Provide a clean relative path like suites/calibrated.yaml.'
    );
  }
  const release =
    SUITE_ROOTS.some((root) => resolved.startsWith(root)) &&
    resolved.endsWith('.yaml') &&
    !resolved.endsWith('.profile.yaml');
  if (!release && !OWN_SUITE_RE.test(resolved)) {
    throw new ActionRefused(
      `suite resolves to ${resolved}, which is neither a release suite nor envs/<env>/suites/<name>.yaml`,
      400,
      'Provide a release suite (suites/*.yaml) or own-work suite (envs/<env>/suites/<name>.yaml).'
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

function validateUnitRate(raw: unknown, fieldLabel: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new ActionRefused(
      `${fieldLabel} must be a finite number in [0, 1]`,
      400,
      `Provide a valid probability between 0 and 1 for ${fieldLabel}.`
    );
  }
  return raw;
}

function validateSuiteLaunchSpec(raw: unknown, idx: number): SuiteLaunchSpec {
  if (!isObj(raw)) {
    throw new ActionRefused(
      `suites[${idx}] must be a JSON object with suite and role`,
      400,
      'Provide { suite, role } for each measurement group suite.'
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SUITE_SPEC_KEYS.has(key)) {
      throw new ActionRefused(
        `Unknown key ${JSON.stringify(key)} in suites[${idx}] (allowed: suite, role, false_approve_rate, false_block_rate, guard_false_alarm_rate, guard_catch_15pt)`,
        400,
        'Provide only allowlisted measurement-group suite fields.'
      );
    }
  }
  const suite = validateSuitePath(raw.suite);
  if (typeof raw.role !== 'string' || !(ALLOWED_EVAL_SUITE_ROLES as readonly string[]).includes(raw.role)) {
    throw new ActionRefused(
      `Invalid role ${JSON.stringify(raw.role)} in suites[${idx}] (allowed: ${ALLOWED_EVAL_SUITE_ROLES.join(', ')})`,
      400,
      'Tag each suite as value, guard, or diagnostic.'
    );
  }
  const spec: SuiteLaunchSpec = { suite, role: raw.role as EvalSuiteRole };
  if (raw.false_approve_rate !== undefined) {
    spec.false_approve_rate = validateUnitRate(raw.false_approve_rate, `suites[${idx}].false_approve_rate`);
  }
  if (raw.false_block_rate !== undefined) {
    spec.false_block_rate = validateUnitRate(raw.false_block_rate, `suites[${idx}].false_block_rate`);
  }
  if (raw.guard_false_alarm_rate !== undefined) {
    spec.guard_false_alarm_rate = validateUnitRate(raw.guard_false_alarm_rate, `suites[${idx}].guard_false_alarm_rate`);
  }
  if (raw.guard_catch_15pt !== undefined) {
    spec.guard_catch_15pt = validateUnitRate(raw.guard_catch_15pt, `suites[${idx}].guard_catch_15pt`);
  }
  return spec;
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

  let suites: SuiteLaunchSpec[] | undefined;
  if (p.suites !== undefined) {
    if (!Array.isArray(p.suites) || p.suites.length < 1 || p.suites.length > MAX_MEASUREMENT_GROUP_SUITES) {
      throw new ActionRefused(
        `suites must be an array of 1 to ${MAX_MEASUREMENT_GROUP_SUITES} { suite, role } objects`,
        400,
        `Select 1 to ${MAX_MEASUREMENT_GROUP_SUITES} suites (value, guard, diagnostic) for a measurement group.`
      );
    }
    const parsedSuites = p.suites.map((item, idx) => validateSuiteLaunchSpec(item, idx));
    const seenRoles = new Set<EvalSuiteRole>();
    const seenPaths = new Set<string>();
    for (const s of parsedSuites) {
      if (seenRoles.has(s.role)) {
        throw new ActionRefused(
          `Duplicate suite role ${JSON.stringify(s.role)} in measurement group`,
          400,
          'Assign at most one suite per role (value, guard, diagnostic).'
        );
      }
      if (seenPaths.has(s.suite)) {
        throw new ActionRefused(
          `Duplicate suite path ${JSON.stringify(s.suite)} in measurement group (a suite can hold only one role per group)`,
          400,
          'Pick distinct suites for each role in the measurement group.'
        );
      }
      seenRoles.add(s.role);
      seenPaths.add(s.suite);
    }
    parsedSuites.sort((a, b) => CANONICAL_ROLE_ORDER[a.role] - CANONICAL_ROLE_ORDER[b.role]);
    suites = parsedSuites;
  }

  let pre_registered_claim: EvalPreRegisteredClaim | undefined;
  if (p.pre_registered_claim !== undefined) {
    if (
      typeof p.pre_registered_claim !== 'string' ||
      !(ALLOWED_PRE_REGISTERED_CLAIMS as readonly string[]).includes(p.pre_registered_claim)
    ) {
      throw new ActionRefused(
        `Invalid pre_registered_claim ${JSON.stringify(p.pre_registered_claim)} (allowed: ${ALLOWED_PRE_REGISTERED_CLAIMS.join(', ')})`,
        400,
        'Choose "better" or "safe" as the pre-registered claim before launch.'
      );
    }
    pre_registered_claim = p.pre_registered_claim as EvalPreRegisteredClaim;
  } else if (suites) {
    pre_registered_claim = 'better';
  }

  const suite =
    p.suite !== undefined ? validateSuitePath(p.suite) : suites ? suites[0].suite : validateSuitePath(p.suite);

  if (!Array.isArray(p.arms) || p.arms.length > MAX_EVAL_CANDIDATE_ARMS) {
    throw new ActionRefused(
      `arms must be an array of length 0 (single-arm current) to ${MAX_EVAL_CANDIDATE_ARMS} candidate arms`,
      400,
      `Provide [] or 1 to ${MAX_EVAL_CANDIDATE_ARMS} candidate arm objects.`
    );
  }
  const arms: EvalArmSpec[] = p.arms.map((a) => validateArmSpec(a, catalog));
  const totalArms = 1 + arms.length;
  if (totalArms > MAX_DATASET_ARMS) {
    const candidateSuites = suites && suites.length > 0 ? suites.map((s) => s.suite) : [suite];
    const datasetSuite = candidateSuites.find((s) => isShippedRegistryDatasetSuite(s));
    if (datasetSuite) {
      throw new ActionRefused(
        `Registry-dataset suite ${JSON.stringify(datasetSuite)} runs at most ${MAX_DATASET_ARMS} arms (current plus ${MAX_DATASET_ARMS - 1} candidate); got ${totalArms}`,
        400,
        'Compare one candidate at a time on registry-dataset suites, or choose a local-task suite.'
      );
    }
  }
  const requiredProviderPrefix = REQUIRED_MODEL_PROVIDER_PREFIX[job_key];
  const seenArmNames = new Set<string>();
  for (const a of arms) {
    if (seenArmNames.has(a.name)) {
      throw new ActionRefused(
        `Duplicate candidate arm name ${JSON.stringify(a.name)}`,
        400,
        'Give each candidate arm a distinct name.'
      );
    }
    seenArmNames.add(a.name);
    if (a.model !== undefined && !a.model.startsWith(requiredProviderPrefix)) {
      throw new ActionRefused(
        `${job_key} candidate arm ${JSON.stringify(a.name)} model must use the ${requiredProviderPrefix} provider prefix`,
        400,
        `Use ${requiredProviderPrefix}<catalog>.cap_gateway.<service> for ${job_key} models.`
      );
    }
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

  const model = p.model !== undefined ? validateModelFqn(p.model, catalog, 'model') : undefined;
  if (model !== undefined && !model.startsWith(requiredProviderPrefix)) {
    throw new ActionRefused(
      `${job_key} model must use the ${requiredProviderPrefix} provider prefix`,
      400,
      `Use ${requiredProviderPrefix}<catalog>.cap_gateway.<service> for ${job_key} models.`
    );
  }
  const skills = p.skills !== undefined ? validateSkillsCsv(p.skills, 'skills') : undefined;
  const mcp_servers = p.mcp_servers !== undefined ? validateMcpServersCsv(p.mcp_servers, 'mcp_servers') : undefined;
  const variant = p.variant !== undefined ? validateVariant(p.variant, 'variant') : undefined;

  // Mirrors `evals/harbor/harbor_job.py`: `if (skills or mcp) and not a.variant: p.error(...)`.
  const hasTopLevelSkills = Boolean(skills && skills.split(',').some((s) => s.trim().length > 0));
  const hasTopLevelMcp = Boolean(mcp_servers && mcp_servers.split(',').some((s) => s.trim().length > 0));
  if ((hasTopLevelSkills || hasTopLevelMcp) && !variant) {
    throw new ActionRefused(
      'Top-level skills and mcp_servers require a variant name so the run does not join the as-shipped gate slot',
      400,
      'Provide a variant label, or configure skills/mcp_servers on a candidate arm instead of top-level params.'
    );
  }

  if (arms.length > 0) {
    const stripProvider = (raw: string): string => {
      const idx = raw.indexOf('/');
      return idx >= 0 ? raw.slice(idx + 1).trim() : raw.trim();
    };
    const canonicalCsv = (raw: string): string =>
      Array.from(
        new Set(
          raw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        )
      )
        .sort()
        .join(',');

    const baseModel = model !== undefined ? stripProvider(model) : undefined;
    const baseSkills = skills !== undefined ? canonicalCsv(skills) : undefined;
    const baseMcps = mcp_servers !== undefined ? canonicalCsv(mcp_servers) : undefined;
    const baseVariant = variant !== undefined ? variant.trim() : undefined;

    const seenSetups = new Map<string, string>();
    for (const a of arms) {
      const armModel = a.model !== undefined ? stripProvider(a.model) : undefined;
      const armSkills = a.skills !== undefined ? canonicalCsv(a.skills) : undefined;
      const armMcps = a.mcp_servers !== undefined ? canonicalCsv(a.mcp_servers) : undefined;
      const armVariant = a.variant !== undefined ? a.variant.trim() : undefined;

      const modelChanged =
        armModel !== undefined && (baseModel === undefined ? Boolean(armModel) : armModel !== baseModel);
      const skillsChanged = armSkills !== undefined && (baseSkills === undefined ? true : armSkills !== baseSkills);
      const mcpChanged = armMcps !== undefined && (baseMcps === undefined ? true : armMcps !== baseMcps);
      const variantChanged =
        armVariant !== undefined && (baseVariant === undefined ? Boolean(armVariant) : armVariant !== baseVariant);

      if (!modelChanged && !skillsChanged && !mcpChanged && !variantChanged) {
        throw new ActionRefused(
          `Candidate arm ${JSON.stringify(a.name)} is identical to current — this arm changes nothing`,
          400,
          'Change at least one of model, skills, mcp_servers, or variant relative to current.'
        );
      }

      const effModel = armModel !== undefined ? armModel : (baseModel ?? '__inherit_model__');
      const effSkills = armSkills !== undefined ? armSkills : (baseSkills ?? '__inherit_skills__');
      const effMcps = armMcps !== undefined ? armMcps : (baseMcps ?? '__inherit_mcp__');
      const effVariant = armVariant !== undefined ? armVariant : (baseVariant ?? '__inherit_variant__');
      const setupKey = JSON.stringify([effModel, effSkills, effMcps, effVariant]);
      const priorName = seenSetups.get(setupKey);
      if (priorName) {
        throw new ActionRefused(
          `Candidate arms ${JSON.stringify(priorName)} and ${JSON.stringify(a.name)} have the same setup`,
          400,
          'Make each candidate arm distinct before launching.'
        );
      }
      seenSetups.set(setupKey, a.name);
    }
  }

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
      ...(suites ? { suites } : {}),
      ...(pre_registered_claim ? { pre_registered_claim } : {}),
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

  if (params.arms.length > 0) {
    base.arms = JSON.stringify(params.arms);
  }
  if (params.job_key === 'cap_harbor_codex' && params.reasoning_effort !== undefined) {
    base.reasoning_effort = params.reasoning_effort;
  }
  if (params.pre_registered_claim !== undefined) {
    base.pre_registered_claim = params.pre_registered_claim;
  }
  return base;
}

/**
 * Generic E8 measurement-group child Job parameter builder shared across all eval Jobs
 * (`cap_harbor_regression`, `cap_harbor_codex`, future `cap_harbor_terminus`).
 * Emits all 12 E8 group Job parameters declared in `bundles/evals/resources/jobs.yml`
 * (`21:31Z` parity contract: `measurement_group`, `measurement_group_roles`, `suite_role`,
 * `launch_mode`, `pre_registered_claim`, plus optional `planned_power`, `sample_seed`,
 * `sample_draws`, `false_approve_rate`, `false_block_rate`, `guard_false_alarm_rate`,
 * `guard_catch_15pt`).
 */
export function buildGroupChildJobParameters(
  params: LaunchEvalRunInput,
  childSpec: SuiteLaunchSpec,
  childMeta: SignedChildProfileMeta | undefined,
  groupCtx: {
    actionId: string;
    roster: string;
    claim: EvalPreRegisteredClaim;
  }
): Record<string, string> {
  const base = buildJobParameters({
    ...params,
    suite: childSpec.suite,
  });
  base.measurement_group = groupCtx.actionId;
  base.measurement_group_roles = groupCtx.roster;
  base.suite_role = childSpec.role;
  base.launch_mode = 'measure_first';
  base.pre_registered_claim = groupCtx.claim;

  if (childMeta?.planned_power !== null && childMeta?.planned_power !== undefined) {
    base.planned_power = String(childMeta.planned_power);
  }
  if (childMeta?.sample_seed) {
    base.sample_seed = childMeta.sample_seed;
  }
  if (childMeta?.sample_draws !== null && childMeta?.sample_draws !== undefined) {
    base.sample_draws = String(childMeta.sample_draws);
  }
  const falseApprove = childSpec.false_approve_rate ?? childMeta?.false_approve_rate ?? null;
  if (falseApprove !== null && falseApprove !== undefined) {
    base.false_approve_rate = String(falseApprove);
  }
  const falseBlock = childSpec.false_block_rate ?? childMeta?.false_block_rate ?? null;
  if (falseBlock !== null && falseBlock !== undefined) {
    base.false_block_rate = String(falseBlock);
  }
  const guardFalseAlarm = childSpec.guard_false_alarm_rate ?? childMeta?.guard_false_alarm_rate ?? null;
  if (guardFalseAlarm !== null && guardFalseAlarm !== undefined) {
    base.guard_false_alarm_rate = String(guardFalseAlarm);
  }
  const guardCatch = childSpec.guard_catch_15pt ?? childMeta?.guard_catch_15pt ?? null;
  if (guardCatch !== null && guardCatch !== undefined) {
    base.guard_catch_15pt = String(guardCatch);
  }
  return base;
}

export function computeParamsSha256(params: LaunchEvalRunInput, estimatedCostUsd: number | null): string {
  const canonical = JSON.stringify({
    job_key: params.job_key,
    suite: params.suite,
    ...(params.suites ? { suites: params.suites } : {}),
    ...(params.pre_registered_claim ? { pre_registered_claim: params.pre_registered_claim } : {}),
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
    params.suites ? `suites=${params.suites.map((s) => `${s.role}:${s.suite}`).join(',')}` : `suite=${params.suite}`,
    ...(params.pre_registered_claim ? [`claim=${params.pre_registered_claim}`] : []),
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
  if (params.arms.length === 1) {
    const a = params.arms[0];
    const effectiveArmModel = a.model ?? params.model;
    if (effectiveArmModel) parts.push(`arm_model=${effectiveArmModel}`);
    if (a.variant) parts.push(`arm_variant=${a.variant}`);
    if (a.skills) parts.push(`arm_skills=${a.skills}`);
    if (a.mcp_servers) parts.push(`arm_mcp=${a.mcp_servers}`);
  } else if (params.arms.length > 1) {
    for (const a of params.arms) {
      const effectiveArmModel = a.model ?? params.model;
      if (effectiveArmModel) parts.push(`arm[${a.name}]_model=${effectiveArmModel}`);
      if (a.variant) parts.push(`arm[${a.name}]_variant=${a.variant}`);
      if (a.skills) parts.push(`arm[${a.name}]_skills=${a.skills}`);
      if (a.mcp_servers) parts.push(`arm[${a.name}]_mcp=${a.mcp_servers}`);
    }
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

export interface ActionBrokerDeps {
  env: KitEnv & { warehouse: string; workspaceId?: string };
  actionsEnv: () => AppActionsEnv;
  confirmStore: ActionConfirmStore;
  spApiCall: ApiCall;
  oboApiCall?: ApiCall;
  now?: () => number;
  repoRoot?: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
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

const SP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TARGET_ENV_RE = /^[a-z][a-z0-9-]{0,39}$/;

export async function resolveCurrentUserObo(oboRunSql: SqlRunner): Promise<string> {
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
  if (SP_UUID_RE.test(user)) {
    throw new ActionRefused(
      'Service principals cannot launch evals from the app; sign in as a human user.',
      403,
      'Sign in to the app as a human Databricks user who is a member of the approvers group.'
    );
  }
  return user;
}

// Known trade-off (Co-Owner decision 2026-12-01): `cap-approvers-<workspaceId>-<targetEnv>` is an
// account group invisible to workspace SCIM, so we check membership via OBO `is_account_group_member(:group)`.
// `is_account_group_member` counts nested group membership; for eval launches this is acceptable because
// the per-launch and 24h daily spend caps bound spend and the audit row records the signed-in user.
// Approve and apply remain direct-only, enforced by `cap-ci`.
export async function verifyApproverObo(
  oboRunSql: SqlRunner,
  workspaceId: string | undefined,
  targetEnv: string,
  notMemberMessage?: string
): Promise<void> {
  const wsId = workspaceId?.trim() ?? '';
  if (!wsId || !/^[0-9]+$/.test(wsId)) {
    throw new ActionRefused(
      "The approver check couldn't run (workspace ID is missing or invalid).",
      503,
      'Ensure CAP_WORKSPACE_ID (kit.yaml workspace_id) is configured in the app environment.'
    );
  }
  const envName = targetEnv.trim();
  if (!envName || !TARGET_ENV_RE.test(envName)) {
    throw new ActionRefused(
      "The approver check couldn't run (target environment is missing or invalid).",
      503,
      'Ensure CAP_BUNDLE_TARGET is configured in the app environment.'
    );
  }
  const groupName = `cap-approvers-${wsId}-${envName}`;
  let rows: string[][];
  try {
    rows = await oboRunSql('SELECT is_account_group_member(:group) AS is_member', { group: groupName });
  } catch (e) {
    throw new ActionRefused(
      `The approver check couldn't run (${errorMessage(e)}).`,
      503,
      'Verify the SQL warehouse is running and retry.'
    );
  }
  const raw: unknown = rows[0]?.[0];
  if (rows.length === 0 || raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    throw new ActionRefused(
      "The approver check couldn't run (empty or NULL result).",
      503,
      'Verify the SQL warehouse is running and retry.'
    );
  }
  const normalized = typeof raw === 'boolean' ? raw : typeof raw === 'string' ? raw.trim().toLowerCase() : null;
  const isMember = normalized === true || normalized === 'true';
  if (!isMember) {
    if (normalized !== false && normalized !== 'false') {
      throw new ActionRefused(
        `The approver check couldn't run (unexpected non-boolean result ${JSON.stringify(raw)}).`,
        503,
        'Verify the SQL warehouse is running and retry.'
      );
    }
    throw new ActionRefused(
      notMemberMessage ?? 'You are not a member of the approvers group for this environment.',
      403,
      `Ask a workspace admin to add your account to ${groupName}.`
    );
  }
}

function verifyJobIdentity(jobObj: unknown, jobKey: EvalJobKey, jobId: string, evalAppId: string): void {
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
  const pinnedEvalSp = evalAppId.trim();
  if (!pinnedEvalSp) {
    throw new ActionRefused(
      `CAP_EVAL_APP_ID is unset; cannot verify run_as identity for ${jobKey} (job ${jobId})`,
      409,
      'Redeploy cap-admin with eval_application_id configured.'
    );
  }
  const runAs = isObj(jobObj.settings.run_as) ? jobObj.settings.run_as : null;
  const runAsSp = runAs ? strOrNull(runAs.service_principal_name) : null;
  if (!runAsSp || runAsSp !== pinnedEvalSp) {
    throw new ActionRefused(
      `Job identity mismatch for ${jobKey} (job ${jobId}): expected run_as service_principal_name ${pinnedEvalSp}, got ${JSON.stringify(runAsSp)}`,
      409,
      'Ensure the eval job runs as the kit eval service principal.'
    );
  }
}

async function lookupAndVerifyEvalJobSp(spApiCall: ApiCall, jobKey: EvalJobKey, evalAppId: string): Promise<string> {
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
  await verifyJobByIdSp(spApiCall, jobKey, jobId, evalAppId);
  return jobId;
}

async function verifyJobByIdSp(
  spApiCall: ApiCall,
  jobKey: EvalJobKey,
  jobId: string,
  evalAppId: string
): Promise<void> {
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
  verifyJobIdentity(jobGet, jobKey, jobId, evalAppId);
}

const HARNESS_AGENT_ID: Record<EvalJobKey, string> = {
  cap_harbor_regression: 'CODING_AGENT_CLAUDE_CODE',
  cap_harbor_codex: 'CODING_AGENT_CODEX',
};

const SAFE_DIGEST_RE = /^[0-9a-f]{64}$/;
const SAFE_TARGET_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Extracts the non-admin model service references offered by a harness in an
 * applied `coding-agent-config.json` document (`enabled_agents[].config.models.model_services`).
 */
export function extractHarnessOfferedModelsFromConfig(cfg: unknown, jobKey: EvalJobKey): string[] | null {
  if (!isObj(cfg) || !Array.isArray(cfg.enabled_agents)) return null;
  const agentId = HARNESS_AGENT_ID[jobKey];
  const agents: unknown[] = cfg.enabled_agents;
  const entry = agents.find((item) => isObj(item) && item.agent === agentId);
  if (!isObj(entry) || !isObj(entry.config) || !isObj(entry.config.models)) return null;
  const rawList = entry.config.models.model_services;
  if (!Array.isArray(rawList)) return null;
  return rawList
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())
    .filter((v) => v !== 'cap_assistant' && !v.endsWith('.cap_assistant'));
}

const HARNESS_DISPLAY_NAME: Record<EvalJobKey, string> = {
  cap_harbor_regression: 'Claude Code',
  cap_harbor_codex: 'Codex',
};

/**
 * Extracts killed model service names from an applied `kill-switch.json` document
 * (`{ "killed_model_services": ["coding_fast", ...] }`). Returns `null` if invalid.
 */
export function extractKilledModelServices(cfg: unknown): string[] | null {
  if (!isObj(cfg) || !Array.isArray(cfg.killed_model_services)) return null;
  const out: string[] = [];
  for (const item of cfg.killed_model_services) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

/**
 * Builds deduplicated trial-only confirm-card notices for candidate arm models not offered on the
 * harness's applied model list (matched by either short service name or FQN).
 */
export function buildTrialOnlyModelNotes(
  candidateChecks: ReadonlyArray<{ fqn: string; short: string }>,
  offered: readonly string[],
  harnessName: string
): string[] {
  const offeredSet = new Set<string>();
  for (const rawRef of offered) {
    const stripped = rawRef.includes('/') ? rawRef.slice(rawRef.indexOf('/') + 1) : rawRef;
    offeredSet.add(stripped);
    const parts = stripped.split('.');
    if (parts.length === 3 && parts[1] === 'cap_gateway' && parts[2]) {
      offeredSet.add(parts[2]);
    }
  }
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const cand of candidateChecks) {
    if (!offeredSet.has(cand.fqn) && !offeredSet.has(cand.short) && !seen.has(cand.fqn)) {
      seen.add(cand.fqn);
      notes.push(
        `${cand.fqn} isn't on ${harnessName}'s model list. This run lists it for the eval trials only; developers won't see it until a change set adds it.`
      );
    }
  }
  return notes;
}

async function verifyHarnessModelsOfferedObo(opts: {
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  jobKey: EvalJobKey;
  currentModel?: string;
  candidateModels: readonly string[];
  hasSkillsOnlyCandidateArm?: boolean;
}): Promise<{ trialOnlyModelNotes: string[] }> {
  const { env, oboRunSql, oboApiCall, jobKey, currentModel, candidateModels } = opts;
  const parseRef = (raw: string) => {
    const parsed = MODEL_FQN_RE.exec(raw);
    if (!parsed) {
      throw new ActionRefused(`Invalid model ${raw}`, 400, 'Select an installed gateway model.');
    }
    return { raw, fqn: `${parsed[2]}.cap_gateway.${parsed[3]}`, short: parsed[3] };
  };

  const currentCheck = currentModel ? parseRef(currentModel) : null;
  const candidateChecks = candidateModels.map(parseRef);
  // 19:26Z: ALWAYS check the effective model of every arm against kill-switch.json.
  // When params.model is omitted, the job uses DEFAULT_GATEWAY_SERVICE[jobKey], which model-less
  // (e.g., skills-only) candidate arms inherit.
  const defaultShort = DEFAULT_GATEWAY_SERVICE[jobKey];
  const effectiveCurrent = currentCheck ?? {
    raw: defaultShort,
    fqn: `${env.catalog}.cap_gateway.${defaultShort}`,
    short: defaultShort,
  };
  const effectiveChecks = [effectiveCurrent, ...candidateChecks];
  const firstFqn = effectiveChecks[0].fqn;

  if (!PLAIN_CATALOG_RE.test(env.catalog) || !SAFE_TARGET_RE.test(env.target)) {
    throw new ActionRefused(
      `Cannot verify model ${firstFqn}: invalid catalog or target`,
      400,
      'Check kit catalog and target configuration.'
    );
  }

  const recRes = await readInstallRecord(oboApiCall, env.kitFolder, env.catalog);
  const digest = recRes.ok ? recRes.record?.inputsDigest : null;
  if (!recRes.ok || !digest || !SAFE_DIGEST_RE.test(digest)) {
    throw new ActionRefused(
      `Cannot verify whether model ${firstFqn} is live and offered by ${HARNESS_AGENT_ID[jobKey]} (install record inputs digest unavailable)`,
      409,
      'Ensure the workspace install record is readable and retry.'
    );
  }

  // 1. Kill-switch check (ALWAYS runs on the effective model of every arm, fail-closed):
  //    The installer always writes config/<env>/kill-switch.json (ops/bootstrap.py:191,1057;
  //    ops/cap_kit_ops/deploy.py:179; ops/cap_kit_ops/changes.py:40) and Terraform drops cap-trial's
  //    EXECUTE grant on every service in killed_model_services (infra/terraform/workspace/main.tf:14-15,365-367).
  const ksPath = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}/config/${env.target}/kill-switch.json`;
  let rawKsJson: string | null = null;
  try {
    const rows = await oboRunSql(
      `SELECT value FROM read_files('${ksPath}', format => 'text', wholeText => true) LIMIT 1`
    );
    rawKsJson = rows[0]?.[0] ?? null;
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'permission_denied') {
      throw new ActionRefused(
        `Permission denied reading applied kill-switch.json to verify whether model ${firstFqn} is live`,
        403,
        'Grant READ_VOLUME on cap_ops to approvers and retry.'
      );
    }
    rawKsJson = null;
  }

  if (!rawKsJson || !rawKsJson.trim()) {
    throw new ActionRefused(
      `Applied kill-switch.json could not be read to verify whether model ${firstFqn} is live`,
      409,
      'Ensure config/<env>/kill-switch.json is present in applied inputs and retry.'
    );
  }

  let parsedKs: unknown;
  try {
    parsedKs = JSON.parse(rawKsJson) as unknown;
  } catch {
    throw new ActionRefused(
      `Applied kill-switch.json is invalid JSON; cannot verify whether model ${firstFqn} is live`,
      409,
      'Fix kill-switch.json in applied inputs and retry.'
    );
  }

  const killedServices = extractKilledModelServices(parsedKs);
  if (!killedServices) {
    throw new ActionRefused(
      `Applied kill-switch.json is missing a valid killed_model_services array; cannot verify whether model ${firstFqn} is live`,
      409,
      'Fix kill-switch.json in applied inputs and retry.'
    );
  }

  const killedSet = new Set(killedServices.map((ref) => (ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref)));
  for (const check of effectiveChecks) {
    if (killedSet.has(check.short) || killedSet.has(check.fqn)) {
      throw new ActionRefused(
        `${check.fqn} is switched off by the kill switch, so eval trials can't call it. Restore it first (a change set that removes it from the kill switch, then apply), then measure it.`,
        400,
        `Restore ${check.short} (a change set that removes it from the kill switch, then apply), then measure it.`
      );
    }
  }

  // When neither currentModel nor any candidate arm explicitly names a model, skip the offered-list check.
  if (!currentCheck && candidateChecks.length === 0) {
    return { trialOnlyModelNotes: [] };
  }

  // 2. Applied coding-agent-config.json check (fail-closed 409 if unreadable for BOTH current and candidate arms):
  //    - Current arm must be offered on the harness's applied model list (400 if unlisted).
  //    - Candidate arms are allowed when applied & live, with a deduplicated trial-only confirm-card note if unlisted.
  const volPath = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}/config/${env.target}/coding-agent-config.json`;
  let rawJson: string | null = null;
  try {
    const rows = await oboRunSql(
      `SELECT value FROM read_files('${volPath}', format => 'text', wholeText => true) LIMIT 1`
    );
    rawJson = rows[0]?.[0] ?? null;
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'permission_denied') {
      throw new ActionRefused(
        `Permission denied reading applied coding-agent-config.json to verify model ${firstFqn}`,
        403,
        'Grant READ_VOLUME on cap_ops to approvers and retry.'
      );
    }
    rawJson = null;
  }

  if (!rawJson || !rawJson.trim()) {
    throw new ActionRefused(
      `Applied coding-agent-config.json could not be read to verify model ${firstFqn}`,
      409,
      'Apply a valid coding-agent-config.json first and retry.'
    );
  }

  let parsedCfg: unknown;
  try {
    parsedCfg = JSON.parse(rawJson) as unknown;
  } catch {
    throw new ActionRefused(
      `Applied coding-agent-config.json is invalid JSON; cannot verify model ${firstFqn}`,
      409,
      'Fix coding-agent-config.json in applied inputs and retry.'
    );
  }

  const offered = extractHarnessOfferedModelsFromConfig(parsedCfg, jobKey);
  if (!offered) {
    throw new ActionRefused(
      `${HARNESS_AGENT_ID[jobKey]} has no offered model_services list in applied coding-agent-config.json`,
      400,
      'Enable this harness and list its offered model_services in coding-agent-config.json.'
    );
  }

  const offeredSet = new Set<string>();
  for (const rawRef of offered) {
    const stripped = rawRef.includes('/') ? rawRef.slice(rawRef.indexOf('/') + 1) : rawRef;
    offeredSet.add(stripped);
    const parts = stripped.split('.');
    if (parts.length === 3 && parts[1] === 'cap_gateway' && parts[2]) {
      offeredSet.add(parts[2]);
    }
  }
  if (currentCheck && !offeredSet.has(currentCheck.fqn) && !offeredSet.has(currentCheck.short)) {
    throw new ActionRefused(
      `Refused: current-arm model ${currentCheck.fqn} is not offered by ${HARNESS_AGENT_ID[jobKey]} in applied coding-agent-config.json (an unlisted model silently runs coding_default)`,
      400,
      offered.length > 0
        ? `Select one of the models offered by ${HARNESS_AGENT_ID[jobKey]} (${offered.join(', ')}), or omit model to use the job default.`
        : `Add ${currentCheck.fqn} to ${HARNESS_AGENT_ID[jobKey]} in coding-agent-config.json first, or omit model to use the job default.`
    );
  }

  const trialOnlyModelNotes = buildTrialOnlyModelNotes(candidateChecks, offered, HARNESS_DISPLAY_NAME[jobKey]);
  return { trialOnlyModelNotes };
}

async function resolveModelDestinationSp(
  spApiCall: ApiCall,
  catalog: string,
  modelFqn: string | undefined,
  defaultServiceName: string,
  requireInstalled: boolean,
  role: 'current' | 'candidate' = 'current'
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
        if (role === 'candidate') {
          throw new ActionRefused(
            `${serviceFqn} doesn't exist until the change set that creates it is applied. Apply it (it doesn't add the model to developers' lists), then measure it.`,
            400,
            `Apply the change set that creates ${serviceFqn} (it doesn't add the model to developers' lists), then measure it.`
          );
        }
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

export async function resolveSuiteTaskCount(
  suite: string,
  opts: {
    repoRoot: string | null;
    readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
  }
): Promise<number | null> {
  const resolved = resolveShippedSuiteRepoPath(suite);
  if (!resolved) return null;
  if (opts.readSuiteBytes) {
    try {
      const raw = await opts.readSuiteBytes(resolved);
      return lookupShippedSuiteTaskCount(suite, raw);
    } catch {
      return null;
    }
  }
  if (opts.repoRoot !== null) {
    try {
      const raw = await fs.promises.readFile(path.join(opts.repoRoot, resolved));
      return lookupShippedSuiteTaskCount(suite, raw);
    } catch {
      return null;
    }
  }
  // Deployed app layout (DEFAULT_CHECKOUT_ROOT === null): evals/harbor/suites is absent from the
  // packaged app container, so count from the built-in SHIPPED_SUITE_COUNTS table by normalized
  // path. Safe because the eval Job runs the anchored release's shipped suite file and overlays
  // cannot write under evals/harbor/suites/.
  return SHIPPED_SUITE_COUNTS[resolved].taskCount;
}

interface CostUnknownReason {
  kind: 'unknown_suite_size' | 'unpriced_model' | 'missing_destination';
  detail: string;
  model?: string;
}

interface GroupChildCostBreakdown {
  role: EvalSuiteRole;
  suite: string;
  estimatedCostUsd: number | null;
  countedUsd: number;
  unknownReason: CostUnknownReason | null;
}

async function resolveAppliedInputsRoot(
  oboApiCall: ApiCall,
  env: KitEnv,
  cache: { loaded: boolean; value: string | null }
): Promise<string | null> {
  if (!PLAIN_CATALOG_RE.test(env.catalog) || !SAFE_TARGET_RE.test(env.target)) return null;
  if (!cache.loaded) {
    cache.loaded = true;
    try {
      const rec = await readInstallRecord(oboApiCall, env.kitFolder, env.catalog);
      const digest = rec.ok ? rec.record?.inputsDigest : null;
      if (digest && /^[0-9a-f]{64}$/.test(digest)) {
        cache.value = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}`;
      }
    } catch {
      cache.value = null;
    }
  }
  return cache.value;
}

async function readOwnWorkSuiteTextObo(opts: {
  suite: string;
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
  inputsRootCache: { loaded: boolean; value: string | null };
}): Promise<string | null> {
  const repoRelPath = path.posix.normalize(path.posix.join('evals/harbor', opts.suite));
  if (!OWN_SUITE_RE.test(repoRelPath)) return null;

  let rawText: string | null = null;
  if (opts.readSuiteBytes) {
    try {
      const raw = await opts.readSuiteBytes(repoRelPath);
      if (raw !== null && raw !== undefined) {
        rawText = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      }
    } catch {
      rawText = null;
    }
  }

  if (rawText === null) {
    const inputsRoot = await resolveAppliedInputsRoot(opts.oboApiCall, opts.env, opts.inputsRootCache);
    if (inputsRoot) {
      const volPath = `${inputsRoot}/${repoRelPath}`;
      try {
        const rows = await opts.oboRunSql(
          `SELECT value FROM read_files('${volPath}', format => 'text', wholeText => true) LIMIT 1`
        );
        if (typeof rows[0]?.[0] === 'string') {
          rawText = rows[0][0];
        }
      } catch {
        rawText = null;
      }
    }
  }

  return rawText;
}

/**
 * P2 (#1): Reads an own-work suite (`envs/<env>/suites/<name>.yaml`) from the applied inputs volume
 * (same digest path as coding-agent-config.json / prices.yaml) so own-work suites are priced from
 * their real task count instead of failing closed as unknown-size.
 */
export async function resolveOwnWorkSuiteTaskCountObo(opts: {
  suite: string;
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
  inputsRootCache: { loaded: boolean; value: string | null };
}): Promise<number | null> {
  const rawText = await readOwnWorkSuiteTextObo(opts);
  if (!rawText) return null;
  const tasks = parseSimpleSuiteTaskPaths(rawText);
  return tasks.length > 0 ? tasks.length : null;
}

/**
 * S2-2: Enforces `harbor_job.MAX_DATASET_ARMS` (current + 1 candidate) before spend for both
 * shipped registry-dataset suites and any own-work suite whose YAML declares `datasets:`.
 */
async function verifyDatasetArmsLimitObo(opts: {
  params: LaunchEvalRunInput;
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
}): Promise<void> {
  const totalArms = 1 + opts.params.arms.length;
  if (totalArms <= MAX_DATASET_ARMS) return;
  const candidateSuites =
    opts.params.suites && opts.params.suites.length > 0 ? opts.params.suites.map((s) => s.suite) : [opts.params.suite];
  const inputsRootCache = { loaded: false, value: null as string | null };
  for (const s of candidateSuites) {
    if (isShippedRegistryDatasetSuite(s)) {
      throw new ActionRefused(
        `Registry-dataset suite ${JSON.stringify(s)} runs at most ${MAX_DATASET_ARMS} arms (current plus ${MAX_DATASET_ARMS - 1} candidate); got ${totalArms}`,
        400,
        'Compare one candidate at a time on registry-dataset suites, or choose a local-task suite.'
      );
    }
    const rawText = await readOwnWorkSuiteTextObo({
      suite: s,
      env: opts.env,
      oboRunSql: opts.oboRunSql,
      oboApiCall: opts.oboApiCall,
      readSuiteBytes: opts.readSuiteBytes,
      inputsRootCache,
    });
    if (rawText) {
      const yamlClass = classifySuiteYamlForDatasets(rawText);
      if (yamlClass === 'has_datasets') {
        throw new ActionRefused(
          `Registry-dataset suite ${JSON.stringify(s)} runs at most ${MAX_DATASET_ARMS} arms (current plus ${MAX_DATASET_ARMS - 1} candidate); got ${totalArms}`,
          400,
          'Compare one candidate at a time on registry-dataset suites, or choose a local-task suite.'
        );
      }
      if (yamlClass === 'unsupported_yaml') {
        throw new ActionRefused(
          `Suite ${JSON.stringify(s)}: this suite's YAML isn't in the simple block form the app can check, so launches are limited to ${MAX_DATASET_ARMS} arms. Rewrite it in block style at column 0, or use ${MAX_DATASET_ARMS} arms or fewer.`,
          400,
          `Rewrite ${s} in block style at column 0, or use ${MAX_DATASET_ARMS} arms or fewer.`
        );
      }
    }
  }
}

async function estimateEvalCostServerSide(opts: {
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  spApiCall: ApiCall;
  params: LaunchEvalRunInput;
  repoRoot: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
  inputsRootCache?: { loaded: boolean; value: string | null };
}): Promise<{
  estimatedCostUsd: number | null;
  costBasisNote: string;
  unshippedSuite: boolean;
  unknownReason: CostUnknownReason | null;
}> {
  const { env, oboRunSql, oboApiCall, spApiCall, params, repoRoot, readSuiteBytes } = opts;
  const inputsRootCache = opts.inputsRootCache ?? { loaded: false, value: null };
  const defaultSvc = DEFAULT_GATEWAY_SERVICE[params.job_key];

  // Verify explicitly requested models are installed and resolve destinations for pricing across every arm.
  const currentDest = await resolveModelDestinationSp(
    spApiCall,
    env.catalog,
    params.model,
    defaultSvc,
    Boolean(params.model)
  );
  const candidateDests: Array<{ name: string; dest: string | null }> = [];
  for (const candidateArm of params.arms) {
    if (candidateArm.model) {
      const dest = await resolveModelDestinationSp(
        spApiCall,
        env.catalog,
        candidateArm.model,
        defaultSvc,
        true,
        'candidate'
      );
      candidateDests.push({ name: candidateArm.name, dest });
    } else {
      candidateDests.push({ name: candidateArm.name, dest: currentDest });
    }
  }

  const priceResult = await loadPricesAsUser({
    catalog: env.catalog,
    target: env.target,
    kitFolder: env.kitFolder,
    runSql: oboRunSql,
    exportWorkspace: (p) => oboApiCall('GET', '/api/2.0/workspace/export', { path: p, format: 'SOURCE' }),
  });

  let taskCount = await resolveSuiteTaskCount(params.suite, { repoRoot, readSuiteBytes });
  let isOwnWorkSuitePriced = false;
  if (taskCount === null) {
    const ownCount = await resolveOwnWorkSuiteTaskCountObo({
      suite: params.suite,
      env,
      oboRunSql,
      oboApiCall,
      readSuiteBytes,
      inputsRootCache,
    });
    if (ownCount !== null) {
      taskCount = ownCount;
      isOwnWorkSuitePriced = true;
    }
  }
  const armCount = 1 + params.arms.length;
  const tok = CALIBRATED_TOKENS_PER_TRIAL[params.job_key];

  if (taskCount === null) {
    return {
      estimatedCostUsd: null,
      costBasisNote: "Cost unknown (this suite isn't one the release ships; docs/evidence/m15-calibration.md)",
      unshippedSuite: true,
      unknownReason: {
        kind: 'unknown_suite_size',
        detail: `suite ${params.suite} has unknown task count`,
      },
    };
  }
  if (!currentDest) {
    return {
      estimatedCostUsd: null,
      costBasisNote: 'Cost unknown (model destination unavailable; docs/evidence/m15-calibration.md)',
      unshippedSuite: false,
      unknownReason: {
        kind: 'missing_destination',
        detail: 'model destination unavailable',
      },
    };
  }
  const currentPrice = lookupPrice([currentDest], priceResult.prices);
  if (!currentPrice) {
    return {
      estimatedCostUsd: null,
      costBasisNote: `Cost unknown (${currentDest} missing from prices.yaml; docs/evidence/m15-calibration.md)`,
      unshippedSuite: false,
      unknownReason: {
        kind: 'unpriced_model',
        detail: `unpriced model ${currentDest} (missing from prices.yaml)`,
        model: currentDest,
      },
    };
  }

  const costForEntry = (entry: { input: number; cache_read: number; output: number }) =>
    (tok.inputAndCacheWrite * entry.input + tok.cacheRead * entry.cache_read + tok.output * entry.output) / 1_000_000;

  let totalUsd = costForEntry(currentPrice) * taskCount * params.attempts;
  for (const { name: candName, dest: candidateDest } of candidateDests) {
    const candidatePrice = candidateDest ? lookupPrice([candidateDest], priceResult.prices) : null;
    if (!candidatePrice) {
      return {
        estimatedCostUsd: null,
        costBasisNote: `Cost unknown (candidate ${candName} ${candidateDest ?? 'model'} missing from prices.yaml; docs/evidence/m15-calibration.md)`,
        unshippedSuite: false,
        unknownReason: {
          kind: 'unpriced_model',
          detail: `unpriced candidate model ${candidateDest ?? 'model'} (arm ${candName}, missing from prices.yaml)`,
          model: candidateDest ?? undefined,
        },
      };
    }
    totalUsd += costForEntry(candidatePrice) * taskCount * params.attempts;
  }

  const rounded = Math.round(totalUsd * 100) / 100;
  return {
    estimatedCostUsd: rounded,
    costBasisNote: `Estimated from prices.yaml × calibrated per-trial tokens (docs/evidence/m15-calibration.md): ${taskCount} ${isOwnWorkSuitePriced ? 'own-work ' : ''}tasks × ${params.attempts} attempts × ${armCount} arm(s)`,
    unshippedSuite: false,
    unknownReason: null,
  };
}

async function readSuiteProfileForBrokerObo(opts: {
  suite: string;
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  repoRoot: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
  inputsRootCache: { loaded: boolean; value: string | null };
}): Promise<BenchmarkSuiteProfileSummary | null> {
  const profileRel = opts.suite.replace(/\.yaml$/, '.profile.yaml');
  const repoRelPath = path.posix.normalize(path.posix.join('evals/harbor', profileRel));

  let rawText: string | null = null;
  if (opts.readSuiteBytes) {
    try {
      const raw = await opts.readSuiteBytes(repoRelPath);
      if (raw !== null && raw !== undefined) {
        rawText = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      }
    } catch {
      rawText = null;
    }
  }

  if (rawText === null) {
    const inputsRoot = await resolveAppliedInputsRoot(opts.oboApiCall, opts.env, opts.inputsRootCache);
    if (inputsRoot) {
      const volPath = `${inputsRoot}/${repoRelPath}`;
      try {
        const rows = await opts.oboRunSql(
          `SELECT value FROM read_files('${volPath}', format => 'text', wholeText => true) LIMIT 1`
        );
        if (typeof rows[0]?.[0] === 'string') {
          rawText = rows[0][0];
        }
      } catch {
        // File absent or unreadable via volume; fall through to repo checkout fallback for shipped suites.
      }
    }
  }

  if (rawText === null && opts.repoRoot !== null && !opts.suite.startsWith('envs/')) {
    try {
      rawText = await fs.promises.readFile(path.join(opts.repoRoot, repoRelPath), 'utf8');
    } catch {
      rawText = null;
    }
  }

  if (rawText === null) return null;
  try {
    return parseSuiteProfileYamlStrict(rawText);
  } catch (e) {
    throw new ActionRefused(
      `Refused: invalid suite profile for ${opts.suite} (${errorMessage(e)})`,
      400,
      'Fix the suite .profile.yaml file via a change set before launching.'
    );
  }
}

export const CLAIM_MISSING_MARGIN_NEXT_ACTION =
  'Add a valid margin between 0 and 1 (for example margin: 0.10) to the suite .profile.yaml via a change set before claiming Better or Safe.';

export const SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION =
  'Add a non-empty margin_rationale to the suite .profile.yaml via a change set, or choose the "better" claim.';

export { hasValidSuiteMargin };

/**
 * Server-side enforcement of the shared `shared/claim-eligibility.ts` Spec §4 rule:
 * - Missing or invalid `margin` refuses BOTH `better` and `safe`.
 * - Empty/whitespace/missing `margin_rationale` refuses `safe` (while `better` remains allowed).
 */
export function assertPreRegisteredClaimProfile(
  suite: string,
  claim: EvalPreRegisteredClaim,
  profile: BenchmarkSuiteProfileSummary | null
): void {
  const refusal = getClaimRefusalReason(profile, claim);
  if (refusal === 'missing_margin') {
    const claimLabel = claim === 'safe' ? 'Safe' : 'Better';
    throw new ActionRefused(
      `${claimLabel} claim refused for ${suite}: the suite profile has no valid margin (must be between 0 and 1). Better and Safe claims are disabled without a valid margin (gate reads No breakage at best).`,
      400,
      CLAIM_MISSING_MARGIN_NEXT_ACTION
    );
  }
  if (refusal === 'missing_margin_rationale') {
    throw new ActionRefused(
      `Safe claim refused for ${suite}: the suite profile has no non-empty margin_rationale. Add a plain-English reason for the acceptable drop margin in the suite profile before claiming Safe.`,
      400,
      SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION
    );
  }
}

async function verifySingleSuiteClaimProfileObo(opts: {
  suite: string;
  claim: EvalPreRegisteredClaim;
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  repoRoot: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
}): Promise<void> {
  const profile = await readSuiteProfileForBrokerObo({
    suite: opts.suite,
    env: opts.env,
    oboRunSql: opts.oboRunSql,
    oboApiCall: opts.oboApiCall,
    repoRoot: opts.repoRoot,
    readSuiteBytes: opts.readSuiteBytes,
    inputsRootCache: { loaded: false, value: null },
  });
  assertPreRegisteredClaimProfile(opts.suite, opts.claim, profile);
}

async function verifyGroupSuiteProfilesObo(opts: {
  suites: ReadonlyArray<SuiteLaunchSpec>;
  claim?: EvalPreRegisteredClaim;
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  repoRoot: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
}): Promise<SignedChildProfileMeta[]> {
  const inputsRootCache = { loaded: false, value: null as string | null };
  const metadata: SignedChildProfileMeta[] = [];
  const effectiveClaim: EvalPreRegisteredClaim = opts.claim ?? 'better';
  const claimTargetSuite = (opts.suites.find((s) => s.role === 'value') ?? opts.suites[0])?.suite;

  for (const spec of opts.suites) {
    const profile = await readSuiteProfileForBrokerObo({
      suite: spec.suite,
      env: opts.env,
      oboRunSql: opts.oboRunSql,
      oboApiCall: opts.oboApiCall,
      repoRoot: opts.repoRoot,
      readSuiteBytes: opts.readSuiteBytes,
      inputsRootCache,
    });

    if (profile?.raw_suite_role && !profile.suite_role) {
      throw new ActionRefused(
        `Refused: suite ${spec.suite} declares unrecognized suite_role=${JSON.stringify(profile.raw_suite_role)} in its profile`,
        400,
        'Set suite_role in the suite .profile.yaml to value, guard, diagnostic, or targeted.'
      );
    }

    if (profile?.suite_role && profile.suite_role !== spec.role) {
      throw new ActionRefused(
        `Refused: suite ${spec.suite} declares suite_role=${profile.raw_suite_role ?? profile.suite_role} in its profile, which disagrees with requested role=${spec.role}`,
        400,
        `Tag ${spec.suite} as ${profile.suite_role}, or choose a suite whose profile matches role=${spec.role}.`
      );
    }

    if (spec.role === 'value' && profile?.suite_role !== 'value') {
      throw new ActionRefused(
        `Refused: suite ${spec.suite} cannot be tagged as value because its .profile.yaml does not declare suite_role: value`,
        400,
        'Choose a suite whose .profile.yaml declares suite_role: value (or adopt a value suite first).'
      );
    }

    if (claimTargetSuite && spec.suite === claimTargetSuite) {
      assertPreRegisteredClaimProfile(spec.suite, effectiveClaim, profile);
    }

    const plannedPower = profile?.power ?? undefined;
    const sampleSeed = profile?.sample_manifest?.seed ?? undefined;
    const sampleDraws = profile?.sample_manifest?.draw_count ?? undefined;
    const guardCatch = spec.guard_catch_15pt ?? profile?.guard_catch_15pt ?? undefined;
    const falseApprove = spec.false_approve_rate ?? profile?.false_approve_rate ?? undefined;
    const falseBlock = spec.false_block_rate ?? profile?.false_block_rate ?? undefined;
    const guardFalseAlarm = spec.guard_false_alarm_rate ?? profile?.guard_false_alarm_rate ?? undefined;

    metadata.push({
      suite: spec.suite,
      role: spec.role,
      ...(plannedPower !== undefined ? { planned_power: plannedPower } : {}),
      ...(sampleSeed !== undefined ? { sample_seed: sampleSeed } : {}),
      ...(sampleDraws !== undefined ? { sample_draws: sampleDraws } : {}),
      ...(guardCatch !== undefined ? { guard_catch_15pt: guardCatch } : {}),
      ...(falseApprove !== undefined ? { false_approve_rate: falseApprove } : {}),
      ...(falseBlock !== undefined ? { false_block_rate: falseBlock } : {}),
      ...(guardFalseAlarm !== undefined ? { guard_false_alarm_rate: guardFalseAlarm } : {}),
    });
  }

  return metadata;
}

async function estimateGroupEvalCostServerSide(opts: {
  env: KitEnv;
  oboRunSql: SqlRunner;
  oboApiCall: ApiCall;
  spApiCall: ApiCall;
  params: LaunchEvalRunInput;
  suites: ReadonlyArray<SuiteLaunchSpec>;
  maxLaunchUsd: number;
  repoRoot: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
}): Promise<{
  estimatedCostUsd: number | null;
  effectiveCapCostUsd: number;
  costBasisNote: string;
  unshippedSuite: boolean;
  childBreakdowns: GroupChildCostBreakdown[];
}> {
  const inputsRootCache = { loaded: false, value: null as string | null };
  let knownSum = 0;
  let effectiveCapSum = 0;
  let anyUnknown = false;
  let anyUnshipped = false;
  const childNotes: string[] = [];
  const childBreakdowns: GroupChildCostBreakdown[] = [];

  for (const child of opts.suites) {
    const res = await estimateEvalCostServerSide({
      env: opts.env,
      oboRunSql: opts.oboRunSql,
      oboApiCall: opts.oboApiCall,
      spApiCall: opts.spApiCall,
      params: { ...opts.params, suite: child.suite },
      repoRoot: opts.repoRoot,
      readSuiteBytes: opts.readSuiteBytes,
      inputsRootCache,
    });
    if (res.estimatedCostUsd === null) {
      anyUnknown = true;
      if (res.unshippedSuite) anyUnshipped = true;
      // Fail-closed: an unpriced child counts as maxLaunchUsd (NEVER $0).
      effectiveCapSum += opts.maxLaunchUsd;
      childNotes.push(`${child.role}(${child.suite})=unknown(counted as $${opts.maxLaunchUsd.toFixed(2)})`);
      childBreakdowns.push({
        role: child.role,
        suite: child.suite,
        estimatedCostUsd: null,
        countedUsd: opts.maxLaunchUsd,
        unknownReason: res.unknownReason,
      });
    } else {
      knownSum += res.estimatedCostUsd;
      effectiveCapSum += res.estimatedCostUsd;
      childNotes.push(`${child.role}(${child.suite})=$${res.estimatedCostUsd.toFixed(2)}`);
      childBreakdowns.push({
        role: child.role,
        suite: child.suite,
        estimatedCostUsd: res.estimatedCostUsd,
        countedUsd: res.estimatedCostUsd,
        unknownReason: null,
      });
    }
  }

  const roundedKnown = Math.round(knownSum * 100) / 100;
  const roundedCap = Math.round(effectiveCapSum * 100) / 100;
  return {
    estimatedCostUsd: anyUnknown ? null : roundedKnown,
    effectiveCapCostUsd: roundedCap,
    costBasisNote: `Measurement group (${opts.suites.length} suites): ${childNotes.join('; ')}`,
    unshippedSuite: anyUnshipped,
    childBreakdowns,
  };
}

async function ensureActiveRunCapacitySp(
  spApiCall: ApiCall,
  jobId: string,
  jobKey: EvalJobKey,
  groupChildCount: number | null = null
): Promise<void> {
  const isGroup = groupChildCount !== null;
  let raw: unknown;
  try {
    raw = await spApiCall('GET', '/api/2.2/jobs/runs/list', {
      job_id: jobId,
      active_only: 'true',
      limit: isGroup ? '10' : '1',
    });
  } catch (e) {
    throw new ActionRefused(
      `Active-run check failed for ${jobKey} (job ${jobId}): ${errorMessage(e)}`,
      502,
      'Retry once the Databricks Jobs API is reachable.'
    );
  }
  const runs = isObj(raw) && Array.isArray(raw.runs) ? raw.runs : [];
  if (!isGroup) {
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
    return;
  }

  if (runs.length + groupChildCount > MAX_GROUP_CONCURRENT_RUNS) {
    throw new ActionRefused(
      `Refused: ${jobKey} has ${runs.length} active run(s); launching ${groupChildCount} measurement-group child run(s) would exceed the concurrent-run limit (${MAX_GROUP_CONCURRENT_RUNS})`,
      409,
      `Wait for active runs on ${jobKey} to finish before launching this ${groupChildCount}-suite group.`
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
    'SELECT COALESCE(SUM(GREATEST(COALESCE(estimated_cost_usd, CAST(:max_launch_usd AS DOUBLE)), 0)), 0) AS daily_spent_usd',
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
  dailyUsdCap: number,
  effectiveCapCostOverride?: number,
  childBreakdowns?: ReadonlyArray<GroupChildCostBreakdown>
): void {
  const effectiveCost = effectiveCapCostOverride ?? estimatedCostUsd ?? maxLaunchUsd;
  const maxChildren = (childBreakdowns ?? []).filter((c) => c.estimatedCostUsd === null);
  const unpricedModels = Array.from(
    new Set(
      maxChildren.map((c) => c.unknownReason?.model).filter((m): m is string => typeof m === 'string' && m.length > 0)
    )
  );

  const buildGroupFixHints = (): { causeClause: string; nextAction: string } => {
    if (!childBreakdowns || childBreakdowns.length === 0) {
      return {
        causeClause: '',
        nextAction: '',
      };
    }
    const maxDetails = maxChildren.map(
      (c) =>
        `${c.role} (${c.suite}) counted as $${maxLaunchUsd.toFixed(2)} max (${c.unknownReason?.detail ?? 'cost unknown'})`
    );
    const causeClause = maxDetails.length > 0 ? `; unknown children: ${maxDetails.join('; ')}` : '';
    const fixes: string[] = [];
    for (const model of unpricedModels) {
      fixes.push(`Add prices for ${model} to prices.yaml in a change set`);
    }
    fixes.push(
      `Raise max_launch_usd / the daily cap in kit.yaml (current $${maxLaunchUsd.toFixed(2)}/$${dailyUsdCap.toFixed(2)}; this group needs about $${effectiveCost.toFixed(2)})`
    );
    return {
      causeClause,
      nextAction: `${fixes.join('; or ')}.`,
    };
  };

  if (effectiveCost > maxLaunchUsd) {
    const { causeClause, nextAction } = buildGroupFixHints();
    throw new ActionRefused(
      `Estimated cost ($${effectiveCost.toFixed(2)}) exceeds per-launch cap ($${maxLaunchUsd.toFixed(2)})${causeClause}`,
      403,
      nextAction || 'Reduce attempts or suite scope, or raise bundles.admin.max_launch_usd via a change set.'
    );
  }
  if (dailySpentUsd + effectiveCost > dailyUsdCap) {
    const label =
      estimatedCostUsd === null ? `unknown (counted as $${effectiveCost.toFixed(2)})` : `$${effectiveCost.toFixed(2)}`;
    const { causeClause, nextAction } = buildGroupFixHints();
    throw new ActionRefused(
      `24h eval spend limit exceeded: spent $${dailySpentUsd.toFixed(2)} + requested ${label} > daily cap $${dailyUsdCap.toFixed(2)}${causeClause}`,
      403,
      nextAction || 'Wait for the 24h window to roll over or raise bundles.admin.eval_daily_usd_cap via a change set.'
    );
  }
}

export function createActionBroker(deps: ActionBrokerDeps) {
  const { env, actionsEnv, confirmStore, spApiCall } = deps;
  const effectiveRepoRoot = deps.repoRoot !== undefined ? deps.repoRoot : DEFAULT_CHECKOUT_ROOT;
  const evalAppId = env.evalAppId ?? '';
  let confirmInFlight = false;

  async function getStatus(oboRunSql: SqlRunner): Promise<AppActionsStatusResponse> {
    await resolveCurrentUserObo(oboRunSql);
    const rawEnv = actionsEnv();
    const allowEvalLaunch = isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: rawEnv.allowEvalLaunchRaw });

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

  function requireOboApiCall(oboApiCall?: ApiCall): ApiCall {
    const resolved = oboApiCall ?? deps.oboApiCall;
    if (!resolved) {
      throw new ActionRefused(
        'OBO API client is required to read workspace install metadata.',
        500,
        'Ensure registerActionRoutes passes oboApiCall wrapped in asUser.'
      );
    }
    return resolved;
  }

  async function prepareLaunchEval(
    oboRunSql: SqlRunner,
    body: unknown,
    oboApiCall?: ApiCall
  ): Promise<PrepareActionResponse> {
    const effectiveOboApiCall = requireOboApiCall(oboApiCall);
    const { action_name, params } = validatePrepareRequest(body, env.catalog);
    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverObo(oboRunSql, env.workspaceId, env.target);

    const candidateModels = params.arms
      .map((a) => a.model)
      .filter((m): m is string => typeof m === 'string' && m.length > 0);
    // Always run kill-switch check on effective models of every arm (including default when model is omitted).
    const offerCheck = await verifyHarnessModelsOfferedObo({
      env,
      oboRunSql,
      oboApiCall: effectiveOboApiCall,
      jobKey: params.job_key,
      currentModel: params.model,
      candidateModels,
    });
    const trialOnlyModelNotes = offerCheck.trialOnlyModelNotes;

    await verifyDatasetArmsLimitObo({
      params,
      env,
      oboRunSql,
      oboApiCall: effectiveOboApiCall,
      readSuiteBytes: deps.readSuiteBytes,
    });

    const groupSuites = params.suites && params.suites.length > 0 ? params.suites : null;
    let childMetadata: SignedChildProfileMeta[] | undefined;
    let childBreakdowns: GroupChildCostBreakdown[] | undefined;
    let estimatedCostUsd: number | null;
    let effectiveCapCostUsd: number | undefined;
    let costBasisNote: string;
    let unshippedSuite: boolean;

    if (groupSuites) {
      childMetadata = await verifyGroupSuiteProfilesObo({
        suites: groupSuites,
        claim: params.pre_registered_claim,
        env,
        oboRunSql,
        oboApiCall: effectiveOboApiCall,
        repoRoot: effectiveRepoRoot,
        readSuiteBytes: deps.readSuiteBytes,
      });
      const groupCost = await estimateGroupEvalCostServerSide({
        env,
        oboRunSql,
        oboApiCall: effectiveOboApiCall,
        spApiCall,
        params,
        suites: groupSuites,
        maxLaunchUsd: guardrails.maxLaunchUsd,
        repoRoot: effectiveRepoRoot,
        readSuiteBytes: deps.readSuiteBytes,
      });
      estimatedCostUsd = groupCost.estimatedCostUsd;
      effectiveCapCostUsd = groupCost.effectiveCapCostUsd;
      costBasisNote = groupCost.costBasisNote;
      unshippedSuite = groupCost.unshippedSuite;
      childBreakdowns = groupCost.childBreakdowns;
    } else {
      if (params.pre_registered_claim !== undefined) {
        await verifySingleSuiteClaimProfileObo({
          suite: params.suite,
          claim: params.pre_registered_claim,
          env,
          oboRunSql,
          oboApiCall: effectiveOboApiCall,
          repoRoot: effectiveRepoRoot,
          readSuiteBytes: deps.readSuiteBytes,
        });
      }
      const singleCost = await estimateEvalCostServerSide({
        env,
        oboRunSql,
        oboApiCall: effectiveOboApiCall,
        spApiCall,
        params,
        repoRoot: effectiveRepoRoot,
        readSuiteBytes: deps.readSuiteBytes,
      });
      estimatedCostUsd = singleCost.estimatedCostUsd;
      costBasisNote = singleCost.costBasisNote;
      unshippedSuite = singleCost.unshippedSuite;
    }

    const table = tableName(env.catalog);
    const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd);
    checkSpendCeilings(
      estimatedCostUsd,
      guardrails.maxLaunchUsd,
      dailySpentUsd,
      guardrails.dailyUsdCap,
      effectiveCapCostUsd,
      childBreakdowns
    );

    const jobId = await lookupAndVerifyEvalJobSp(spApiCall, params.job_key, evalAppId);
    await ensureActiveRunCapacitySp(spApiCall, jobId, params.job_key, groupSuites ? groupSuites.length : null);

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
      ...(effectiveCapCostUsd !== undefined ? { effective_cap_cost_usd: effectiveCapCostUsd } : {}),
      ...(childMetadata ? { child_metadata: childMetadata } : {}),
      validated_params: params,
    });

    const measurementGroupRoles = groupSuites ? canonicalGroupRoles(groupSuites) : undefined;
    const card: ActionConfirmCardData = {
      action_name,
      job_key: params.job_key,
      target_resource: targetResource,
      suite: params.suite,
      ...(groupSuites ? { suites: groupSuites } : {}),
      ...(params.pre_registered_claim ? { pre_registered_claim: params.pre_registered_claim } : {}),
      ...(measurementGroupRoles ? { measurement_group_roles: measurementGroupRoles } : {}),
      arms: params.arms,
      attempts: params.attempts,
      n_concurrent: params.n_concurrent,
      estimated_cost_usd: estimatedCostUsd,
      cost_basis_note: costBasisNote,
      spend_counting_note: SPEND_COUNTING_NOTE,
      requires_unknown_cost_ack: estimatedCostUsd === null,
      unknown_cost_warning:
        estimatedCostUsd === null
          ? formatUnknownCostWarning(guardrails.maxLaunchUsd, guardrails.dailyUsdCap, { unshippedSuite })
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
      ...(trialOnlyModelNotes.length > 0 ? { trial_only_model_notes: trialOnlyModelNotes } : {}),
    };

    return {
      confirm_token: confirmToken,
      confirm_token_id: confirmTokenId,
      expires_at: expiresAt,
      card,
    };
  }

  async function confirmLaunchEval(
    oboRunSql: SqlRunner,
    body: unknown,
    oboApiCall?: ApiCall
  ): Promise<ConfirmActionResponse> {
    if (!isObj(body)) {
      throw new ActionRefused('Request body must be a JSON object', 400, 'Submit a valid confirmation payload.');
    }
    rejectForbiddenKeys(body, 'confirm');

    const effectiveOboApiCall = requireOboApiCall(oboApiCall);
    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverObo(oboRunSql, env.workspaceId, env.target);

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

    if (confirmInFlight) {
      throw new ActionRefused(
        'Another eval launch confirmation is already in progress',
        409,
        'Wait for the in-progress launch to finish before confirming another.'
      );
    }
    confirmInFlight = true;

    try {
      const groupSuites =
        payload.validated_params.suites && payload.validated_params.suites.length > 0
          ? payload.validated_params.suites
          : null;
      // B1 server-side claim guard at confirm (mirrors e6-banner.ts Spec §4: valid margin for Better/Safe
      // and non-empty margin_rationale for Safe; re-reads live profile to block TOCTOU and direct-token
      // bypasses before any spend check, 'started' audit insert, or jobs/run-now call).
      if (groupSuites) {
        await verifyGroupSuiteProfilesObo({
          suites: groupSuites,
          claim: payload.validated_params.pre_registered_claim ?? 'better',
          env,
          oboRunSql,
          oboApiCall: effectiveOboApiCall,
          repoRoot: effectiveRepoRoot,
          readSuiteBytes: deps.readSuiteBytes,
        });
      } else if (payload.validated_params.pre_registered_claim !== undefined) {
        await verifySingleSuiteClaimProfileObo({
          suite: payload.validated_params.suite,
          claim: payload.validated_params.pre_registered_claim,
          env,
          oboRunSql,
          oboApiCall: effectiveOboApiCall,
          repoRoot: effectiveRepoRoot,
          readSuiteBytes: deps.readSuiteBytes,
        });
      }
      await verifyDatasetArmsLimitObo({
        params: payload.validated_params,
        env,
        oboRunSql,
        oboApiCall: effectiveOboApiCall,
        readSuiteBytes: deps.readSuiteBytes,
      });
      const table = tableName(env.catalog);
      const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd);
      checkSpendCeilings(
        payload.estimated_cost_usd,
        guardrails.maxLaunchUsd,
        dailySpentUsd,
        guardrails.dailyUsdCap,
        payload.effective_cap_cost_usd
      );

      await verifyJobByIdSp(spApiCall, payload.job_key, payload.job_id, evalAppId);
      await ensureActiveRunCapacitySp(
        spApiCall,
        payload.job_id,
        payload.job_key,
        groupSuites ? groupSuites.length : null
      );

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
        await ensureActiveRunCapacitySp(
          spApiCall,
          payload.job_id,
          payload.job_key,
          groupSuites ? groupSuites.length : null
        );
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

      const baseHost = env.workspaceUrl.replace(/\/+$/, '');

      if (groupSuites) {
        const roster = canonicalGroupRoles(groupSuites);
        const claim: EvalPreRegisteredClaim = payload.validated_params.pre_registered_claim ?? 'better';
        const metaByKey = new Map((payload.child_metadata ?? []).map((m) => [`${m.role}\0${m.suite}`, m] as const));
        const startedRuns: ChildRunResult[] = [];
        const failedChildren: FailedChildLaunch[] = [];

        // Launch children sequentially; NEVER retry silently on failure.
        for (const childSpec of groupSuites) {
          const childMeta = metaByKey.get(`${childSpec.role}\0${childSpec.suite}`);
          const childJobParams = buildGroupChildJobParameters(payload.validated_params, childSpec, childMeta, {
            actionId,
            roster,
            claim,
          });
          let childRunId = '';
          let childErrCode: AppActionErrorCode = 'RUN_NOW_FAILED';
          try {
            const launched = (await spApiCall('POST', '/api/2.2/jobs/run-now', undefined, {
              job_id: Number(payload.job_id) || payload.job_id,
              job_parameters: childJobParams,
            })) as Json;
            childRunId = isObj(launched) ? (strOrNull(launched.run_id) ?? '') : '';
            if (!childRunId) {
              childErrCode = 'MISSING_RUN_ID';
              throw new Error('jobs/run-now returned no run_id');
            }
            const childRef = baseHost ? `${baseHost}/jobs/${payload.job_id}/runs/${childRunId}` : null;
            startedRuns.push({
              suite: childSpec.suite,
              role: childSpec.role,
              run_id: childRunId,
              result_ref: childRef,
            });
          } catch (e) {
            const errMsg = errorMessage(e);
            failedChildren.push({
              suite: childSpec.suite,
              role: childSpec.role,
              error: errMsg,
            });
            if (startedRuns.length === 0) {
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
                error_code: childErrCode,
              }).catch(() => undefined);
              throw new ActionRefused(
                `Failed to launch ${payload.job_key} (${childSpec.role}: ${childSpec.suite}): ${errMsg}`,
                502,
                'Check the job permissions and retry.'
              );
            }
            // P1 (21:28Z): Partial group launch failure -> stop immediately (ZERO silent retry) AND cancel
            // every already-started child run via POST /api/2.2/jobs/runs/cancel, surfacing any cancel error.
            const cancelResults: ChildCancelResult[] = [];
            for (const started of startedRuns) {
              try {
                await spApiCall('POST', '/api/2.2/jobs/runs/cancel', undefined, {
                  run_id: Number(started.run_id) || started.run_id,
                });
                cancelResults.push({
                  suite: started.suite,
                  role: started.role,
                  run_id: started.run_id,
                  cancelled: true,
                });
              } catch (cancelErr) {
                cancelResults.push({
                  suite: started.suite,
                  role: started.role,
                  run_id: started.run_id,
                  cancelled: false,
                  error: errorMessage(cancelErr),
                });
              }
            }

            const startedRunIds = startedRuns.map((r) => r.run_id);
            const cancelledRunIds = cancelResults.filter((c) => c.cancelled).map((c) => c.run_id);
            const failedCancelEntries = cancelResults.filter((c) => !c.cancelled);
            const failedCancelRunIds = failedCancelEntries.map((c) => c.run_id);

            const partialAuditSummary = [
              payload.params_summary,
              `partial_failed_role=${childSpec.role}`,
              `partial_started_runs=${startedRunIds.join(',')}`,
              `partial_cancelled_runs=${cancelledRunIds.length > 0 ? cancelledRunIds.join(',') : 'none'}`,
              `partial_cancel_failed=${failedCancelRunIds.length > 0 ? failedCancelRunIds.join(',') : 'none'}`,
            ].join(' ');

            const warnings: string[] = [];
            if (failedCancelEntries.length > 0) {
              warnings.push(
                `Cancel failed for started child run(s): ${failedCancelEntries.map((c) => `${c.role} run ${c.run_id} (${c.error ?? 'cancel failed'})`).join('; ')}`
              );
            }
            try {
              await insertAuditRowObo(oboRunSql, table, {
                action_id: actionId,
                clicked_by: clickedBy,
                action_name: payload.action_name,
                target_resource: payload.target_resource,
                params_sha256: payload.params_sha256,
                params_summary: partialAuditSummary,
                confirm_token_id: payload.confirm_token_id,
                estimated_cost_usd: payload.estimated_cost_usd,
                status: 'failed',
                result_run_id: startedRuns[0].run_id,
                result_ref: startedRuns[0].result_ref,
                error_code: 'PARTIAL_GROUP_LAUNCH',
              });
            } catch (auditErr) {
              warnings.push(
                `Partial group launch recorded; post-failure audit write failed: ${errorMessage(auditErr)}`
              );
            }
            return {
              action_id: actionId,
              action_name: payload.action_name,
              job_key: payload.job_key,
              job_id: payload.job_id,
              run_id: startedRuns[0].run_id,
              result_ref: startedRuns[0].result_ref,
              estimated_cost_usd: payload.estimated_cost_usd,
              measurement_group: actionId,
              measurement_group_roles: roster,
              child_runs: startedRuns,
              failed_children: failedChildren,
              cancel_results: cancelResults,
              partial_launch: true,
              ...(warnings.length > 0 ? { audit_warning: warnings.join(' | ') } : {}),
            };
          }
        }

        const primaryChild = startedRuns[0];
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
            result_run_id: primaryChild.run_id,
            result_ref: primaryChild.result_ref,
          });
        } catch (e) {
          auditWarning = `Group ${actionId} launched and 'started' row is recorded, but post-launch 'succeeded' audit write failed: ${errorMessage(e)}`;
        }

        return {
          action_id: actionId,
          action_name: payload.action_name,
          job_key: payload.job_key,
          job_id: payload.job_id,
          run_id: primaryChild.run_id,
          result_ref: primaryChild.result_ref,
          estimated_cost_usd: payload.estimated_cost_usd,
          measurement_group: actionId,
          measurement_group_roles: roster,
          child_runs: startedRuns,
          partial_launch: false,
          ...(auditWarning ? { audit_warning: auditWarning } : {}),
        };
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
      confirmInFlight = false;
    }
  }

  return {
    getStatus,
    prepareLaunchEval,
    confirmLaunchEval,
  };
}
