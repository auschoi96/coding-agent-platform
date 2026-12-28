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
  ALLOWED_ARM_AGENTS,
  ALLOWED_ARM_SPEC_KEYS,
  ALLOWED_CALIBRATION_ARM_NAMES,
  ALLOWED_EVAL_JOB_KEYS,
  ALLOWED_EVAL_SUITE_ROLES,
  ALLOWED_KNOWN_ANSWER_JOB_KEYS,
  ALLOWED_PRE_REGISTERED_CLAIMS,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_STUDY_RUN_KINDS,
  APP_ACTIONS_AUDIT_NOTICE,
  EXPLICIT_COMPONENTS,
  MAX_ARM_NAME_CHARS,
  MAX_BYO_ARGV_ITEMS,
  MAX_BYO_ARGV_JSON_CHARS,
  MAX_BYO_ENV_ALLOWLIST_ITEMS,
  MAX_EVAL_ATTEMPTS,
  MAX_EVAL_CANDIDATE_ARMS,
  MAX_EVAL_CONCURRENT,
  MAX_EVAL_SPEND_CAP_USD,
  MAX_MEASUREMENT_GROUP_SUITES,
  MAX_REASON_CHARS,
  MAX_SUBAGENTS_DIR_CHARS,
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
  type ArmAgentKind,
  type BrokerJobKey,
  type ChildCancelResult,
  type ChildRunResult,
  type ConfirmActionResponse,
  type EvalArmSpec,
  type EvalJobKey,
  type EvalPreRegisteredClaim,
  type EvalSuiteRole,
  type FailedChildLaunch,
  type GovernedByoOverlaysResponse,
  type GovernedOverlayOption,
  type KnownAnswerJobKey,
  type LaunchEvalRunInput,
  type LaunchKnownAnswerInput,
  type PrepareActionResponse,
  type ReasoningEffort,
  type StudyLaunchBinding,
  type StudyRunKind,
  type SubagentsDirOption,
  type SubagentsDirsResponse,
  type SuiteLaunchSpec,
} from '../../shared/action-types';
import type { BenchmarkSuiteProfileSummary } from '../../shared/benchmark-types';
import { getClaimRefusalReason, hasValidSuiteMargin } from '../../shared/claim-eligibility';
import {
  calibrationIssue,
  selectLatestCalibrationReceipt,
  pilotEligible,
  pilotJobParameter,
  pilotReceiptFromRow,
} from '../../shared/study-calibration';
import { graderBlocker, type StudioLaunchHistory } from '../../shared/studio-launch-history';
import { ontologyAccessScope } from '../studio-access';
import {
  hasReaderApproval,
  READER_CHECK_NOTICE,
  SYNTHETIC_NAMES_NOTICE,
  reviewReaders,
  type ReaderSource,
  type ReaderEnv,
} from '../studio-readers';
import { CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE, type ReaderReview } from '../../shared/studio-readers';
import { metastoreBlocked, readerDiagnosis } from '../../shared/studio-readiness';
import {
  STUDY_CALIBRATION_TABLE,
  STUDY_ID_RE,
  STUDY_SPECS_TABLE,
  canonicalJsonStringify,
  type StudyArmDraft,
  studyModeError,
  type StudyArmsPlan,
  type StudyClaimsMatrix,
  type StudyEnvironmentSpec,
  type StudyMetricTemplateSpec,
  type StudyValueCard,
  protectedQuestions,
} from '../../shared/study-types';
import {
  defaultStudioEnvironment,
  hasStudioArmPins,
  studioArmPinError,
  studioEffortError,
} from '../../shared/studio-arm-pins';
import { assertRegistryImage } from '../assistant/studio-registry';
import { lookupPrice } from '../assistant/runtime';
import { loadPricesAsUser } from '../benchmarks';
import {
  ENV_NAME_RE,
  MAX_SUITE_TASKS,
  parseJsonStrict,
  parsePlainKitYaml,
  sha256Hex,
  SUITE_NAME_RE,
} from '../input-edits';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  installRecordPath,
  readInstallRecord,
  type ApiCall,
  type SqlRunner,
} from '../install-record';
import { errorMessage, isEvalLaunchAllowed, summarizeService, type AppActionsEnv, type KitEnv } from '../kit';
import {
  parseInputsManifestEntries,
  parseSimpleSuiteTaskPaths,
  parseSuiteProfileYamlStrict,
  TASK_SAFE_ID_RE,
} from '../tasks-staging';
import { ActionConfirmStore, type SignedChildProfileMeta, type StudioInstallation } from './confirm';
import { verifyGatewayLaunch, verifyGatewayDeployment } from './gateway-config';
import type { assertStudioSuiteReady } from '../studio-suites';
import { ActionRefused } from './refusal';
export { ActionRefused } from './refusal';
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
  ALLOWED_ARM_SPEC_KEYS,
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
const SUBAGENT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Mirrors evals/harbor/cap_harbor/databricks_sandbox.py _SUBAGENT_FILENAME_RE
const SUBAGENT_FILENAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.md$/;
const SUBAGENT_TARGET_ENV_RE = /^[a-z][a-z0-9-]{0,39}$/;
// Governed overlay roots readable by both cap-approvers (OBO) and cap-eval (Harbor Job):
// 1. Applied immutable inputs snapshot: /Volumes/<catalog>/cap_ops/inputs/<env>/<64-hex>/[evals/harbor/envs/<env>/]subagents/<slug>
// 2. Governed study_config volume:      /Volumes/<catalog>/cap_evals/study_config/subagents/<slug>
const APPLIED_INPUTS_SUBAGENTS_DIR_RE =
  /^\/Volumes\/([A-Za-z0-9_]+)\/cap_ops\/inputs\/([a-z][a-z0-9-]{0,39})\/([0-9a-f]{64})\/(?:evals\/harbor\/envs\/([a-z][a-z0-9-]{0,39})\/)?subagents\/([a-z0-9][a-z0-9_-]{0,63})$/;
const STUDY_CONFIG_SUBAGENTS_DIR_RE =
  /^\/Volumes\/([A-Za-z0-9_]+)\/cap_evals\/study_config\/subagents\/([a-z0-9][a-z0-9_-]{0,63})$/;

// Mirrors evals/harbor/cap_harbor/databricks_sandbox.py (_CLAUDE_EXTRA_DROPIN_NAME & _RESERVED_CLAUDE_DROPIN_NAMES)
export const CLAUDE_EXTRA_DROPIN_NAME_RE = /^5[6-9]-[A-Za-z0-9._-]+\.json$/;
export const RESERVED_CLAUDE_DROPIN_NAMES: ReadonlySet<string> = new Set(['56-trial-attribution.json']);

// Mirrors evals/harbor/cap_harbor/command_agent.py (_ENV_NAME_RE & _SECRET_ENV_SUBSTRINGS)
const BYO_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BYO_SECRET_ENV_SUBSTRINGS = [
  'TOKEN',
  'SECRET',
  'KEY',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'AUTH',
  'BEARER',
  'COOKIE',
  'PRIVATE',
] as const;
const BYO_SHELL_BASENAMES: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'ash',
  'busybox',
]);
const FORBIDDEN_APT_VENV_KEYS: ReadonlySet<string> = new Set(['allow_apt_venv', 'command_allow_apt_venv']);
const COMMAND_ONLY_ARM_KEYS = [
  'command_argv_json',
  'command_setup_requirements',
  'command_pip_find_links',
  'command_config_dir',
  'command_env_allowlist',
] as const;
const CLAUDE_ONLY_ARM_KEYS = ['subagents_dir', 'instructions_file'] as const;
const JOB_KEY_BASE_AGENT: Readonly<Record<EvalJobKey, 'claude-code' | 'codex'>> = {
  cap_harbor_regression: 'claude-code',
  cap_harbor_codex: 'codex',
};

const APPLIED_INPUTS_ROOT_PREFIX_RE =
  /^\/Volumes\/([A-Za-z0-9_]+)\/cap_ops\/inputs\/([a-z][a-z0-9-]{0,39})\/([0-9a-f]{64})\/(?:evals\/harbor\/envs\/([a-z][a-z0-9-]{0,39})\/)?(.+)$/;
const STUDY_CONFIG_ROOT_PREFIX_RE = /^\/Volumes\/([A-Za-z0-9_]+)\/cap_evals\/study_config\/(.+)$/;

const GOVERNED_INSTRUCTIONS_SUBPATH_RE =
  /^(?:instructions|subagents|byo)\/(?:[a-z0-9][a-z0-9_-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$/;
const GOVERNED_DROPINS_SUBPATH_RE =
  /^(?:(?:dropins|claude_dropins)\/[a-z0-9][a-z0-9_-]{0,63}|byo\/[a-z0-9][a-z0-9_-]{0,63}\/dropins)$/;
const GOVERNED_BYO_CONFIG_SUBPATH_RE =
  /^(?:(?:byo|command_configs)\/[a-z0-9][a-z0-9_-]{0,63}|byo\/[a-z0-9][a-z0-9_-]{0,63}\/config)$/;
const GOVERNED_BYO_REQUIREMENTS_SUBPATH_RE =
  /^(?:byo\/[a-z0-9][a-z0-9_-]{0,63}|requirements)\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:lock|txt)$/;
const GOVERNED_BYO_WHEELHOUSE_SUBPATH_RE =
  /^(?:(?:wheelhouse|wheels)\/[a-z0-9][a-z0-9_-]{0,63}|byo\/[a-z0-9][a-z0-9_-]{0,63}\/wheelhouse)$/;

export const EXPECTED_JOB_NAMES: Record<EvalJobKey, string> = {
  cap_harbor_regression: 'cap-harbor-regression',
  cap_harbor_codex: 'cap-harbor-codex',
};

// Pinned against `bundles/evals/resources/jobs.yml` model defaults for each eval Job.
export const REQUIRED_MODEL_PROVIDER_PREFIX: Readonly<Record<EvalJobKey, 'anthropic/' | 'openai/'>> = {
  cap_harbor_regression: 'anthropic/',
  cap_harbor_codex: 'openai/',
};

export const EXPECTED_KNOWN_ANSWER_JOB_NAME = 'cap-known-answer';

export const EXPECTED_BROKER_JOB_NAMES: Record<BrokerJobKey, string> = {
  ...EXPECTED_JOB_NAMES,
  cap_known_answer: EXPECTED_KNOWN_ANSWER_JOB_NAME,
};

const KNOWN_ANSWER_CHECK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KNOWN_ANSWER_SUITE_DIGEST_RE = /^[0-9a-f]{64}$/;
const ALLOWED_KNOWN_ANSWER_PARAM_KEYS = new Set([
  'job_key',
  'suite',
  'check_id',
  'suite_digest',
  'dry_run',
  'study_id',
  'study_revision',
  'value_card_digest',
  'study_lock_digest',
  'reason',
]);
const SEALED_STUDY_STATUSES: ReadonlySet<string> = new Set(['study_locked', 'calibrated', 'running', 'completed']);
const CALIBRATION_ARM_SET: ReadonlySet<string> = new Set(ALLOWED_CALIBRATION_ARM_NAMES);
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
// SHIPPED_SUITE_COUNTS only for suites in every standard release.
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
  'gateway_config_inputs',
  'shipped_components',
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
  'subagents_dir',
  'reasoning_effort',
  'calibration_mode',
  'study_id',
  'study_revision',
  'value_card_digest',
  'study_lock_digest',
  'study_suite_digest',
  'study_run_kind',
  'reason',
  'target_part',
]);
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
  if (raw.split('+')[0] === EXPLICIT_COMPONENTS.variant) {
    throw new ActionRefused(
      `${fieldLabel} uses the reserved ${EXPLICIT_COMPONENTS.variant} variant`,
      400,
      'Omit the variant. The broker assigns it for studies that exclude published components.'
    );
  }
  return raw;
}

export interface ParsedGovernedSubagentsDir {
  path: string;
  source: 'applied_inputs' | 'study_config';
  catalog: string;
  slug: string;
  target?: string;
  digest?: string;
}

/**
 * Parses and validates a governed Claude Code `subagents_dir` path against the two allowlisted
 * Unity Catalog overlay roots (applied immutable `cap_ops/inputs/<env>/<digest>/...` or
 * `cap_evals/study_config/subagents/<slug>`). Rejects arbitrary paths, relative paths,
 * traversal segments, unapplied staging/changes volumes, and cross-catalog/cross-env paths.
 */
export function parseGovernedSubagentsDir(raw: string, catalog = '', target = ''): ParsedGovernedSubagentsDir | null {
  if (raw !== raw.trim() || raw.length === 0 || raw.length > MAX_SUBAGENTS_DIR_CHARS) return null;
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) return null;
  if (
    raw.includes('\\') ||
    raw.includes('..') ||
    raw.includes('//') ||
    raw.includes(':') ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    return null;
  }
  if (path.posix.normalize(raw) !== raw) return null;

  const applied = APPLIED_INPUTS_SUBAGENTS_DIR_RE.exec(raw);
  if (applied) {
    const [, cat, env1, digest, env2, slug] = applied;
    if (env2 && env2 !== env1) return null;
    if (PLAIN_CATALOG_RE.test(catalog) && cat !== catalog) return null;
    if (SUBAGENT_TARGET_ENV_RE.test(target) && env1 !== target) return null;
    return { path: raw, source: 'applied_inputs', catalog: cat, target: env1, digest, slug };
  }

  const studyCfg = STUDY_CONFIG_SUBAGENTS_DIR_RE.exec(raw);
  if (studyCfg) {
    const [, cat, slug] = studyCfg;
    if (PLAIN_CATALOG_RE.test(catalog) && cat !== catalog) return null;
    return { path: raw, source: 'study_config', catalog: cat, slug };
  }

  return null;
}

export function validateSubagentsDirPath(raw: unknown, catalog: string, target: string, fieldLabel: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ActionRefused(
      `${fieldLabel} must be a non-empty governed subagents directory path`,
      400,
      'Pick an allowlisted subagents directory from the governed overlay picker.'
    );
  }
  if (raw !== raw.trim()) {
    throw new ActionRefused(
      `${fieldLabel} must not have leading or trailing whitespace`,
      400,
      'Pick an allowlisted subagents directory from the governed overlay picker.'
    );
  }
  if (raw.length > MAX_SUBAGENTS_DIR_CHARS) {
    throw new ActionRefused(
      `${fieldLabel} must be at most ${MAX_SUBAGENTS_DIR_CHARS} characters`,
      400,
      'Pick a governed subagents directory path.'
    );
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      `${fieldLabel} contains forbidden control or invisible Unicode characters`,
      400,
      'Use plain ASCII paths from the governed overlay picker.'
    );
  }
  const parsed = parseGovernedSubagentsDir(raw, catalog, target);
  if (!parsed) {
    throw new ActionRefused(
      `Invalid ${fieldLabel} ${JSON.stringify(raw)}: must be an allowlisted governed overlay directory under /Volumes/${catalog || '<catalog>'}/cap_ops/inputs/${target || '<env>'}/<digest>/[evals/harbor/envs/${target || '<env>'}/]subagents/<slug> or /Volumes/${catalog || '<catalog>'}/cap_evals/study_config/subagents/<slug>`,
      400,
      'Pick a governed subagents directory from the allowlisted overlay picker (never arbitrary paths or unapplied staging folders).'
    );
  }
  return parsed.path;
}

export type GovernedOverlayArtifactKind =
  | 'instructions_file'
  | 'claude_dropins_dir'
  | 'command_config_dir'
  | 'command_setup_requirements'
  | 'command_pip_find_links';

export interface ParsedGovernedOverlayPath {
  path: string;
  source: 'applied_inputs' | 'study_config';
  catalog: string;
  relSubpath: string;
  target?: string;
  digest?: string;
}

const OVERLAY_SUBPATH_RE_BY_KIND: Readonly<Record<GovernedOverlayArtifactKind, RegExp>> = {
  instructions_file: GOVERNED_INSTRUCTIONS_SUBPATH_RE,
  claude_dropins_dir: GOVERNED_DROPINS_SUBPATH_RE,
  command_config_dir: GOVERNED_BYO_CONFIG_SUBPATH_RE,
  command_setup_requirements: GOVERNED_BYO_REQUIREMENTS_SUBPATH_RE,
  command_pip_find_links: GOVERNED_BYO_WHEELHOUSE_SUBPATH_RE,
};

export function parseGovernedOverlayPath(
  raw: string,
  catalog = '',
  target = '',
  kind: GovernedOverlayArtifactKind
): ParsedGovernedOverlayPath | null {
  if (raw !== raw.trim() || raw.length === 0 || raw.length > MAX_SUBAGENTS_DIR_CHARS) return null;
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) return null;
  if (
    raw.includes('\\') ||
    raw.includes('..') ||
    raw.includes('//') ||
    raw.includes(':') ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    return null;
  }
  if (path.posix.normalize(raw) !== raw) return null;
  const subRe = OVERLAY_SUBPATH_RE_BY_KIND[kind];

  const applied = APPLIED_INPUTS_ROOT_PREFIX_RE.exec(raw);
  if (applied) {
    const [, cat, env1, digest, env2, relSubpath] = applied;
    if (env2 && env2 !== env1) return null;
    if (PLAIN_CATALOG_RE.test(catalog) && cat !== catalog) return null;
    if (SUBAGENT_TARGET_ENV_RE.test(target) && env1 !== target) return null;
    if (!subRe.test(relSubpath)) return null;
    return { path: raw, source: 'applied_inputs', catalog: cat, target: env1, digest, relSubpath };
  }

  const studyCfg = STUDY_CONFIG_ROOT_PREFIX_RE.exec(raw);
  if (studyCfg) {
    const [, cat, relSubpath] = studyCfg;
    if (PLAIN_CATALOG_RE.test(catalog) && cat !== catalog) return null;
    if (!subRe.test(relSubpath)) return null;
    return { path: raw, source: 'study_config', catalog: cat, relSubpath };
  }

  return null;
}

export function validateGovernedOverlayPath(
  raw: unknown,
  catalog: string,
  target: string,
  kind: GovernedOverlayArtifactKind,
  fieldLabel: string
): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ActionRefused(
      `${fieldLabel} must be a non-empty governed overlay path`,
      400,
      'Pick an allowlisted path from the governed overlay picker.'
    );
  }
  if (raw !== raw.trim()) {
    throw new ActionRefused(
      `${fieldLabel} must not have leading or trailing whitespace`,
      400,
      'Pick an allowlisted path from the governed overlay picker.'
    );
  }
  if (raw.length > MAX_SUBAGENTS_DIR_CHARS) {
    throw new ActionRefused(
      `${fieldLabel} must be at most ${MAX_SUBAGENTS_DIR_CHARS} characters`,
      400,
      'Pick a governed overlay path.'
    );
  }
  if (hasAsciiControlChars(raw) || hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      `${fieldLabel} contains forbidden control or invisible Unicode characters`,
      400,
      'Use plain ASCII paths from the governed overlay picker.'
    );
  }
  const parsed = parseGovernedOverlayPath(raw, catalog, target, kind);
  if (!parsed) {
    throw new ActionRefused(
      `Invalid ${fieldLabel} ${JSON.stringify(raw)}: must be an allowlisted governed ${kind} path under /Volumes/${catalog || '<catalog>'}/cap_ops/inputs/${target || '<env>'}/<digest>/... or /Volumes/${catalog || '<catalog>'}/cap_evals/study_config/...`,
      400,
      'Pick a governed overlay path (never arbitrary paths, URLs, or unapplied staging folders).'
    );
  }
  return parsed.path;
}

/**
 * Mirrors `evals/harbor/cap_harbor/command_agent.py:validate_command_argv` plus explicit shell refusal:
 * - JSON array of non-empty strings, no NUL/newlines/control/invisible chars.
 * - argv[0] must be an absolute path under `/opt/` or `/usr/local/bin/` with no `..` segments and no shell binary.
 */
export function validateCommandArgvJson(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ActionRefused(
      `${fieldLabel} must be a non-empty JSON array of strings`,
      400,
      'Provide a JSON argv array whose executable resides under /opt/ or /usr/local/bin/.'
    );
  }
  if (raw.length > MAX_BYO_ARGV_JSON_CHARS) {
    throw new ActionRefused(
      `${fieldLabel} exceeds ${MAX_BYO_ARGV_JSON_CHARS} characters`,
      400,
      'Shorten command_argv_json.'
    );
  }
  if (hasInvisibleUnicode(raw)) {
    throw new ActionRefused(
      `${fieldLabel} contains forbidden invisible Unicode characters`,
      400,
      'Use plain ASCII characters in command_argv_json.'
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new ActionRefused(
      `${fieldLabel} is not valid JSON (${errorMessage(e)})`,
      400,
      'Provide a valid JSON array of argv strings, e.g. ["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/run.py"].'
    );
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.length > MAX_BYO_ARGV_ITEMS ||
    !parsed.every((a) => typeof a === 'string' && a.length > 0)
  ) {
    throw new ActionRefused(
      `${fieldLabel} must be a non-empty JSON array of 1..${MAX_BYO_ARGV_ITEMS} non-empty strings`,
      400,
      'Provide a non-empty JSON array of non-empty strings.'
    );
  }
  for (const item of parsed as string[]) {
    if (
      item.includes('\0') ||
      item.includes('\n') ||
      item.includes('\r') ||
      hasAsciiControlChars(item) ||
      hasInvisibleUnicode(item)
    ) {
      throw new ActionRefused(
        `${fieldLabel} entries must not contain NUL, newline, control, or invisible Unicode characters`,
        400,
        'Remove control characters from command_argv_json.'
      );
    }
  }
  const exe = (parsed as string[])[0];
  if (!exe.startsWith('/') || exe.includes('\\')) {
    throw new ActionRefused(
      `${fieldLabel} executable ${JSON.stringify(exe)} must be an absolute POSIX path under /opt/ or /usr/local/bin/`,
      400,
      'Use an executable under /opt/ or /usr/local/bin/ (never relative paths or shells).'
    );
  }
  const rawSegments = exe.split('/');
  if (rawSegments.includes('..')) {
    throw new ActionRefused(
      `${fieldLabel} executable ${JSON.stringify(exe)} must not contain ".." path segments`,
      400,
      'Provide a canonical path under /opt/ or /usr/local/bin/ with no ".." segments.'
    );
  }
  const norm = path.posix.normalize(exe);
  const parts = norm.split('/').filter(Boolean);
  const underOpt = parts.length >= 2 && parts[0] === 'opt';
  const underUsrLocalBin = parts.length >= 4 && parts[0] === 'usr' && parts[1] === 'local' && parts[2] === 'bin';
  if (!underOpt && !underUsrLocalBin) {
    throw new ActionRefused(
      `${fieldLabel} executable ${JSON.stringify(exe)} must reside under /opt/ or /usr/local/bin/`,
      400,
      'Use an executable strictly under /opt/ or /usr/local/bin/.'
    );
  }
  const baseName = parts[parts.length - 1].toLowerCase();
  if (BYO_SHELL_BASENAMES.has(baseName)) {
    throw new ActionRefused(
      `${fieldLabel} refuses shell executable ${JSON.stringify(exe)} (no shell wrappers allowed)`,
      400,
      'Invoke the BYO runtime binary directly under /opt/ or /usr/local/bin/ without sh/bash.'
    );
  }
  return JSON.stringify([norm, ...(parsed as string[]).slice(1)]);
}

/**
 * Mirrors `evals/harbor/cap_harbor/command_agent.py:validate_env_allowlist` and `arms.py:_opt_env_allowlist`:
 * accepts `string[]` of non-secret `KEY=VALUE` entries; refuses credential/secret key substrings.
 */
export function validateCommandEnvAllowlist(raw: unknown, fieldLabel: string): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_BYO_ENV_ALLOWLIST_ITEMS || !raw.every((x) => typeof x === 'string')) {
    throw new ActionRefused(
      `${fieldLabel} must be an array of at most ${MAX_BYO_ENV_ALLOWLIST_ITEMS} KEY=VALUE strings`,
      400,
      'Provide non-secret KEY=VALUE strings in command_env_allowlist.'
    );
  }
  const seenKeys = new Set<string>();
  const out: string[] = [];
  for (const rawEntry of raw) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) {
      throw new ActionRefused(
        `${fieldLabel} entry ${JSON.stringify(rawEntry)} must be KEY=VALUE`,
        400,
        'Format each command_env_allowlist entry as KEY=VALUE.'
      );
    }
    const key = entry.slice(0, eqIdx);
    const val = entry.slice(eqIdx + 1);
    if (!BYO_ENV_NAME_RE.test(key)) {
      throw new ActionRefused(
        `${fieldLabel} contains invalid variable name ${JSON.stringify(key)}`,
        400,
        'Use valid POSIX env var names matching ^[A-Za-z_][A-Za-z0-9_]*$.'
      );
    }
    const upper = key.toUpperCase();
    if (BYO_SECRET_ENV_SUBSTRINGS.some((sub) => upper.includes(sub))) {
      throw new ActionRefused(
        `${fieldLabel} refuses credential/secret env var ${JSON.stringify(key)}`,
        400,
        'Pass only non-secret configuration env vars; runtime auth uses the Sandbox token helper.'
      );
    }
    if (
      val.includes('\0') ||
      val.includes('\n') ||
      val.includes('\r') ||
      hasAsciiControlChars(val) ||
      hasInvisibleUnicode(val)
    ) {
      throw new ActionRefused(
        `${fieldLabel} value for ${JSON.stringify(key)} contains forbidden control or invisible characters`,
        400,
        'Use plain printable values in command_env_allowlist.'
      );
    }
    if (seenKeys.has(key)) {
      throw new ActionRefused(
        `${fieldLabel} defines duplicate env var ${JSON.stringify(key)}`,
        400,
        'List each env var at most once.'
      );
    }
    seenKeys.add(key);
    out.push(`${key}=${val}`);
  }
  return out;
}

export function validateClaudeDropinFilename(name: string): string | null {
  if (RESERVED_CLAUDE_DROPIN_NAMES.has(name)) {
    return `refuses reserved kit drop-in filename ${JSON.stringify(name)} (choose another 5[6-9]-*.json filename)`;
  }
  if (!CLAUDE_EXTRA_DROPIN_NAME_RE.test(name)) {
    return `refuses ${JSON.stringify(name)}: files must match 5[6-9]-*.json so nothing overrides 60-cap-standard.json`;
  }
  return null;
}

function validateArmSpec(raw: unknown, catalog: string, target = ''): EvalArmSpec {
  if (!isObj(raw)) {
    throw new ActionRefused('Each entry in arms must be a JSON object', 400, 'Provide an arm object with a name.');
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_APT_VENV_KEYS.has(key)) {
      throw new ActionRefused(
        `${JSON.stringify(key)} is refused on gated broker launches and is never a per-arm key (use a pre-baked reviewed image)`,
        400,
        'Remove allow_apt_venv / command_allow_apt_venv and use a pre-baked reviewed Sandbox image.'
      );
    }
    if (!ALLOWED_ARM_SPEC_KEYS.has(key)) {
      throw new ActionRefused(
        `Unknown key ${JSON.stringify(key)} in arm spec (allowed: ${Array.from(ALLOWED_ARM_SPEC_KEYS).sort().join(', ')})`,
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
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !(ALLOWED_ARM_AGENTS as readonly string[]).includes(raw.agent)) {
      throw new ActionRefused(
        `Invalid arm ${name} agent ${JSON.stringify(raw.agent)} (allowed: ${ALLOWED_ARM_AGENTS.join(', ')})`,
        400,
        'Choose a supported arm agent (claude-code, codex, or command).'
      );
    }
    spec.agent = raw.agent as ArmAgentKind;
  }
  if (raw.model !== undefined) {
    spec.model = validateModelFqn(raw.model, catalog, `arm ${name} model`);
  }
  if (raw.skills !== undefined) {
    spec.skills = validateSkillsCsv(raw.skills, `arm ${name} skills`);
  }
  if (raw.mcp_servers !== undefined) {
    spec.mcp_servers = validateMcpServersCsv(raw.mcp_servers, `arm ${name} mcp_servers`);
  }
  if (typeof raw.runtime_image === 'string') spec.runtime_image = raw.runtime_image;
  if (typeof raw.sdk_package === 'string') spec.sdk_package = raw.sdk_package;
  if (typeof raw.mcp_tools === 'string') spec.mcp_tools = raw.mcp_tools;
  if (typeof raw.reader_pair === 'string') spec.reader_pair = raw.reader_pair;
  if (raw.variant !== undefined) {
    spec.variant = validateVariant(raw.variant, `arm ${name} variant`);
  }
  if (raw.subagents_dir !== undefined) {
    spec.subagents_dir = validateSubagentsDirPath(raw.subagents_dir, catalog, target, `arm ${name} subagents_dir`);
  }
  if (raw.instructions_file !== undefined) {
    spec.instructions_file = validateGovernedOverlayPath(
      raw.instructions_file,
      catalog,
      target,
      'instructions_file',
      `arm ${name} instructions_file`
    );
  }
  if (raw.claude_dropins_dir !== undefined) {
    spec.claude_dropins_dir = validateGovernedOverlayPath(
      raw.claude_dropins_dir,
      catalog,
      target,
      'claude_dropins_dir',
      `arm ${name} claude_dropins_dir`
    );
  }
  if (raw.command_argv_json !== undefined) {
    spec.command_argv_json = validateCommandArgvJson(raw.command_argv_json, `arm ${name} command_argv_json`);
  }
  if (raw.command_setup_requirements !== undefined) {
    spec.command_setup_requirements = validateGovernedOverlayPath(
      raw.command_setup_requirements,
      catalog,
      target,
      'command_setup_requirements',
      `arm ${name} command_setup_requirements`
    );
  }
  if (raw.command_pip_find_links !== undefined) {
    spec.command_pip_find_links = validateGovernedOverlayPath(
      raw.command_pip_find_links,
      catalog,
      target,
      'command_pip_find_links',
      `arm ${name} command_pip_find_links`
    );
  }
  if (raw.command_config_dir !== undefined) {
    spec.command_config_dir = validateGovernedOverlayPath(
      raw.command_config_dir,
      catalog,
      target,
      'command_config_dir',
      `arm ${name} command_config_dir`
    );
  }
  if (raw.command_env_allowlist !== undefined) {
    spec.command_env_allowlist = validateCommandEnvAllowlist(
      raw.command_env_allowlist,
      `arm ${name} command_env_allowlist`
    );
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

// Closed independently of the general launch allowlist so new overrides cannot silently opt in.
const GATEWAY_RUN_KEYS = new Set([
  'job_key',
  'suite',
  'gateway_config_inputs',
  'arms',
  'attempts',
  'n_concurrent',
  'reason',
  'target_part',
]);

type CheckCurrentSuite = (checks: Parameters<typeof assertStudioSuiteReady>[0], digest: string) => Promise<void>;
const uncheckedSuite = (): never => {
  throw new ActionRefused(
    'Current suite verification is unavailable.',
    503,
    'Review the installed suite again.',
    'GATEWAY_CONFIG_DRIFT'
  );
};

// The signed parameters must match the freshly verified runner in both
// directions, including an implicit Job default with no overrides.
function checkGatewayRunner(
  params: LaunchEvalRunInput,
  override: Pick<LaunchEvalRunInput, 'model' | 'reasoning_effort'> | undefined
) {
  if (params.model !== override?.model || params.reasoning_effort !== override?.reasoning_effort) {
    throw new ActionRefused(
      'The reviewed model or reasoning effort no longer matches the verified runner.',
      409,
      'Verify the suite settings and review the launch again.',
      'GATEWAY_CONFIG_DRIFT'
    );
  }
}

export function validatePrepareRequest(
  body: unknown,
  catalog = '',
  target = ''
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
  if (action_name !== 'launch_eval_run') {
    throw new ActionRefused(
      `Action ${JSON.stringify(action_name)} must use its dedicated validator`,
      400,
      'Submit launch_known_answer via POST /api/cc/actions/prepare.'
    );
  }

  if (!isObj(body.params)) {
    throw new ActionRefused('params must be a JSON object', 400, 'Provide typed launch_eval_run params.');
  }
  const p = body.params;
  rejectForbiddenKeys(p, 'params');
  for (const key of Object.keys(p)) {
    if (FORBIDDEN_APT_VENV_KEYS.has(key)) {
      throw new ActionRefused(
        `${JSON.stringify(key)} is refused on gated broker launches (use a pre-baked reviewed Sandbox image)`,
        400,
        'Remove allow_apt_venv / command_allow_apt_venv and use a pre-baked reviewed image.'
      );
    }
    if (!ALLOWED_LAUNCH_PARAM_KEYS.has(key)) {
      throw new ActionRefused(
        `Unknown parameter ${JSON.stringify(key)} for ${action_name}`,
        400,
        'Provide only allowlisted launch_eval_run fields.'
      );
    }
  }

  const reviewed = p.gateway_config_inputs;
  if (reviewed !== undefined) {
    if (typeof reviewed !== 'string' || !SAFE_DIGEST_RE.test(reviewed)) {
      throw new ActionRefused('Invalid gateway_config_inputs digest.', 400, 'Choose a saved Gateway configuration.');
    }
    if (Object.keys(p).some((key) => !GATEWAY_RUN_KEYS.has(key)) || !Array.isArray(p.arms) || p.arms.length) {
      throw new ActionRefused(
        'A saved Gateway configuration requires a single current-only benchmark.',
        400,
        'Choose one suite, leave arms empty and omit all overrides and study fields.'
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
  if (p.arms.some(hasStudioArmPins)) {
    const error = studioArmPinError(
      {
        job_key,
        current_model: p.model,
        reasoning_effort: p.reasoning_effort,
        arms: p.arms,
        shipped_components: p.shipped_components,
      },
      catalog
    );
    if (error || !p.study_id || p.calibration_mode || p.pre_registered_claim !== undefined)
      throw new ActionRefused(
        error ?? 'Isolated candidates require a locked study measurement without other overrides.',
        400,
        'Use the exact candidate and current setup locked in Step 7.'
      );
  }
  const arms: EvalArmSpec[] = p.arms.map((a) => validateArmSpec(a, catalog, target));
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
  const baseAgent = JOB_KEY_BASE_AGENT[job_key];
  const allowedAgentsForJob = new Set<ArmAgentKind>([baseAgent, 'command']);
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
    if (a.agent !== undefined && !allowedAgentsForJob.has(a.agent)) {
      throw new ActionRefused(
        `${job_key} candidate arm ${JSON.stringify(a.name)} agent must be one of ${Array.from(allowedAgentsForJob).sort().join(', ')}, got ${JSON.stringify(a.agent)}`,
        400,
        `Use ${baseAgent} or command for ${job_key} candidate arms.`
      );
    }
    const armAgent: ArmAgentKind = a.agent ?? baseAgent;
    if (a.model !== undefined && !a.model.startsWith(requiredProviderPrefix)) {
      throw new ActionRefused(
        `${job_key} candidate arm ${JSON.stringify(a.name)} model must use the ${requiredProviderPrefix} provider prefix`,
        400,
        `Use ${requiredProviderPrefix}<catalog>.cap_gateway.<service> for ${job_key} models.`
      );
    }
    if (armAgent === 'command') {
      const badClaude = CLAUDE_ONLY_ARM_KEYS.filter((k) => a[k] !== undefined);
      if (badClaude.length > 0) {
        throw new ActionRefused(
          `Candidate arm ${JSON.stringify(a.name)}: ${badClaude.join(', ')} cannot be used with agent='command'`,
          400,
          'Remove subagents_dir and instructions_file from BYO command arms.'
        );
      }
      if (!a.command_argv_json) {
        throw new ActionRefused(
          `Candidate arm ${JSON.stringify(a.name)}: agent='command' requires command_argv_json`,
          400,
          'Provide command_argv_json (JSON array with argv[0] under /opt/ or /usr/local/bin/) for BYO command arms.'
        );
      }
      if (a.mcp_servers !== undefined && a.mcp_servers.length > 0) {
        throw new ActionRefused(
          `Candidate arm ${JSON.stringify(a.name)}: mcp_servers is only supported on claude-code and codex arms, not command`,
          400,
          'Remove mcp_servers from BYO command arms (configure MCP via governed BYO config_dir/dropins instead).'
        );
      }
    } else {
      const badCmd = COMMAND_ONLY_ARM_KEYS.filter((k) => a[k] !== undefined);
      if (badCmd.length > 0) {
        throw new ActionRefused(
          `Candidate arm ${JSON.stringify(a.name)}: ${badCmd.join(', ')} require agent='command' (got agent=${JSON.stringify(armAgent)})`,
          400,
          'Set agent="command" on BYO arms or remove command_* fields.'
        );
      }
      if (armAgent !== 'claude-code') {
        const badClaude = CLAUDE_ONLY_ARM_KEYS.filter((k) => a[k] !== undefined);
        if (badClaude.length > 0) {
          throw new ActionRefused(
            `${job_key} candidate arm ${JSON.stringify(a.name)} cannot set ${badClaude.join(', ')} (Claude Code cap_harbor_regression only)`,
            400,
            'Remove subagents_dir / instructions_file or switch to cap_harbor_regression (Claude Code).'
          );
        }
        if (a.claude_dropins_dir !== undefined) {
          throw new ActionRefused(
            `${job_key} candidate arm ${JSON.stringify(a.name)} cannot set claude_dropins_dir on agent=${JSON.stringify(armAgent)}`,
            400,
            'Use claude_dropins_dir only on Claude Code or BYO command arms.'
          );
        }
      }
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
  let subagents_dir: string | undefined;
  if (p.subagents_dir !== undefined) {
    if (job_key !== 'cap_harbor_regression') {
      throw new ActionRefused(
        'subagents_dir is only supported for cap_harbor_regression (Claude Code)',
        400,
        'Remove subagents_dir for cap_harbor_codex.'
      );
    }
    subagents_dir = validateSubagentsDirPath(p.subagents_dir, catalog, target, 'subagents_dir');
  }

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
  if (subagents_dir && !variant) {
    throw new ActionRefused(
      'Top-level subagents_dir requires a variant name so the run does not join the as-shipped gate slot',
      400,
      'Provide a variant label, or configure subagents_dir on a candidate arm instead of top-level params.'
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
    const baseSubagents = subagents_dir !== undefined ? subagents_dir.trim() : undefined;

    const seenSetups = new Map<string, string>();
    for (const a of arms) {
      const armAgent = a.agent ?? baseAgent;
      const armModel = a.model !== undefined ? stripProvider(a.model) : undefined;
      const armSkills = a.skills !== undefined ? canonicalCsv(a.skills) : undefined;
      const armMcps = a.mcp_servers !== undefined ? canonicalCsv(a.mcp_servers) : undefined;
      const armVariant = a.variant !== undefined ? a.variant.trim() : undefined;
      const armSubagents = a.subagents_dir !== undefined ? a.subagents_dir.trim() : undefined;
      const armInstructions = a.instructions_file?.trim();
      const armDropins = a.claude_dropins_dir?.trim();
      const armCmdArgv = a.command_argv_json?.trim();
      const armCmdReqs = a.command_setup_requirements?.trim();
      const armCmdLinks = a.command_pip_find_links?.trim();
      const armCmdCfg = a.command_config_dir?.trim();
      const armCmdEnv = a.command_env_allowlist ? [...a.command_env_allowlist].sort().join('\0') : undefined;

      const agentChanged = armAgent !== baseAgent;
      const modelChanged =
        armModel !== undefined && (baseModel === undefined ? Boolean(armModel) : armModel !== baseModel);
      const skillsChanged = armSkills !== undefined && (baseSkills === undefined ? true : armSkills !== baseSkills);
      const mcpChanged = armMcps !== undefined && (baseMcps === undefined ? true : armMcps !== baseMcps);
      const variantChanged =
        armVariant !== undefined && (baseVariant === undefined ? Boolean(armVariant) : armVariant !== baseVariant);
      const subagentsChanged =
        armSubagents !== undefined &&
        (baseSubagents === undefined ? Boolean(armSubagents) : armSubagents !== baseSubagents);
      const byoOrExtraChanged = Boolean(
        armInstructions || armDropins || armCmdArgv || armCmdReqs || armCmdLinks || armCmdCfg || armCmdEnv
      );

      if (
        !hasStudioArmPins(a) &&
        !agentChanged &&
        !modelChanged &&
        !skillsChanged &&
        !mcpChanged &&
        !variantChanged &&
        !subagentsChanged &&
        !byoOrExtraChanged
      ) {
        throw new ActionRefused(
          `Candidate arm ${JSON.stringify(a.name)} is identical to current — this arm changes nothing`,
          400,
          'Change at least one of agent, model, skills, mcp_servers, subagents_dir, instructions_file, claude_dropins_dir, command_*, or variant relative to current.'
        );
      }

      const effModel = armModel !== undefined ? armModel : (baseModel ?? '__inherit_model__');
      const effSkills = armSkills !== undefined ? armSkills : (baseSkills ?? '__inherit_skills__');
      const effMcps = armMcps !== undefined ? armMcps : (baseMcps ?? '__inherit_mcp__');
      const effVariant = armVariant !== undefined ? armVariant : (baseVariant ?? '__inherit_variant__');
      const effSubagents = armSubagents !== undefined ? armSubagents : (baseSubagents ?? '__inherit_subagents__');
      const setupKey = JSON.stringify([
        armAgent,
        effModel,
        effSkills,
        effMcps,
        a.runtime_image,
        a.sdk_package,
        a.mcp_tools,
        a.reader_pair,
        effVariant,
        effSubagents,
        armInstructions ?? '',
        armDropins ?? '',
        armCmdArgv ?? '',
        armCmdReqs ?? '',
        armCmdLinks ?? '',
        armCmdCfg ?? '',
        armCmdEnv ?? '',
      ]);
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

  let calibration_mode: boolean | undefined;
  if (p.calibration_mode !== undefined) {
    if (typeof p.calibration_mode !== 'boolean') {
      throw new ActionRefused(
        'calibration_mode must be a boolean',
        400,
        'Pass calibration_mode: true only for Step 8 calibration runs.'
      );
    }
    calibration_mode = p.calibration_mode;
  }

  if (calibration_mode) {
    if (suites && suites.length > 0) {
      throw new ActionRefused(
        'calibration_mode only supports single-suite single-window runs (omit suites[])',
        400,
        'Run Step 8 calibration against a single suite without multi-suite group parameters.'
      );
    }
    validateCalibrationArms(arms);
  }

  const studyFields = validateOptionalStudyParams(p, {
    calibrationMode: calibration_mode,
    hasSuitesGroup: Boolean(suites && suites.length > 0),
    allowRunKindAndSuiteDigest: true,
  });
  if (p.shipped_components !== undefined) {
    if (p.shipped_components !== 'none' || !studyFields.study_id) {
      throw new ActionRefused(
        "shipped_components must be 'none' and requires a sealed study_id",
        400,
        'Use the component setting locked in Step 7 or omit it for ordinary launches.'
      );
    }
    if (variant !== undefined || skills !== undefined || mcp_servers !== undefined || subagents_dir !== undefined) {
      throw new ActionRefused(
        'shipped_components=none forbids top-level variant, skills, mcp_servers and subagents_dir',
        400,
        'Leave current unchanged and specify components on candidate arms only.'
      );
    }
    // Harbor prefixes each arm variant with the Job variant before enforcing its 80-character limit.
    for (const arm of arms) {
      if (!VARIANT_RE.test(`${EXPLICIT_COMPONENTS.variant}+${arm.variant ?? `arm:${arm.name}`}`)) {
        throw new ActionRefused(
          `Combined study variant for arm ${arm.name} exceeds Harbor's limit`,
          400,
          'Shorten the arm variant or omit it.'
        );
      }
    }
  }

  const reason = validateOptionalLabel(p.reason, 'reason');
  const target_part = validateOptionalLabel(p.target_part, 'target_part');

  return {
    action_name,
    params: {
      job_key,
      suite,
      ...(reviewed !== undefined ? { gateway_config_inputs: reviewed } : {}),
      ...(suites ? { suites } : {}),
      ...(pre_registered_claim ? { pre_registered_claim } : {}),
      arms,
      attempts: p.attempts,
      n_concurrent: p.n_concurrent,
      ...(model !== undefined ? { model } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(mcp_servers !== undefined ? { mcp_servers } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(p.shipped_components === 'none' ? EXPLICIT_COMPONENTS : {}),
      ...(subagents_dir !== undefined ? { subagents_dir } : {}),
      ...(reasoning_effort !== undefined ? { reasoning_effort } : {}),
      ...(calibration_mode !== undefined ? { calibration_mode } : {}),
      ...(studyFields.study_id !== undefined ? { study_id: studyFields.study_id } : {}),
      ...(studyFields.study_revision !== undefined ? { study_revision: studyFields.study_revision } : {}),
      ...(studyFields.value_card_digest !== undefined ? { value_card_digest: studyFields.value_card_digest } : {}),
      ...(studyFields.study_lock_digest !== undefined ? { study_lock_digest: studyFields.study_lock_digest } : {}),
      ...(studyFields.study_suite_digest !== undefined ? { study_suite_digest: studyFields.study_suite_digest } : {}),
      ...(studyFields.study_run_kind !== undefined ? { study_run_kind: studyFields.study_run_kind } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(target_part !== undefined ? { target_part } : {}),
    },
  };
}

interface ParsedOptionalStudyParams {
  study_id?: string;
  study_revision?: number;
  value_card_digest?: string;
  study_lock_digest?: string;
  study_suite_digest?: string;
  study_run_kind?: StudyRunKind;
}

function validateOptionalStudyParams(
  p: Record<string, unknown>,
  opts: { calibrationMode?: boolean; hasSuitesGroup?: boolean; allowRunKindAndSuiteDigest: boolean }
): ParsedOptionalStudyParams {
  const orphanKeys = (
    opts.allowRunKindAndSuiteDigest
      ? ['study_revision', 'value_card_digest', 'study_lock_digest', 'study_suite_digest', 'study_run_kind']
      : ['study_revision', 'value_card_digest', 'study_lock_digest']
  ).filter((k) => p[k] !== undefined);

  if (p.study_id === undefined) {
    if (orphanKeys.length > 0) {
      throw new ActionRefused(
        `Orphan study provenance field(s) (${orphanKeys.join(', ')}) require study_id`,
        400,
        'Provide study_id alongside study revision/digests, or omit all study_* fields for non-study runs.'
      );
    }
    return {};
  }

  if (typeof p.study_id !== 'string' || !STUDY_ID_RE.test(p.study_id.trim())) {
    throw new ActionRefused(
      `Invalid study_id ${JSON.stringify(p.study_id)} (must match ${STUDY_ID_RE.source})`,
      400,
      'Provide a valid lowercase study_id slug.'
    );
  }
  const study_id = p.study_id.trim();

  if (opts.hasSuitesGroup) {
    throw new ActionRefused(
      'Study-bound launches run a single locked suite (omit multi-suite suites[])',
      400,
      'Launch the study against its single locked claims_matrix.suite_name.'
    );
  }

  let study_revision: number | undefined;
  if (p.study_revision !== undefined) {
    if (typeof p.study_revision !== 'number' || !Number.isInteger(p.study_revision) || p.study_revision < 1) {
      throw new ActionRefused(
        `Invalid study_revision ${JSON.stringify(p.study_revision)} (must be a positive integer)`,
        400,
        'Pass the locked study revision_num as a positive integer.'
      );
    }
    study_revision = p.study_revision;
  }

  const parseDigestField = (raw: unknown, label: string): string | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || !KNOWN_ANSWER_SUITE_DIGEST_RE.test(raw.trim().toLowerCase())) {
      throw new ActionRefused(
        `Invalid ${label} ${JSON.stringify(raw)} (must be 64 lowercase hex characters)`,
        400,
        `Provide a valid 64-hex SHA-256 for ${label}.`
      );
    }
    return raw.trim().toLowerCase();
  };

  const value_card_digest = parseDigestField(p.value_card_digest, 'value_card_digest');
  const study_lock_digest = parseDigestField(p.study_lock_digest, 'study_lock_digest');
  const study_suite_digest = opts.allowRunKindAndSuiteDigest
    ? parseDigestField(p.study_suite_digest, 'study_suite_digest')
    : undefined;

  let study_run_kind: StudyRunKind | undefined;
  if (opts.allowRunKindAndSuiteDigest) {
    if (p.study_run_kind !== undefined) {
      if (
        typeof p.study_run_kind !== 'string' ||
        !(ALLOWED_STUDY_RUN_KINDS as readonly string[]).includes(p.study_run_kind)
      ) {
        throw new ActionRefused(
          `Invalid study_run_kind ${JSON.stringify(p.study_run_kind)} (allowed: ${ALLOWED_STUDY_RUN_KINDS.join(', ')})`,
          400,
          'Set study_run_kind to "calibration" or "measurement".'
        );
      }
      study_run_kind = p.study_run_kind as StudyRunKind;
    }
    if (opts.calibrationMode && study_run_kind === 'measurement') {
      throw new ActionRefused(
        'calibration_mode: true cannot be combined with study_run_kind: "measurement"',
        400,
        'Use study_run_kind: "calibration" for Step 8 calibration runs.'
      );
    }
    if (study_run_kind === 'calibration' && !opts.calibrationMode) {
      throw new ActionRefused(
        'study_run_kind: "calibration" requires calibration_mode: true',
        400,
        'Set calibration_mode: true so the non-circular calibration arm roster is enforced.'
      );
    }
    study_run_kind = opts.calibrationMode ? 'calibration' : (study_run_kind ?? 'measurement');
  }

  return {
    study_id,
    ...(study_revision !== undefined ? { study_revision } : {}),
    ...(value_card_digest !== undefined ? { value_card_digest } : {}),
    ...(study_lock_digest !== undefined ? { study_lock_digest } : {}),
    ...(study_suite_digest !== undefined ? { study_suite_digest } : {}),
    ...(study_run_kind !== undefined ? { study_run_kind } : {}),
  };
}

function canonicalizeArmForStudyCompare(arm: EvalArmSpec | StudyArmDraft): Record<string, unknown> {
  const normCsv = (s?: string): string | undefined => {
    if (typeof s !== 'string' || !s.trim()) return undefined;
    return s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .sort()
      .join(',');
  };
  const normStr = (s?: string): string | undefined => (typeof s === 'string' && s.trim() ? s.trim() : undefined);
  const out: Record<string, unknown> = { name: arm.name.trim() };
  const agent = normStr(arm.agent);
  if (agent) out.agent = agent;
  const model = normStr(arm.model);
  if (model) out.model = model;
  const skills = normCsv(arm.skills);
  if (skills) out.skills = skills;
  const mcp = normCsv(arm.mcp_servers);
  if (mcp) out.mcp_servers = mcp;
  if (arm.runtime_image !== undefined) out.runtime_image = arm.runtime_image;
  if (arm.sdk_package !== undefined) out.sdk_package = arm.sdk_package;
  if (arm.mcp_tools !== undefined) out.mcp_tools = arm.mcp_tools;
  if (arm.reader_pair !== undefined) out.reader_pair = arm.reader_pair;
  const variant = normStr(arm.variant);
  if (variant) out.variant = variant;
  const subagents = normStr(arm.subagents_dir);
  if (subagents) out.subagents_dir = subagents;
  const instr = normStr(arm.instructions_file);
  if (instr) out.instructions_file = instr;
  const dropins = normStr(arm.claude_dropins_dir);
  if (dropins) out.claude_dropins_dir = dropins;
  const argvJson = normStr(arm.command_argv_json);
  if (argvJson) out.command_argv_json = argvJson;
  const reqs = normStr(arm.command_setup_requirements);
  if (reqs) out.command_setup_requirements = reqs;
  const wheelhouse = normStr(arm.command_pip_find_links);
  if (wheelhouse) out.command_pip_find_links = wheelhouse;
  const cfgDir = normStr(arm.command_config_dir);
  if (cfgDir) out.command_config_dir = cfgDir;
  if (Array.isArray(arm.command_env_allowlist) && arm.command_env_allowlist.length > 0) {
    out.command_env_allowlist = [...arm.command_env_allowlist].map((x) => x.trim()).sort();
  }
  return out;
}

function recomputeStudyDigestsFromRow(row: {
  value_card: StudyValueCard;
  value_card_digest: string;
  metrics: StudyMetricTemplateSpec[];
  claims_matrix: StudyClaimsMatrix;
  environment: StudyEnvironmentSpec;
  arms_plan: StudyArmsPlan;
}): { value_card_digest: string; study_lock_digest: string } {
  const value_card_digest = createHash('sha256').update(canonicalJsonStringify(row.value_card), 'utf8').digest('hex');
  const lockPayload = {
    value_card_digest,
    metrics_json: canonicalJsonStringify(row.metrics),
    claims_matrix_json: canonicalJsonStringify(row.claims_matrix),
    environment_json: canonicalJsonStringify(row.environment),
    arms_plan_json: canonicalJsonStringify(row.arms_plan),
  };
  const study_lock_digest = createHash('sha256').update(canonicalJsonStringify(lockPayload), 'utf8').digest('hex');
  return { value_card_digest, study_lock_digest };
}

export interface StudyEvidence {
  installed: (
    matrix: StudyClaimsMatrix,
    ontology: boolean,
    metrics: StudyMetricTemplateSpec[],
    executables?: readonly string[]
  ) => Promise<{ inputs: string; release: string; suiteDigest: string } | undefined>;
  history: (id: string) => Promise<
    StudioLaunchHistory & {
      knownAnswerSyntheticNames?: true;
      knownAnswerRestrictedSandbox?: true;
      knownAnswerControlledQuery?: true;
    }
  >;
}

type ReaderPolicy = Pick<ReaderReview, 'allowSyntheticNames' | 'restrictedSandbox' | 'controlledQuery'>;
export type ReaderCheck = ReaderPolicy & { pair: string; retryAfter?: string };

export async function resolveAndVerifyStudyBindingObo(opts: {
  installation?: StudioInstallation;
  evidence?: StudyEvidence;
  readers?: { env: ReaderEnv; read?: ReaderSource; user: string };
  oboRunSql: SqlRunner;
  catalog: string;
  mode: 'eval' | 'known_answer';
  suite: string;
  study_id: string;
  study_revision?: number;
  value_card_digest?: string;
  study_lock_digest?: string;
  study_suite_digest?: string;
  study_run_kind: StudyRunKind;
  evalParams?: Pick<
    LaunchEvalRunInput,
    | 'job_key'
    | 'attempts'
    | 'n_concurrent'
    | 'model'
    | 'arms'
    | 'calibration_mode'
    | 'shipped_components'
    | 'skills'
    | 'mcp_servers'
    | 'variant'
    | 'subagents_dir'
    | 'reasoning_effort'
    | 'pre_registered_claim'
  >;
  expectedBinding?: StudyLaunchBinding;
}): Promise<ReaderPolicy & { binding: StudyLaunchBinding; readerCheck?: ReaderCheck }> {
  if (!PLAIN_CATALOG_RE.test(opts.catalog)) {
    throw new ActionRefused('Invalid catalog name for study binding lookup', 500, 'Check CAP_CATALOG configuration.');
  }
  const driftCode = opts.expectedBinding ? 'STUDY_PLAN_DRIFT' : undefined;
  const specsTable = `${opts.catalog}.${STUDY_SPECS_TABLE}`;
  let specRows: string[][];
  try {
    specRows = await opts.oboRunSql(
      [
        'SELECT revision_num, status, value_card_json, value_card_digest,',
        '       metrics_json, claims_matrix_json, environment_json,',
        '       arms_plan_json, study_lock_digest, purpose_brief_json, owner_user, study_locked_by',
        'FROM IDENTIFIER(:tbl)',
        'WHERE study_id = :study_id',
        'ORDER BY revision_num DESC, created_at DESC',
        'LIMIT 2',
      ].join('\n'),
      { tbl: specsTable, study_id: opts.study_id }
    );
  } catch (e) {
    throw new ActionRefused(
      `Failed to read ${specsTable} for study ${JSON.stringify(opts.study_id)}: ${errorMessage(e)}`,
      502,
      'Ensure you hold SELECT on cap_evals.study_specs_v1 and retry.'
    );
  }

  if (specRows.length === 0) {
    throw new ActionRefused(
      `Study ${JSON.stringify(opts.study_id)} not found in ${specsTable}`,
      opts.expectedBinding ? 409 : 404,
      'Create and seal the study in Value Study Studio before launching.',
      driftCode
    );
  }
  if (specRows.length > 1 && String(specRows[0][0] ?? '').trim() === String(specRows[1][0] ?? '').trim()) {
    throw new ActionRefused(
      `Ambiguous latest study revision for study ${JSON.stringify(opts.study_id)} (duplicate revision_num ${String(specRows[0][0] ?? '').trim()}).`,
      409,
      'Resolve duplicate latest revision rows in cap_evals.study_specs_v1 before launching.',
      driftCode
    );
  }
  const [
    revRaw,
    statusRaw,
    valueCardJsonRaw,
    storedCardRaw,
    metricsJsonRaw,
    claimsMatrixJsonRaw,
    environmentJsonRaw,
    armsPlanJsonRaw,
    storedLockRaw,
    purposeRaw,
    owner,
    sealer,
  ] = specRows[0];
  const revNum = Number(revRaw);
  const status = typeof statusRaw === 'string' ? statusRaw.trim() : '';
  const storedCardDigest = typeof storedCardRaw === 'string' ? storedCardRaw.trim().toLowerCase() : '';
  const storedLockDigest = typeof storedLockRaw === 'string' ? storedLockRaw.trim().toLowerCase() : '';

  if (
    !Number.isInteger(revNum) ||
    revNum < 1 ||
    !SEALED_STUDY_STATUSES.has(status) ||
    !KNOWN_ANSWER_SUITE_DIGEST_RE.test(storedCardDigest) ||
    !KNOWN_ANSWER_SUITE_DIGEST_RE.test(storedLockDigest)
  ) {
    throw new ActionRefused(
      `Study ${JSON.stringify(opts.study_id)} rev ${revNum || '?'} (status=${JSON.stringify(status)}) is not sealed with both value_card_digest and study_lock_digest`,
      409,
      'Seal Lock 1 (Step 3) and Lock 2 (Step 7) in Value Study Studio before launching.',
      driftCode
    );
  }

  let valueCard: StudyValueCard;
  let metrics: StudyMetricTemplateSpec[];
  let claimsMatrix: StudyClaimsMatrix;
  let environment: StudyEnvironmentSpec;
  let armsPlan: StudyArmsPlan;
  let purpose: import('../../shared/study-types').StudyPurposeBrief | null;
  try {
    purpose = purposeRaw ? (JSON.parse(purposeRaw) as typeof purpose) : null;
    valueCard = JSON.parse(String(valueCardJsonRaw ?? '')) as StudyValueCard;
    metrics = JSON.parse(String(metricsJsonRaw ?? '')) as StudyMetricTemplateSpec[];
    claimsMatrix = JSON.parse(String(claimsMatrixJsonRaw ?? '')) as StudyClaimsMatrix;
    environment = JSON.parse(String(environmentJsonRaw ?? '')) as StudyEnvironmentSpec;
    armsPlan = JSON.parse(String(armsPlanJsonRaw ?? '')) as StudyArmsPlan;
  } catch {
    throw new ActionRefused(
      `Study ${JSON.stringify(opts.study_id)} rev ${revNum} has missing or corrupted locked spec JSON`,
      409,
      'Inspect the study_specs_v1 row and re-seal a valid study revision.',
      driftCode
    );
  }

  const recomputed = recomputeStudyDigestsFromRow({
    value_card: valueCard,
    value_card_digest: storedCardDigest,
    metrics,
    claims_matrix: claimsMatrix,
    environment,
    arms_plan: armsPlan,
  });
  if (recomputed.value_card_digest !== storedCardDigest || recomputed.study_lock_digest !== storedLockDigest) {
    throw new ActionRefused(
      `Study ${JSON.stringify(opts.study_id)} rev ${revNum} failed server-side digest integrity verification`,
      409,
      'Re-seal the study in Value Study Studio; stored digests do not match locked spec JSON.',
      driftCode
    );
  }

  if (opts.study_revision !== undefined && opts.study_revision !== revNum) {
    throw new ActionRefused(
      `Study revision mismatch for ${JSON.stringify(opts.study_id)}: requested rev ${opts.study_revision}, latest sealed rev is ${revNum}`,
      409,
      'Reload the latest sealed study revision and prepare the launch again.',
      driftCode
    );
  }
  if (opts.value_card_digest !== undefined && opts.value_card_digest !== storedCardDigest) {
    throw new ActionRefused(
      `value_card_digest mismatch for study ${JSON.stringify(opts.study_id)} rev ${revNum}`,
      409,
      'Reload the study and prepare the launch again against the current sealed digests.',
      driftCode
    );
  }
  if (opts.study_lock_digest !== undefined && opts.study_lock_digest !== storedLockDigest) {
    throw new ActionRefused(
      `study_lock_digest mismatch for study ${JSON.stringify(opts.study_id)} rev ${revNum}`,
      409,
      'Reload the study and prepare the launch again against the current sealed digests.',
      driftCode
    );
  }

  const lockedSuiteRaw = typeof claimsMatrix?.suite_name === 'string' ? claimsMatrix.suite_name.trim() : '';
  if (!lockedSuiteRaw) {
    throw new ActionRefused(
      `Study ${JSON.stringify(opts.study_id)} rev ${revNum} has no locked claims_matrix.suite_name`,
      400,
      'Set claims_matrix.suite_name and re-seal the study before launching.'
    );
  }
  const lockedSuite = validateSuitePath(lockedSuiteRaw);
  if (lockedSuite !== opts.suite) {
    throw new ActionRefused(
      `Suite mismatch for study ${JSON.stringify(opts.study_id)} rev ${revNum}: locked suite is ${JSON.stringify(lockedSuite)}, requested ${JSON.stringify(opts.suite)}`,
      409,
      'Launch against the exact suite locked in claims_matrix.suite_name.',
      driftCode
    );
  }

  // Revalidate the stored JSON as well as the submission. A digest alone
  // cannot establish that a plan is executable in this kit or environment.
  if (armsPlan?.ontology_domain !== undefined && !Array.isArray(armsPlan.arms))
    throw new ActionRefused(
      'The saved Ontology setup is incomplete.',
      409,
      'Review and seal the study setup again.',
      driftCode
    );
  if (Array.isArray(armsPlan?.arms) || armsPlan?.reasoning_effort !== undefined) {
    const pinError = studioArmPinError(armsPlan, opts.catalog);
    if (pinError || (armsPlan.arms.some(hasStudioArmPins) && !defaultStudioEnvironment(environment)))
      throw new ActionRefused(
        pinError ?? 'Isolated candidates require the default Ubuntu task environment.',
        409,
        'Review and seal the study setup again.',
        driftCode
      );
  }
  const pilot = claimsMatrix.measurement_mode === 'pilot';
  const protectedStudy = protectedQuestions(claimsMatrix);
  let readerCheck: ReaderCheck | undefined;
  let allowSyntheticNames: true | undefined;
  let restrictedSandbox: true | undefined;
  let controlledQuery: true | undefined;
  let preflight: ReaderReview['preflight'];
  if (protectedStudy || purpose?.execution?.kind === 'data' || armsPlan?.arms?.[0]?.reader_pair !== undefined) {
    const access = opts.readers;
    const pair = armsPlan?.arms?.[0]?.reader_pair;
    const refused = () =>
      new ActionRefused(
        'This comparison needs a current, unused reader approval from the study owner.',
        409,
        'Open the saved study, review the two readers and approve temporary access before preparing a launch.',
        driftCode
      );
    if (
      !access?.read ||
      access.user !== owner ||
      owner !== sealer ||
      access.env.catalog !== opts.catalog ||
      purpose?.execution?.kind !== 'data' ||
      !pair ||
      (protectedStudy && !pilot)
    )
      throw refused();
    const study = {
      study_id: opts.study_id,
      revision_num: revNum,
      owner_user: owner,
      study_lock_digest: storedLockDigest,
      value_card: valueCard,
      purpose_brief: purpose,
      claims_matrix: claimsMatrix,
      arms_plan: armsPlan,
    };
    const review = await reviewReaders(access.env, study, access.read);
    if (metastoreBlocked(review))
      throw new ActionRefused(
        readerDiagnosis.metastore,
        409,
        protectedStudy
          ? 'Reuse the question design in a new study and request fresh registration with --prepare-readers.'
          : 'Keep this launch on hold until isolation is verified.',
        driftCode
      );
    if (review.state !== 'approved') throw refused();
    if (protectedStudy) {
      allowSyntheticNames = review.allowSyntheticNames;
      restrictedSandbox = review.restrictedSandbox;
      controlledQuery = review.controlledQuery;
      if (
        !review.protectedGrading ||
        !(await hasReaderApproval(
          access.env,
          study,
          pair,
          opts.oboRunSql,
          allowSyntheticNames,
          restrictedSandbox,
          controlledQuery
        ).catch(() => false))
      )
        throw refused();
      preflight = review.preflight;
      if (opts.mode === 'known_answer') readerCheck = { pair, allowSyntheticNames, restrictedSandbox, controlledQuery };
    }
  }
  if (claimsMatrix.measurement_mode !== undefined && !pilot) throw studyInstallationRefusal();
  if (
    pilot &&
    (!opts.installation ||
      !opts.evidence ||
      !claimsMatrix.sealed_suite_digest ||
      !pilotEligible(valueCard, armsPlan, claimsMatrix) ||
      (purpose?.execution?.kind === 'data') !== protectedStudy ||
      (opts.mode === 'eval' &&
        (!opts.evalParams || opts.evalParams.calibration_mode || opts.study_run_kind !== 'measurement')))
  )
    throw new ActionRefused(
      'This first readout requires the verified benchmark and its exact setup.',
      409,
      'Open the sealed study in Studio. Full confirmation needs a separate study.',
      driftCode
    );
  let pilotRun: string | undefined;
  let resolvedSuiteDigest: string | undefined = opts.study_suite_digest;

  if (opts.mode === 'eval' && opts.evalParams) {
    if (armsPlan.job_key !== opts.evalParams.job_key) {
      throw new ActionRefused(
        `job_key mismatch for study ${JSON.stringify(opts.study_id)} rev ${revNum}: locked ${JSON.stringify(armsPlan.job_key)}, requested ${JSON.stringify(opts.evalParams.job_key)}`,
        409,
        'Launch using the harness job_key locked in Step 7 arms_plan.',
        driftCode
      );
    }

    // Calibration and measurement share the same current setup, including omitted Job defaults.
    const lockedVariant = armsPlan.shipped_components === 'none' ? EXPLICIT_COMPONENTS.variant : undefined;
    if (
      armsPlan.shipped_components !== opts.evalParams.shipped_components ||
      opts.evalParams.variant !== lockedVariant
    ) {
      throw new ActionRefused(
        'Changed study plan: shipped_components or variant does not match the sealed arms_plan.',
        409,
        'Launch with the component setting locked in Step 7.',
        driftCode
      );
    }

    const lockedCurrentModel =
      typeof armsPlan.current_model === 'string' ? armsPlan.current_model.trim() || undefined : undefined;
    if (opts.evalParams.model !== lockedCurrentModel) {
      throw new ActionRefused(
        `Changed study plan: current model (${JSON.stringify(opts.evalParams.model ?? null)}) does not match locked arms_plan.current_model (${JSON.stringify(lockedCurrentModel ?? null)})`,
        409,
        'Use the model locked in Step 7 or omit it if the study uses the Job default.',
        driftCode
      );
    }
    if (opts.evalParams.reasoning_effort !== armsPlan.reasoning_effort || studioEffortError(opts.evalParams)) {
      throw new ActionRefused(
        'Changed study plan: reasoning_effort must match the sealed arms_plan and apply only to Codex.',
        409,
        'Use the reasoning effort locked in Step 7 or omit it if the study uses the Job default.',
        driftCode
      );
    }
    for (const key of ['skills', 'mcp_servers', 'subagents_dir', 'pre_registered_claim'] as const) {
      if (opts.evalParams[key] !== undefined) {
        throw new ActionRefused(
          `Changed study plan: top-level ${key} is not part of the sealed arms_plan.`,
          409,
          `Omit ${key} and launch the setup locked in Step 7.`,
          driftCode
        );
      }
    }

    if (opts.study_run_kind === 'measurement') {
      if (opts.evalParams.attempts !== armsPlan.attempts) {
        throw new ActionRefused(
          `Changed study plan: attempts (${opts.evalParams.attempts}) does not match locked arms_plan.attempts (${armsPlan.attempts}) for study ${JSON.stringify(opts.study_id)} rev ${revNum}`,
          409,
          'Launch with the exact attempts locked in Step 7, or re-seal and re-calibrate the study.',
          driftCode
        );
      }
      if (typeof armsPlan.n_concurrent === 'number' && opts.evalParams.n_concurrent !== armsPlan.n_concurrent) {
        throw new ActionRefused(
          `Changed study plan: n_concurrent (${opts.evalParams.n_concurrent}) does not match locked arms_plan.n_concurrent (${armsPlan.n_concurrent}) for study ${JSON.stringify(opts.study_id)} rev ${revNum}`,
          409,
          'Launch with the exact n_concurrent locked in Step 7, or re-seal and re-calibrate the study.',
          driftCode
        );
      }

      if (armsPlan.baseline_only || !armsPlan.arms?.length) {
        const modeError = studyModeError(valueCard, armsPlan);
        if (modeError || !armsPlan.baseline_only) {
          throw new ActionRefused(
            modeError ?? 'Baseline run differs from the locked current configuration.',
            409,
            'Use the exact locked baseline plan without candidate settings.',
            driftCode
          );
        }
      }
      const lockedCandArms = (Array.isArray(armsPlan.arms) ? armsPlan.arms : [])
        .filter((a) => a && typeof a.name === 'string' && a.name.trim() !== 'current')
        .map(canonicalizeArmForStudyCompare)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
      const reqCandArms = opts.evalParams.arms
        .map(canonicalizeArmForStudyCompare)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
      if (canonicalJsonStringify(lockedCandArms) !== canonicalJsonStringify(reqCandArms)) {
        throw new ActionRefused(
          `Changed study plan: launch candidate arms do not match locked arms_plan for study ${JSON.stringify(opts.study_id)} rev ${revNum}`,
          409,
          'Launch the exact candidate arms locked in Step 7, or re-seal and re-calibrate the study.',
          driftCode
        );
      }

      // G4: Step 9 measurement launches require a verified Step 8 calibration receipt matching the current sealed digests.
      const calTable = `${opts.catalog}.${STUDY_CALIBRATION_TABLE}`;
      let calRows: string[][];
      try {
        calRows = await opts.oboRunSql(
          [
            'SELECT calibration_id, suite_digest, overall_trust_status, recorded_at',
            ...(pilot
              ? [
                  ', CAST(known_answer_job_run_id AS STRING), CAST(known_answer_fp_upper_bound AS STRING),',
                  'CAST(known_answer_reference_pass AS STRING), CAST(known_answer_nop_pass AS STRING),',
                  'gate_cal_run_id, aa_verdict, known_bad_verdict, known_good_verdict',
                ]
              : []),
            'FROM IDENTIFIER(:tbl)',
            'WHERE study_id = :study_id',
            '  AND value_card_digest = :value_card_digest',
            '  AND study_lock_digest = :study_lock_digest',
            'ORDER BY recorded_at DESC',
            'LIMIT 2',
          ].join('\n'),
          {
            tbl: calTable,
            study_id: opts.study_id,
            value_card_digest: storedCardDigest,
            study_lock_digest: storedLockDigest,
          }
        );
      } catch (e) {
        throw new ActionRefused(
          `Failed to read ${calTable} for study ${JSON.stringify(opts.study_id)}: ${errorMessage(e)}`,
          502,
          'Ensure you hold SELECT on cap_evals.study_calibration_v1 and retry.'
        );
      }
      if (calRows.length === 0) {
        throw new ActionRefused(
          `Step 8 calibration receipt required for study ${JSON.stringify(opts.study_id)} rev ${revNum} on current sealed digests before launching Step 9 measurement arms`,
          409,
          'Run Step 8 calibration (calibration_mode: true) for the current sealed study digests first.',
          driftCode
        );
      }
      const latest = selectLatestCalibrationReceipt(
        calRows.map(([calibration_id, suite_digest, overall_trust_status, recorded_at, ...proof]) => ({
          proof,
          calibration_id,
          suite_digest,
          overall_trust_status,
          recorded_at,
        }))
      );
      if (!latest) {
        throw new ActionRefused(
          `Step 8 needs a current, unambiguous passing or warning calibration receipt for study ${JSON.stringify(opts.study_id)} rev ${revNum} (tied or missing recorded_at).`,
          409,
          'Record a new unambiguous Step 8 calibration receipt before launching Step 9.',
          driftCode
        );
      }
      const { calibration_id: calId, suite_digest: calSuiteDigest, overall_trust_status: trustStatus } = latest;
      if (pilot) {
        pilotRun = pilotReceiptFromRow(latest.proof, calId, calSuiteDigest);
        if (!pilotRun || trustStatus !== 'warn' || calSuiteDigest !== claimsMatrix.sealed_suite_digest)
          throw new ActionRefused(
            'The grader evidence is incomplete or belongs to another plan.',
            409,
            'Review the latest known-answer check for this exact first readout.',
            driftCode
          );
      } else if (calId.startsWith('pilot-')) {
        throw new ActionRefused(
          'First-readout evidence cannot authorize full confirmation.',
          409,
          'Check the current study.',
          driftCode
        );
      }
      const issue = calibrationIssue(latest);
      if (issue === 'trust') {
        throw new ActionRefused(
          `Step 8 calibration receipt ${JSON.stringify(calId)} for study ${JSON.stringify(opts.study_id)} has overall_trust_status=${JSON.stringify(trustStatus)}; pass or warn required`,
          409,
          'Resolve the Step 8 trust-check blocker and obtain a passing or warning calibration receipt.',
          driftCode
        );
      }
      if (issue === 'suite_digest') {
        throw new ActionRefused(
          `Step 8 calibration receipt ${JSON.stringify(calId)} is missing a valid 64-hex suite_digest`,
          409,
          'Re-run Step 8 calibration to produce a valid suite_digest receipt.',
          driftCode
        );
      }
      if (opts.study_suite_digest !== undefined && opts.study_suite_digest !== calSuiteDigest) {
        throw new ActionRefused(
          `study_suite_digest mismatch for study ${JSON.stringify(opts.study_id)}: requested ${opts.study_suite_digest.slice(0, 12)}, calibrated suite_digest is ${calSuiteDigest.slice(0, 12)}`,
          409,
          'Re-calibrate the edited suite before launching Step 9 measurement arms.',
          driftCode
        );
      }
      resolvedSuiteDigest = calSuiteDigest;
    }
  }

  // A suite path can be reused. Verify the sealed scoring contract and
  // matching proofs in the current input tree on both sides of review.
  if (lockedSuite.startsWith('envs/') && (opts.installation || claimsMatrix.sealed_suite_digest !== undefined)) {
    if (!opts.evidence || (opts.installation && opts.installation.task_count !== claimsMatrix.rows.length))
      throw studyInstallationRefusal();
    let live;
    try {
      live = await opts.evidence.installed(
        claimsMatrix,
        Boolean(armsPlan.arms[0]?.mcp_tools),
        metrics,
        environment.allowed_cli_executables
      );
    } catch (error) {
      throw studyInstallationRefusal(error);
    }
    if (
      !live ||
      !KNOWN_ANSWER_SUITE_DIGEST_RE.test(live.suiteDigest) ||
      (opts.installation &&
        (opts.installation.installed_inputs_digest !== live.inputs ||
          opts.installation.installed_release !== live.release)) ||
      (claimsMatrix.sealed_suite_digest !== undefined && claimsMatrix.sealed_suite_digest !== live.suiteDigest) ||
      (resolvedSuiteDigest !== undefined && resolvedSuiteDigest !== live.suiteDigest)
    )
      throw studyInstallationRefusal();
    if (
      readerCheck ||
      (opts.mode === 'eval' && (pilot || opts.study_run_kind === 'calibration') && opts.installation)
    ) {
      const history = await opts.evidence.history(opts.study_id).catch(() => undefined);
      if (
        !history ||
        history.studyId !== opts.study_id ||
        history.revision !== revNum ||
        history.studyLockDigest !== storedLockDigest ||
        history.valueCardDigest !== storedCardDigest
      )
        throw studyInstallationRefusal();
      const known = history.launches.find((r) => r.kind === 'known_answer');
      if (
        known &&
        (history.knownAnswerSyntheticNames !== allowSyntheticNames ||
          history.knownAnswerRestrictedSandbox !== restrictedSandbox ||
          history.knownAnswerControlledQuery !== controlledQuery)
      )
        throw new ActionRefused(
          'The previous check used a different reader policy.',
          409,
          'Review the approved readers and the check for this study.',
          driftCode
        );
      if (readerCheck) {
        // An empty history and no controller record are both required for a
        // first launch. Only a terminal failure with matching cleanup can retry.
        if (history.launches.length || preflight) {
          if (
            history.launches.length !== 1 ||
            known?.status !== 'failed' ||
            !known.runId ||
            preflight?.run !== known.runId ||
            !(
              (preflight.state === 'blocked' && preflight.issue !== 'cleanup') ||
              (preflight.state === 'released' && !preflight.issue)
            )
          )
            throw new ActionRefused(
              'A new reader check requires a failed known-answer run and confirmed cleanup.',
              409,
              'Refresh the run and access review. If a finished check has no access record, have an admin verify cleanup, then reuse the setup under a new study ID.',
              driftCode
            );
          readerCheck.retryAfter = known.runId;
        }
      } else if (
        protectedStudy &&
        (preflight?.state !== 'released' ||
          preflight.issue ||
          (restrictedSandbox && preflight.visibility !== 'hidden') ||
          preflight.run !== known?.runId ||
          preflight.run !== pilotRun)
      ) {
        throw new ActionRefused(
          'Reader and grader access has not been verified and released for this exact known-answer run.',
          409,
          'Review the reader check and cleanup status before starting measurement.',
          driftCode
        );
      } else if (
        history.launches.length !== 1 ||
        !known?.runId ||
        known.status !== 'succeeded' ||
        (pilot &&
          (known.runId !== pilotRun || (ontologyAccessScope(armsPlan) && known.access?.state !== 'verified'))) ||
        graderBlocker(known.grader, claimsMatrix.rows.length, live.suiteDigest)
      ) {
        throw new ActionRefused(
          'The completed known-answer check is missing, incomplete or for a different version of the benchmark.',
          409,
          'Check the latest known-answer report. If the tasks changed, reuse the setup in a new study and verify them again.',
          'STUDY_PLAN_DRIFT'
        );
      }
    }
    resolvedSuiteDigest = live.suiteDigest;
  }
  const access = ontologyAccessScope(armsPlan);
  const resolved: StudyLaunchBinding = {
    ...(pilot && { measurement_mode: 'pilot' as const }),
    ...(access && { ontology_access: access }),
    study_id: opts.study_id,
    study_revision: revNum,
    value_card_digest: storedCardDigest,
    study_lock_digest: storedLockDigest,
    ...(resolvedSuiteDigest !== undefined ? { study_suite_digest: resolvedSuiteDigest } : {}),
    study_run_kind: opts.study_run_kind,
  };

  if (opts.expectedBinding) {
    const exp = opts.expectedBinding;
    if (
      exp.study_id !== resolved.study_id ||
      exp.study_revision !== resolved.study_revision ||
      exp.value_card_digest !== resolved.value_card_digest ||
      exp.study_lock_digest !== resolved.study_lock_digest ||
      exp.study_suite_digest !== resolved.study_suite_digest ||
      exp.ontology_access !== resolved.ontology_access ||
      exp.measurement_mode !== resolved.measurement_mode ||
      exp.study_run_kind !== resolved.study_run_kind
    ) {
      throw new ActionRefused(
        `STUDY_PLAN_DRIFT: study binding drifted between prepare and confirm for study ${JSON.stringify(opts.study_id)} (prepared rev ${exp.study_revision}, current sealed rev ${resolved.study_revision})`,
        409,
        'Prepare the study launch again against the latest sealed revision.',
        'STUDY_PLAN_DRIFT'
      );
    }
  }

  return { binding: resolved, readerCheck, allowSyntheticNames, restrictedSandbox, controlledQuery };
}

/**
 * Enforces the non-circular Step 8 calibration arm roster (Studio P4-1):
 * - ONLY `aa-null`, `known-bad`, and optional `known-good-oracle-hint` are allowed (ZERO study arms).
 * - BOTH `aa-null` and `known-bad` are required.
 * - `aa-null` must NOT override `model`, `skills`, or `mcp_servers` relative to `current`
 *   (stays byte-identical to `current` aside from its non-baseline `variant`, e.g. `cal:aa-null`).
 */
export function validateCalibrationArms(arms: ReadonlyArray<EvalArmSpec>): void {
  if (arms.some(hasStudioArmPins))
    throw new ActionRefused('Calibration cannot include study setup pins.', 400, 'Use only the calibration controls.');
  if (arms.length < 2 || arms.length > MAX_EVAL_CANDIDATE_ARMS) {
    throw new ActionRefused(
      'Calibration launch requires aa-null and known-bad (plus optional known-good-oracle-hint)',
      400,
      'Use buildCalibrationArmsPreset with aa-null and known-bad (and zero study arms).'
    );
  }
  const byName = new Map<string, EvalArmSpec>();
  for (const arm of arms) {
    if (!CALIBRATION_ARM_SET.has(arm.name)) {
      throw new ActionRefused(
        `Calibration launches cannot include study arm ${JSON.stringify(arm.name)} (allowed: ${ALLOWED_CALIBRATION_ARM_NAMES.join(', ')})`,
        400,
        'Remove all study candidate arms from calibration runs; run calibration separately.'
      );
    }
    byName.set(arm.name, arm);
  }
  const aaNull = byName.get('aa-null');
  if (!aaNull) {
    throw new ActionRefused(
      'Calibration launch requires the aa-null arm',
      400,
      'Include aa-null alongside known-bad in single-window calibration.'
    );
  }
  if (!byName.has('known-bad')) {
    throw new ActionRefused(
      'Calibration launch requires the known-bad arm',
      400,
      'Include known-bad alongside aa-null in single-window calibration.'
    );
  }
  if (
    aaNull.agent !== undefined ||
    aaNull.model !== undefined ||
    aaNull.skills !== undefined ||
    aaNull.mcp_servers !== undefined ||
    aaNull.subagents_dir !== undefined ||
    aaNull.instructions_file !== undefined ||
    aaNull.claude_dropins_dir !== undefined ||
    aaNull.command_argv_json !== undefined ||
    aaNull.command_setup_requirements !== undefined ||
    aaNull.command_pip_find_links !== undefined ||
    aaNull.command_config_dir !== undefined ||
    aaNull.command_env_allowlist !== undefined
  ) {
    throw new ActionRefused(
      'Calibration aa-null arm must not override agent, model, skills, mcp_servers, subagents_dir, instructions_file, claude_dropins_dir, or command_* (must stay identical to current)',
      400,
      'Leave all setup fields unset on aa-null (use only a non-baseline variant such as cal:aa-null).'
    );
  }
}

export interface CalibrationArmsPresetInput {
  knownBad: Omit<EvalArmSpec, 'name'>;
  knownGoodOracleHint?: Omit<EvalArmSpec, 'name'>;
}

/**
 * Builds the closed single-window Step 8 calibration candidate-arm preset (`aa-null`, `known-bad`,
 * and optional `known-good-oracle-hint`, strictly zero study arms) compatible with `cap_harbor.arms.parse`.
 */
export function buildCalibrationArmsPreset(input: CalibrationArmsPresetInput): EvalArmSpec[] {
  if (hasStudioArmPins(input.knownBad) || hasStudioArmPins(input.knownGoodOracleHint))
    throw new ActionRefused('Calibration cannot include study setup pins.', 400, 'Use only the calibration controls.');
  const knownBadArm: EvalArmSpec = {
    name: 'known-bad',
    variant: input.knownBad.variant ?? 'cal:known-bad',
    ...(input.knownBad.model !== undefined ? { model: input.knownBad.model } : {}),
    ...(input.knownBad.skills !== undefined ? { skills: input.knownBad.skills } : {}),
    ...(input.knownBad.mcp_servers !== undefined ? { mcp_servers: input.knownBad.mcp_servers } : {}),
    ...(input.knownBad.subagents_dir !== undefined ? { subagents_dir: input.knownBad.subagents_dir } : {}),
    ...(input.knownBad.instructions_file !== undefined ? { instructions_file: input.knownBad.instructions_file } : {}),
  };
  const arms: EvalArmSpec[] = [{ name: 'aa-null', variant: 'cal:aa-null' }, knownBadArm];
  if (input.knownGoodOracleHint) {
    arms.push({
      name: 'known-good-oracle-hint',
      variant: input.knownGoodOracleHint.variant ?? 'cal:known-good-oracle-hint',
      ...(input.knownGoodOracleHint.model !== undefined ? { model: input.knownGoodOracleHint.model } : {}),
      ...(input.knownGoodOracleHint.skills !== undefined ? { skills: input.knownGoodOracleHint.skills } : {}),
      ...(input.knownGoodOracleHint.mcp_servers !== undefined
        ? { mcp_servers: input.knownGoodOracleHint.mcp_servers }
        : {}),
      ...(input.knownGoodOracleHint.subagents_dir !== undefined
        ? { subagents_dir: input.knownGoodOracleHint.subagents_dir }
        : {}),
    });
  }
  validateCalibrationArms(arms);
  return arms;
}

export function validateKnownAnswerPrepareRequest(body: unknown): {
  action_name: 'launch_known_answer';
  params: LaunchKnownAnswerInput;
} {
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
  if (body.action_name !== 'launch_known_answer') {
    throw new ActionRefused(
      `Expected action_name "launch_known_answer", got ${JSON.stringify(body.action_name)}`,
      400,
      'Use an allowlisted app action.'
    );
  }
  if (!isObj(body.params)) {
    throw new ActionRefused('params must be a JSON object', 400, 'Provide typed launch_known_answer params.');
  }
  const p = body.params;
  rejectForbiddenKeys(p, 'params');
  for (const key of Object.keys(p)) {
    if (!ALLOWED_KNOWN_ANSWER_PARAM_KEYS.has(key)) {
      throw new ActionRefused(
        `Unknown parameter ${JSON.stringify(key)} for launch_known_answer`,
        400,
        'Provide only allowlisted launch_known_answer fields (job_key, suite, check_id, suite_digest, dry_run, reason).'
      );
    }
  }
  if (typeof p.job_key !== 'string' || !(ALLOWED_KNOWN_ANSWER_JOB_KEYS as readonly string[]).includes(p.job_key)) {
    throw new ActionRefused(
      `Invalid job_key ${JSON.stringify(p.job_key)} for launch_known_answer (allowed: ${ALLOWED_KNOWN_ANSWER_JOB_KEYS.join(', ')})`,
      400,
      'Set job_key to "cap_known_answer".'
    );
  }
  const suite = validateSuitePath(p.suite);

  let check_id: string | undefined;
  if (p.check_id !== undefined) {
    if (typeof p.check_id !== 'string' || !KNOWN_ANSWER_CHECK_ID_RE.test(p.check_id.trim())) {
      throw new ActionRefused(
        `Invalid check_id ${JSON.stringify(p.check_id)} (must match ${KNOWN_ANSWER_CHECK_ID_RE.source})`,
        400,
        'Use a lowercase alphanumeric slug for check_id.'
      );
    }
    check_id = p.check_id.trim();
  }

  let suite_digest: string | undefined;
  if (p.suite_digest !== undefined) {
    if (typeof p.suite_digest !== 'string' || !KNOWN_ANSWER_SUITE_DIGEST_RE.test(p.suite_digest.trim())) {
      throw new ActionRefused(
        `Invalid suite_digest ${JSON.stringify(p.suite_digest)} (must be 64 lowercase hex characters)`,
        400,
        'Provide a valid SHA-256 hex digest or omit suite_digest.'
      );
    }
    suite_digest = p.suite_digest.trim();
  }

  let dry_run: boolean | undefined;
  if (p.dry_run !== undefined) {
    if (typeof p.dry_run !== 'boolean') {
      throw new ActionRefused('dry_run must be a boolean', 400, 'Pass dry_run: true or false.');
    }
    dry_run = p.dry_run;
  }

  const studyFields = validateOptionalStudyParams(p, {
    allowRunKindAndSuiteDigest: false,
  });

  const reason = validateOptionalLabel(p.reason, 'reason');

  return {
    action_name: 'launch_known_answer',
    params: {
      job_key: p.job_key as KnownAnswerJobKey,
      suite,
      ...(check_id !== undefined ? { check_id } : {}),
      ...(suite_digest !== undefined ? { suite_digest } : {}),
      ...(dry_run !== undefined ? { dry_run } : {}),
      ...(studyFields.study_id !== undefined ? { study_id: studyFields.study_id } : {}),
      ...(studyFields.study_revision !== undefined ? { study_revision: studyFields.study_revision } : {}),
      ...(studyFields.value_card_digest !== undefined ? { value_card_digest: studyFields.value_card_digest } : {}),
      ...(studyFields.study_lock_digest !== undefined ? { study_lock_digest: studyFields.study_lock_digest } : {}),
      ...(reason !== undefined ? { reason } : {}),
    },
  };
}

/** Closed `jobs.yml` parameter builder for `cap_known_answer` (`cap-known-answer`). */
export function buildKnownAnswerJobParameters(params: LaunchKnownAnswerInput): Record<string, string> {
  const out: Record<string, string> = {
    suite: params.suite,
    dry_run: params.dry_run ? 'true' : 'false',
  };
  if (params.check_id !== undefined) out.check_id = params.check_id;
  if (params.suite_digest !== undefined) out.suite_digest = params.suite_digest;
  return out;
}

export function computeKnownAnswerParamsSha256(params: LaunchKnownAnswerInput, readerCheck?: ReaderCheck): string {
  const canonical = JSON.stringify({
    action_name: 'launch_known_answer',
    job_key: params.job_key,
    suite: params.suite,
    check_id: params.check_id ?? null,
    suite_digest: params.suite_digest ?? null,
    dry_run: params.dry_run ?? false,
    ...(params.study_id !== undefined ? { study_id: params.study_id } : {}),
    ...(params.study_revision !== undefined ? { study_revision: params.study_revision } : {}),
    ...(params.value_card_digest !== undefined ? { value_card_digest: params.value_card_digest } : {}),
    ...(params.study_lock_digest !== undefined ? { study_lock_digest: params.study_lock_digest } : {}),
    ...(readerCheck && {
      isolated_readers: readerCheck.pair,
      verify_before_launch: true,
      synthetic_names: readerCheck.allowSyntheticNames,
      restricted_sandbox: readerCheck.restrictedSandbox,
      controlled_query: readerCheck.controlledQuery,
      retry_after: readerCheck.retryAfter,
    }),
    estimated_cost_usd: 0,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function buildKnownAnswerParamsSummary(
  params: LaunchKnownAnswerInput,
  readerPair?: string,
  allowSyntheticNames?: true,
  restrictedSandbox?: true,
  controlledQuery?: true
): {
  summary: string;
  hasInvisibleUnicode: boolean;
} {
  const parts = [
    `job=${params.job_key}`,
    `suite=${params.suite}`,
    ...(params.check_id ? [`check_id=${params.check_id}`] : []),
    ...(params.suite_digest ? [`suite_digest=${params.suite_digest.slice(0, 12)}`] : []),
    ...(params.study_id ? [`study=${params.study_id}`] : []),
    ...(params.study_revision !== undefined ? [`study_rev=${params.study_revision}`] : []),
    ...(params.study_lock_digest ? [`study_lock=${params.study_lock_digest.slice(0, 12)}`] : []),
    ...(readerPair ? ['isolated_readers=' + readerPair, 'verify_before_launch=true'] : []),
    ...(allowSyntheticNames ? ['synthetic_names=true'] : []),
    ...(restrictedSandbox ? ['restricted_sandbox=true'] : []),
    ...(controlledQuery ? ['controlled_query=true'] : []),
    `dry_run=${params.dry_run ? 'true' : 'false'}`,
    'est_cost=$0.00',
  ];
  return {
    summary: parts.join(' '),
    hasInvisibleUnicode: Boolean(params.reason && hasInvisibleUnicode(params.reason)),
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
  if (params.shipped_components === 'none') Object.assign(base, EXPLICIT_COMPONENTS);
  else if (params.variant !== undefined) base.variant = params.variant;
  if (params.job_key === 'cap_harbor_regression' && params.subagents_dir !== undefined) {
    base.subagents_dir = params.subagents_dir;
  }

  if (params.arms.length > 0) {
    base.arms = JSON.stringify(params.arms);
  }
  if (params.job_key === 'cap_harbor_codex' && params.reasoning_effort !== undefined) {
    base.reasoning_effort = params.reasoning_effort;
  }
  if (params.pre_registered_claim !== undefined) {
    base.pre_registered_claim = params.pre_registered_claim;
  }
  if (params.study_id !== undefined) base.study_id = params.study_id;
  if (params.study_revision !== undefined) base.study_revision = String(params.study_revision);
  if (params.value_card_digest !== undefined) base.value_card_digest = params.value_card_digest;
  if (params.study_lock_digest !== undefined) base.study_lock_digest = params.study_lock_digest;
  if (params.study_suite_digest !== undefined) base.study_suite_digest = params.study_suite_digest;
  if (params.study_run_kind !== undefined) base.study_run_kind = params.study_run_kind;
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

export function computeParamsSha256(
  params: LaunchEvalRunInput,
  estimatedCostUsd: number | null,
  allowSyntheticNames?: true,
  restrictedSandbox?: true,
  controlledQuery?: true
): string {
  const canonical = JSON.stringify({
    job_key: params.job_key,
    suite: params.suite,
    ...(params.gateway_config_inputs ? { gateway_config_inputs: params.gateway_config_inputs } : {}),
    ...(params.suites ? { suites: params.suites } : {}),
    ...(params.pre_registered_claim ? { pre_registered_claim: params.pre_registered_claim } : {}),
    arms: params.arms,
    attempts: params.attempts,
    n_concurrent: params.n_concurrent,
    model: params.model ?? null,
    skills: params.skills ?? null,
    mcp_servers: params.mcp_servers ?? null,
    variant: params.variant ?? null,
    ...(params.shipped_components ? { shipped_components: params.shipped_components } : {}),
    ...(params.subagents_dir !== undefined ? { subagents_dir: params.subagents_dir } : {}),
    reasoning_effort: params.reasoning_effort ?? null,
    ...(params.calibration_mode ? { calibration_mode: true } : {}),
    ...(params.study_id !== undefined ? { study_id: params.study_id } : {}),
    ...(params.study_revision !== undefined ? { study_revision: params.study_revision } : {}),
    ...(params.value_card_digest !== undefined ? { value_card_digest: params.value_card_digest } : {}),
    ...(params.study_lock_digest !== undefined ? { study_lock_digest: params.study_lock_digest } : {}),
    ...(params.study_suite_digest !== undefined ? { study_suite_digest: params.study_suite_digest } : {}),
    ...(params.study_run_kind !== undefined ? { study_run_kind: params.study_run_kind } : {}),
    synthetic_names: allowSyntheticNames,
    restricted_sandbox: restrictedSandbox,
    controlled_query: controlledQuery,
    estimated_cost_usd: estimatedCostUsd,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// Structured fields ONLY in `params_summary` (written to `cap_obs.app_actions_v1` where `obs_readers` can read).
// Free-text `reason` and `target_part` are NEVER persisted in `params_summary`.
export function buildParamsSummary(
  params: LaunchEvalRunInput,
  estimatedCostUsd: number | null,
  allowSyntheticNames?: true,
  restrictedSandbox?: true,
  controlledQuery?: true
): {
  summary: string;
  hasInvisibleUnicode: boolean;
} {
  const costStr = estimatedCostUsd === null ? 'unknown' : `$${estimatedCostUsd.toFixed(2)}`;
  const armsStr = params.arms.length === 0 ? 'current' : `current,${params.arms.map((a) => a.name).join(',')}`;
  const parts = [
    `job=${params.job_key}`,
    params.suites ? `suites=${params.suites.map((s) => `${s.role}:${s.suite}`).join(',')}` : `suite=${params.suite}`,
    ...(params.gateway_config_inputs ? [`gateway_config_inputs=${params.gateway_config_inputs}`] : []),
    ...(params.pre_registered_claim ? [`claim=${params.pre_registered_claim}`] : []),
    `arms=${armsStr}`,
    ...(params.calibration_mode ? ['calibration=true'] : []),
    ...(params.study_id ? [`study=${params.study_id}`] : []),
    ...(params.study_revision !== undefined ? [`study_rev=${params.study_revision}`] : []),
    ...(params.study_run_kind ? [`study_run_kind=${params.study_run_kind}`] : []),
    ...(params.study_lock_digest ? [`study_lock=${params.study_lock_digest.slice(0, 12)}`] : []),
    ...(params.study_suite_digest ? [`study_suite=${params.study_suite_digest.slice(0, 12)}`] : []),
    `attempts=${params.attempts}`,
    `n_concurrent=${params.n_concurrent}`,
    `est_cost=${costStr}`,
  ];
  if (params.model) parts.push(`model=${params.model}`);
  if (params.reasoning_effort) parts.push(`effort=${params.reasoning_effort}`);
  if (params.shipped_components) parts.push(`shipped_components=${params.shipped_components}`);
  if (params.variant) parts.push(`variant=${params.variant}`);
  if (params.skills) parts.push(`skills=${params.skills}`);
  if (params.mcp_servers) parts.push(`mcp=${params.mcp_servers}`);
  if (params.subagents_dir) parts.push(`subagents_dir=${params.subagents_dir}`);
  if (params.arms.length === 1) {
    const a = params.arms[0];
    const effectiveArmModel = a.model ?? params.model;
    if (a.agent) parts.push(`arm_agent=${a.agent}`);
    if (effectiveArmModel) parts.push(`arm_model=${effectiveArmModel}`);
    if (a.variant) parts.push(`arm_variant=${a.variant}`);
    if (a.skills) parts.push(`arm_skills=${a.skills}`);
    if (a.mcp_servers) parts.push(`arm_mcp=${a.mcp_servers}`);
    if (a.runtime_image) parts.push(`arm_runtime_image=${a.runtime_image}`);
    if (a.sdk_package) parts.push(`arm_sdk_package=${a.sdk_package}`);
    if (a.mcp_tools) parts.push(`arm_mcp_tools=${a.mcp_tools}`);
    if (a.reader_pair) parts.push('isolated_readers=' + a.reader_pair);
    if (allowSyntheticNames) parts.push('synthetic_names=true');
    if (restrictedSandbox) parts.push('restricted_sandbox=true');
    if (controlledQuery) parts.push('controlled_query=true');
    if (a.subagents_dir) parts.push(`arm_subagents_dir=${a.subagents_dir}`);
    if (a.instructions_file) parts.push(`arm_instructions_file=${a.instructions_file}`);
    if (a.claude_dropins_dir) parts.push(`arm_claude_dropins_dir=${a.claude_dropins_dir}`);
    if (a.command_config_dir) parts.push(`arm_command_config_dir=${a.command_config_dir}`);
    if (a.command_setup_requirements) parts.push(`arm_command_setup_requirements=${a.command_setup_requirements}`);
    if (a.command_pip_find_links) parts.push(`arm_command_pip_find_links=${a.command_pip_find_links}`);
  } else if (params.arms.length > 1) {
    for (const a of params.arms) {
      const effectiveArmModel = a.model ?? params.model;
      if (a.agent) parts.push(`arm[${a.name}]_agent=${a.agent}`);
      if (effectiveArmModel) parts.push(`arm[${a.name}]_model=${effectiveArmModel}`);
      if (a.variant) parts.push(`arm[${a.name}]_variant=${a.variant}`);
      if (a.skills) parts.push(`arm[${a.name}]_skills=${a.skills}`);
      if (a.mcp_servers) parts.push(`arm[${a.name}]_mcp=${a.mcp_servers}`);
      if (a.subagents_dir) parts.push(`arm[${a.name}]_subagents_dir=${a.subagents_dir}`);
      if (a.instructions_file) parts.push(`arm[${a.name}]_instructions_file=${a.instructions_file}`);
      if (a.claude_dropins_dir) parts.push(`arm[${a.name}]_claude_dropins_dir=${a.claude_dropins_dir}`);
      if (a.command_config_dir) parts.push(`arm[${a.name}]_command_config_dir=${a.command_config_dir}`);
      if (a.command_setup_requirements) {
        parts.push(`arm[${a.name}]_command_setup_requirements=${a.command_setup_requirements}`);
      }
      if (a.command_pip_find_links) parts.push(`arm[${a.name}]_command_pip_find_links=${a.command_pip_find_links}`);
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

export interface SubagentsDirEntry {
  name: string;
  path: string;
  is_directory: boolean;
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
  listSubagentsDir?: (dirPath: string) => Promise<SubagentsDirEntry[]>;
}

function encodeVolumeApiPath(volPath: string): string {
  return volPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function listVolumeDirEntriesObo(oboApiCall: ApiCall, dirPath: string): Promise<SubagentsDirEntry[]> {
  const encoded = encodeVolumeApiPath(dirPath);
  const raw = await oboApiCall('GET', `/api/2.0/fs/directories${encoded}`);
  if (!isObj(raw) || !Array.isArray(raw.contents)) return [];
  return raw.contents
    .filter((entry): entry is Json => isObj(entry))
    .map((entry) => {
      const entryPath = typeof entry.path === 'string' ? entry.path : '';
      const entryName = typeof entry.name === 'string' && entry.name ? entry.name : path.posix.basename(entryPath);
      return {
        name: entryName,
        path: entryPath,
        is_directory: Boolean(entry.is_directory),
      };
    });
}

function collectRequestedSubagentsDirs(params: LaunchEvalRunInput): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  add(params.subagents_dir);
  for (const arm of params.arms) {
    add(arm.subagents_dir);
  }
  return out;
}

/**
 * Verifies every requested `subagents_dir` before confirm (and re-checks at confirm before spend):
 * 1. Matches an allowlisted governed overlay root for the installed catalog + target env.
 * 2. When under `cap_ops/inputs/<env>/<digest>/...`, `<digest>` matches the workspace's applied `inputsDigest`.
 * 3. Exists on the Unity Catalog Volume, is non-empty, and contains only valid lowercase `.md` regular files
 *    (matching `evals/harbor/cap_harbor/databricks_sandbox.py:validate_claude_subagents_dir`).
 * Missing, empty, stale-digest, or invalid directories are refused with HTTP 400 before confirm.
 */
async function verifySubagentsDirsExistObo(opts: {
  params: LaunchEvalRunInput;
  env: KitEnv;
  oboApiCall: ApiCall;
  listSubagentsDir?: (dirPath: string) => Promise<SubagentsDirEntry[]>;
}): Promise<void> {
  const dirs = collectRequestedSubagentsDirs(opts.params);
  if (dirs.length === 0) return;

  let appliedInputsDigest: string | null | undefined;
  const listDir = opts.listSubagentsDir ?? ((dirPath: string) => listVolumeDirEntriesObo(opts.oboApiCall, dirPath));

  for (const dirPath of dirs) {
    const parsed = parseGovernedSubagentsDir(dirPath, opts.env.catalog, opts.env.target);
    if (!parsed) {
      throw new ActionRefused(
        `Invalid subagents_dir ${JSON.stringify(dirPath)}: not under an allowlisted governed overlay root`,
        400,
        'Pick a governed subagents directory from the allowlisted overlay picker.'
      );
    }

    if (parsed.source === 'applied_inputs') {
      if (appliedInputsDigest === undefined) {
        try {
          const rec = await readInstallRecord(opts.oboApiCall, opts.env.kitFolder, opts.env.catalog);
          appliedInputsDigest = rec.ok && rec.record?.inputsDigest ? rec.record.inputsDigest : null;
        } catch {
          appliedInputsDigest = null;
        }
      }
      if (!appliedInputsDigest || parsed.digest !== appliedInputsDigest) {
        throw new ActionRefused(
          `Subagents directory ${JSON.stringify(dirPath)} does not match the currently applied inputs digest (${appliedInputsDigest ?? 'unavailable'})`,
          400,
          'Select a subagents directory from the currently applied inputs overlay or study_config volume.'
        );
      }
    }

    let entries: SubagentsDirEntry[];
    try {
      entries = await listDir(dirPath);
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') {
        throw new ActionRefused(
          `Subagents directory ${JSON.stringify(dirPath)} does not exist`,
          400,
          'Select an existing governed subagents directory under the applied inputs overlay or study_config volume.'
        );
      }
      if (kind === 'permission_denied') {
        throw new ActionRefused(
          `Permission denied reading subagents directory ${JSON.stringify(dirPath)} (${errorMessage(e)})`,
          403,
          'Ensure your account holds READ_VOLUME on the governed subagents volume (cap-approvers).'
        );
      }
      throw new ActionRefused(
        `Failed to verify subagents directory ${JSON.stringify(dirPath)} (${errorMessage(e)})`,
        502,
        'Retry once the Unity Catalog Files API is reachable.'
      );
    }

    if (entries.length === 0) {
      throw new ActionRefused(
        `Subagents directory ${JSON.stringify(dirPath)} is empty (requires at least one lowercase .md subagent file)`,
        400,
        'Add at least one valid .md subagent definition or select another governed subagents directory.'
      );
    }
    for (const entry of entries) {
      if (entry.is_directory || !SUBAGENT_FILENAME_RE.test(entry.name)) {
        throw new ActionRefused(
          `Subagents directory ${JSON.stringify(dirPath)} contains invalid entry ${JSON.stringify(entry.name)} (expected lowercase regular .md files matching ${SUBAGENT_FILENAME_RE.source})`,
          400,
          'Ensure the subagents directory contains only lowercase .md regular files.'
        );
      }
    }
  }
}

interface OverlayVerifyItem {
  kind: GovernedOverlayArtifactKind;
  path: string;
}

function collectRequestedByoAndExtraOverlays(params: LaunchEvalRunInput): OverlayVerifyItem[] {
  const seen = new Set<string>();
  const out: OverlayVerifyItem[] = [];
  const add = (kind: GovernedOverlayArtifactKind, raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const key = `${kind}\0${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, path: trimmed });
  };
  for (const arm of params.arms) {
    add('instructions_file', arm.instructions_file);
    add('claude_dropins_dir', arm.claude_dropins_dir);
    add('command_config_dir', arm.command_config_dir);
    add('command_setup_requirements', arm.command_setup_requirements);
    add('command_pip_find_links', arm.command_pip_find_links);
  }
  return out;
}

/**
 * Verifies every requested per-arm BYO / Claude extra overlay path before confirm (and re-checks at confirm):
 * - Matches an allowlisted governed overlay root for `(env.catalog, env.target)`.
 * - Applied-inputs paths match the workspace's installed `inputsDigest`.
 * - Directories (`claude_dropins_dir`, `command_config_dir`, `command_pip_find_links`) exist and are non-empty;
 *   `claude_dropins_dir` entries MUST all be regular files matching `5[6-9]-*.json` with `56-trial-attribution.json` refused.
 * - Regular files (`instructions_file`, `command_setup_requirements`) exist as non-directory entries in their parent dir.
 * Any mismatch returns HTTP 400 before confirm.
 */
async function verifyArmOverlaysExistObo(opts: {
  params: LaunchEvalRunInput;
  env: KitEnv;
  oboApiCall: ApiCall;
  listSubagentsDir?: (dirPath: string) => Promise<SubagentsDirEntry[]>;
}): Promise<void> {
  const items = collectRequestedByoAndExtraOverlays(opts.params);
  if (items.length === 0) return;

  let appliedInputsDigest: string | null | undefined;
  const listDir = opts.listSubagentsDir ?? ((dirPath: string) => listVolumeDirEntriesObo(opts.oboApiCall, dirPath));

  const requireAppliedDigest = async (digest: string, fullPath: string, kind: GovernedOverlayArtifactKind) => {
    if (appliedInputsDigest === undefined) {
      try {
        const rec = await readInstallRecord(opts.oboApiCall, opts.env.kitFolder, opts.env.catalog);
        appliedInputsDigest = rec.ok && rec.record?.inputsDigest ? rec.record.inputsDigest : null;
      } catch {
        appliedInputsDigest = null;
      }
    }
    if (!appliedInputsDigest || digest !== appliedInputsDigest) {
      throw new ActionRefused(
        `${kind} ${JSON.stringify(fullPath)} does not match the currently applied inputs digest (${appliedInputsDigest ?? 'unavailable'})`,
        400,
        'Select a governed overlay from the currently applied inputs snapshot or study_config volume.'
      );
    }
  };

  for (const item of items) {
    const parsed = parseGovernedOverlayPath(item.path, opts.env.catalog, opts.env.target, item.kind);
    if (!parsed) {
      throw new ActionRefused(
        `Invalid ${item.kind} ${JSON.stringify(item.path)}: not under an allowlisted governed overlay root`,
        400,
        'Pick an allowlisted governed overlay path.'
      );
    }
    if (parsed.source === 'applied_inputs' && parsed.digest) {
      await requireAppliedDigest(parsed.digest, item.path, item.kind);
    }

    const isFileKind = item.kind === 'instructions_file' || item.kind === 'command_setup_requirements';
    const targetDir = isFileKind ? path.posix.dirname(item.path) : item.path;
    const expectedFile = isFileKind ? path.posix.basename(item.path) : null;

    let entries: SubagentsDirEntry[];
    try {
      entries = await listDir(targetDir);
    } catch (e) {
      const errKind = classifyDatabricksError(e);
      if (errKind === 'not_found') {
        throw new ActionRefused(
          `${item.kind} ${JSON.stringify(item.path)} does not exist`,
          400,
          'Select an existing governed overlay under the applied inputs snapshot or study_config volume.'
        );
      }
      if (errKind === 'permission_denied') {
        throw new ActionRefused(
          `Permission denied reading ${item.kind} ${JSON.stringify(item.path)} (${errorMessage(e)})`,
          403,
          'Ensure your account holds READ_VOLUME on the governed overlay volume (cap-approvers).'
        );
      }
      throw new ActionRefused(
        `Failed to verify ${item.kind} ${JSON.stringify(item.path)} (${errorMessage(e)})`,
        502,
        'Retry once the Unity Catalog Files API is reachable.'
      );
    }

    if (isFileKind && expectedFile) {
      const matched = entries.find((entry) => entry.name === expectedFile && !entry.is_directory);
      if (!matched) {
        throw new ActionRefused(
          `${item.kind} ${JSON.stringify(item.path)} does not exist as a regular file`,
          400,
          `Select an existing regular file for ${item.kind}.`
        );
      }
      continue;
    }

    if (entries.length === 0) {
      throw new ActionRefused(
        `${item.kind} ${JSON.stringify(item.path)} is empty`,
        400,
        `Populate ${item.kind} or choose a non-empty governed directory.`
      );
    }

    if (item.kind === 'claude_dropins_dir') {
      for (const entry of entries) {
        if (entry.is_directory) {
          throw new ActionRefused(
            `claude_dropins_dir ${JSON.stringify(item.path)} refuses subdirectory ${JSON.stringify(entry.name)} (regular 5[6-9]-*.json files only)`,
            400,
            'Keep only regular 5[6-9]-*.json files in claude_dropins_dir.'
          );
        }
        const problem = validateClaudeDropinFilename(entry.name);
        if (problem) {
          throw new ActionRefused(
            `claude_dropins_dir ${JSON.stringify(item.path)} ${problem}`,
            400,
            'Use only 5[6-9]-*.json drop-in filenames and never 56-trial-attribution.json.'
          );
        }
      }
    }
  }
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

function verifyJobIdentity(jobObj: unknown, jobKey: BrokerJobKey, jobId: string, evalAppId: string): void {
  const expectedName = EXPECTED_BROKER_JOB_NAMES[jobKey];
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

async function lookupAndVerifyEvalJobSp(spApiCall: ApiCall, jobKey: BrokerJobKey, evalAppId: string): Promise<string> {
  const expectedName = EXPECTED_BROKER_JOB_NAMES[jobKey];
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
  jobKey: BrokerJobKey,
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
  installation?: StudioInstallation;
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
  if (
    opts.installation &&
    (!recRes.ok ||
      recRes.record?.release !== opts.installation.installed_release ||
      digest !== opts.installation.installed_inputs_digest)
  )
    throw studyInstallationRefusal();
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
  // In a deployed app, a development benchmark needs positive evidence from the file
  // reader above. Only standard release suites can be priced by path alone.
  return resolved.startsWith('evals/harbor/suites/') ? SHIPPED_SUITE_COUNTS[resolved].taskCount : null;
}

function studyInstallationRefusal(error?: unknown) {
  const denied = error !== undefined && classifyDatabricksError(error) === 'permission_denied';
  return new ActionRefused(
    denied
      ? 'Your account cannot verify the installed study suite.'
      : 'The installed study suite or release changed or could not be verified.',
    denied ? 403 : 409,
    'Refresh the installed benchmark and review the cases and cost again before launching.',
    'STUDY_PLAN_DRIFT'
  );
}

// The study lock pins a suite path. Only the finished deployment identifies the release and the
// immutable input tree at that path. Check the original record because RecordView omits the environment.
async function readStudyInstallation(env: KitEnv, obo: ApiCall, expected?: StudioInstallation) {
  try {
    if (!PLAIN_CATALOG_RE.test(env.catalog) || !ENV_NAME_RE.test(env.target) || !env.kitFolder.startsWith('/'))
      throw new Error();
    const raw = await obo('GET', '/api/2.0/workspace/export', {
      path: installRecordPath(env.kitFolder),
      format: 'SOURCE',
    });
    if (!isObj(raw) || typeof raw.content !== 'string' || raw.content.length > 128 * 1024) throw new Error();
    const record = parseJsonStrict(Buffer.from(raw.content, 'base64').toString('utf8'), 'install');
    if (
      !isObj(record) ||
      record.environment !== env.target ||
      ('catalog' in record && record.catalog !== env.catalog) ||
      record.status !== 'finished' ||
      ('admin_code_at' in record && (typeof record.admin_code_at !== 'string' || !record.admin_code_at.trim())) ||
      typeof record.release !== 'string' ||
      !SAFE_DIGEST_RE.test(record.release) ||
      typeof record.inputs_digest !== 'string' ||
      !SAFE_DIGEST_RE.test(record.inputs_digest) ||
      (expected &&
        (record.release !== expected.installed_release || record.inputs_digest !== expected.installed_inputs_digest))
    )
      throw new Error();
    return { installed_release: record.release, installed_inputs_digest: record.inputs_digest };
  } catch (error) {
    // Workspace and parser errors can contain private installation details.
    throw studyInstallationRefusal(error);
  }
}

async function readInstalledStudySuite(env: KitEnv, sql: SqlRunner, suite: string, digest: string) {
  try {
    const prefix = `envs/${env.target}/suites/`;
    const file = 'evals/harbor/' + suite;
    if (!suite.startsWith(prefix) || !OWN_SUITE_RE.test(file) || !SUITE_NAME_RE.test(suite.slice(prefix.length, -5)))
      throw new Error();
    const root = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}/`;
    async function read(name: string, limit: number) {
      const rows = await sql(
        `SELECT value FROM read_files('${root}${name}', format => 'text', wholeText => true) WHERE octet_length(value) <= ${limit} LIMIT 2`
      );
      const text = rows[0]?.[0];
      if (rows.length !== 1 || !text || Buffer.byteLength(text) > limit) throw new Error();
      return text;
    }
    // An input digest commits to INPUTS, which in turn commits to each suite and task file.
    const manifest = await read('INPUTS', 4 * 1024 * 1024);
    if (sha256Hex(manifest) !== digest) throw new Error();
    const entries = parseInputsManifestEntries(manifest);
    if (
      entries.length > 32000 ||
      entries.some((e, i) => !['100644', '100755'].includes(e.mode) || (i > 0 && e.path <= entries[i - 1].path)) ||
      entries.map((e) => `${e.mode} ${e.sha256} ${e.path}\n`).join('') !== manifest
    )
      throw new Error();
    const entry = entries.find((e) => e.path === file);
    if (!entry) throw new Error();
    const text = await read(file, 128 * 1024);
    if (sha256Hex(text) !== entry.sha256) throw new Error();
    // Match Studio's local task suites. A partial line-based count must never set the price.
    const doc = parsePlainKitYaml(text);
    if (
      !Array.isArray(doc.tasks) ||
      !doc.tasks.length ||
      doc.tasks.length > MAX_SUITE_TASKS ||
      Object.keys(doc).some((key) => key !== 'tasks' && key !== 'environment') ||
      (doc.environment !== undefined &&
        (!isObj(doc.environment) ||
          Object.keys(doc.environment).length !== 1 ||
          typeof doc.environment.force_build !== 'boolean'))
    )
      throw new Error();
    const paths = new Set<string>();
    for (const task of doc.tasks) {
      if (!isObj(task) || Object.keys(task).length !== 1 || typeof task.path !== 'string') throw new Error();
      const [base, repo, slug, ...rest] = task.path.split('/');
      if (
        base !== 'tasks' ||
        !repo ||
        !slug ||
        rest.length ||
        !TASK_SAFE_ID_RE.test(repo) ||
        !TASK_SAFE_ID_RE.test(slug) ||
        paths.has(task.path)
      )
        throw new Error();
      paths.add(task.path);
    }
    return { count: paths.size, readSuiteBytes: (name: string) => (name === file ? text : null) };
  } catch (error) {
    throw studyInstallationRefusal(error);
  }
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
  installation?: StudioInstallation;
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

  const { installation } = opts;
  if (
    installation &&
    (priceResult.installBaseRelease !== installation.installed_release ||
      priceResult.installInputsDigest !== installation.installed_inputs_digest)
  )
    throw studyInstallationRefusal();
  let taskCount = installation?.task_count ?? (await resolveSuiteTaskCount(params.suite, { repoRoot, readSuiteBytes }));
  let isOwnWorkSuitePriced = !!installation && params.suite.startsWith('envs/');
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
  jobKey: BrokerJobKey,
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

  // UC metadata is read by the app SP only after the caller's OBO study checks.
  async function verifyStudyImage(params: LaunchEvalRunInput) {
    const image = params.arms[0]?.runtime_image;
    if (!image) return;
    try {
      await assertRegistryImage(spApiCall, env.catalog, image);
    } catch {
      throw new ActionRefused(
        'The locked runtime image could not be verified.',
        409,
        'Check the exact image digest and acceleration status.'
      );
    }
  }

  // Review tokens and cost estimates can differ across tabs. The installed
  // tree and release pin the suite and setup. Only a resolved audit receipt
  // advances the request, never a timeout, clock boundary or browser refresh.
  async function suiteReservation(
    sql: SqlRunner,
    caller: string,
    target: string,
    params: LaunchEvalRunInput,
    binding: { installed_inputs_digest: string; installed_release: string }
  ) {
    if (
      params.gateway_config_inputs !== binding.installed_inputs_digest ||
      !params.suite.startsWith(`envs/${env.target}/suites/`) ||
      params.n_concurrent !== 2
    )
      throw new ActionRefused('Invalid guided suite request.', 400, 'Review the current installed suite.');
    const digest = (v: unknown) => createHash('sha256').update(canonicalJsonStringify(v)).digest('hex');
    const scope = digest([
      'studio-suite-v1',
      env.workspaceId,
      env.catalog,
      env.target,
      caller,
      target,
      binding,
      buildJobParameters(params),
    ]);
    const marker = 'studio_suite=' + scope;
    let rows: string[][];
    try {
      rows = await sql(
        `SELECT action_id, status, result_run_id, COUNT(*) OVER () AS total FROM IDENTIFIER(:tbl)
       WHERE clicked_by = current_user() AND clicked_by = :caller AND target_resource = :target
         AND action_name = 'launch_eval_run' AND array_contains(split(params_summary, ' '), :marker)
       ORDER BY clicked_at DESC, action_id DESC, CASE WHEN status = 'started' THEN 1 ELSE 0 END`,
        { tbl: tableName(env.catalog), caller, target, marker }
      );
    } catch (e) {
      throw classifyActionsSqlError(e, 'read');
    }
    // Concurrent confirmations interleave. Pair each outcome with its own start.
    // A refused tab cannot advance the key or hide another tab's unresolved dispatch.
    const unresolved = () =>
      new ActionRefused(
        'An earlier launch may already be in progress.',
        409,
        'Check the earlier evaluation before continuing. No additional run was submitted.'
      );
    const actions = new Map<string, string[][]>();
    for (const row of rows) {
      const [id, , , total] = row;
      if (!id || Number(total) !== rows.length) throw unresolved();
      const pair = actions.get(id);
      if (pair) pair.push(row);
      else actions.set(id, [row]);
    }
    let latest: string[] | undefined;
    for (const pair of actions.values()) {
      const [outcome, start] = pair;
      if (pair.length !== 2 || start[1] !== 'started' || start[2]) throw unresolved();
      if (outcome[1] === 'refused' && !outcome[2]) continue;
      if (outcome[1] !== 'succeeded' || !/^[1-9]\d*$/.test(outcome[2])) throw unresolved();
      latest ??= outcome;
    }
    return {
      marker,
      key: digest([scope, latest?.[0] ?? null]),
      previousRun: latest?.[2] ?? null,
    };
  }

  function gatewayChecks(params: LaunchEvalRunInput, sql: SqlRunner, obo: ApiCall, studioJobId?: string) {
    if (!params.gateway_config_inputs) return undefined;
    const { suite } = params;
    return {
      env,
      sql,
      obo,
      sp: spApiCall,
      studioJobId,
      reviewed: params.gateway_config_inputs,
      harness: HARNESS_AGENT_ID[params.job_key],
      suite,
      isShippedSuite: async () =>
        suite.startsWith('suites/') &&
        (await resolveSuiteTaskCount(suite, { repoRoot: effectiveRepoRoot, readSuiteBytes: deps.readSuiteBytes })) !==
          null,
    };
  }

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

  async function reviewStudyInstallation(obo: ApiCall, sql: SqlRunner, suite: string, expected?: StudioInstallation) {
    const installed = await readStudyInstallation(env, obo, expected);
    const custom = suite.startsWith('envs/')
      ? await readInstalledStudySuite(env, sql, suite, installed.installed_inputs_digest)
      : undefined;
    const count =
      custom?.count ??
      (await resolveSuiteTaskCount(suite, {
        repoRoot: effectiveRepoRoot,
        readSuiteBytes: deps.readSuiteBytes,
      }));
    if (!count || (expected && count !== expected.task_count)) throw studyInstallationRefusal();
    return {
      binding: { ...installed, task_count: count },
      readSuiteBytes: custom?.readSuiteBytes ?? deps.readSuiteBytes,
    };
  }

  async function prepareKnownAnswer(
    oboRunSql: SqlRunner,
    body: unknown,
    studioOnce: boolean,
    oboApiCall?: ApiCall,
    readReaders?: ReaderSource,
    evidence?: StudyEvidence
  ): Promise<PrepareActionResponse> {
    const { action_name, params: rawParams } = validateKnownAnswerPrepareRequest(body);
    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverObo(oboRunSql, env.workspaceId, env.target);

    let studyBinding: StudyLaunchBinding | undefined;
    let readerCheck: ReaderCheck | undefined;
    let params: LaunchKnownAnswerInput = rawParams;
    if (studioOnce && rawParams.suite_digest !== undefined)
      throw new ActionRefused('Studio requires the observed task checksums.', 400, 'Leave the suite digest unset.');
    const obo = studioOnce ? requireOboApiCall(oboApiCall) : undefined;
    const installation = obo ? (await reviewStudyInstallation(obo, oboRunSql, params.suite)).binding : undefined;
    if (rawParams.study_id) {
      ({ binding: studyBinding, readerCheck } = await resolveAndVerifyStudyBindingObo({
        evidence,
        installation,
        readers: { env, user: clickedBy, read: readReaders },
        oboRunSql,
        catalog: env.catalog,
        mode: 'known_answer',
        suite: rawParams.suite,
        study_id: rawParams.study_id,
        study_revision: rawParams.study_revision,
        value_card_digest: rawParams.value_card_digest,
        study_lock_digest: rawParams.study_lock_digest,
        study_suite_digest: rawParams.suite_digest,
        study_run_kind: 'calibration',
      }));
      if (
        studyBinding.measurement_mode === 'pilot' &&
        (rawParams.check_id !== undefined || rawParams.dry_run || rawParams.suite_digest !== undefined)
      )
        throw new ActionRefused(
          'A first readout needs fresh, observed grader evidence.',
          400,
          'Use the standard Studio grader check.'
        );
      params = {
        ...rawParams,
        study_id: studyBinding.study_id,
        study_revision: studyBinding.study_revision,
        value_card_digest: studyBinding.value_card_digest,
        study_lock_digest: studyBinding.study_lock_digest,
      };
    }

    const estimatedCostUsd = 0;
    const table = tableName(env.catalog);
    const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd);
    checkSpendCeilings(estimatedCostUsd, guardrails.maxLaunchUsd, dailySpentUsd, guardrails.dailyUsdCap);

    const jobId = await lookupAndVerifyEvalJobSp(spApiCall, params.job_key, evalAppId);
    await ensureActiveRunCapacitySp(spApiCall, jobId, params.job_key, null);

    const targetResource = `${params.job_key}:${jobId}`;
    const paramsSha256 = computeKnownAnswerParamsSha256(params, readerCheck);
    const { summary, hasInvisibleUnicode: hasInvisible } = buildKnownAnswerParamsSummary(
      params,
      readerCheck?.pair,
      readerCheck?.allowSyntheticNames,
      readerCheck?.restrictedSandbox,
      readerCheck?.controlledQuery
    );
    const notes = readerCheck ? [READER_CHECK_NOTICE] : [];
    if (readerCheck?.allowSyntheticNames) notes.push(SYNTHETIC_NAMES_NOTICE);
    const costNote = notes.join(' ') + ' No model calls. $0.00 model spend.';
    if (readerCheck?.restrictedSandbox)
      notes.push(readerCheck.controlledQuery ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE);

    if (obo && installation) await readStudyInstallation(env, obo, installation);
    const { confirmToken, confirmTokenId, expiresAt } = confirmStore.sign({
      clicked_by: clickedBy,
      action_name,
      job_key: params.job_key,
      target_resource: targetResource,
      job_id: jobId,
      params_sha256: paramsSha256,
      params_summary: summary,
      estimated_cost_usd: estimatedCostUsd,
      ...(studyBinding ? { study_binding: studyBinding } : {}),
      validated_known_answer_params: params,
      ...(installation ? { studio_once: true, studio_installation: installation } : {}),
    });

    const card: ActionConfirmCardData = {
      action_name,
      job_key: params.job_key,
      target_resource: targetResource,
      suite: params.suite,
      arms: [],
      attempts: 1,
      ...(installation ? { studio_once: true, ...installation } : {}),
      n_concurrent: 1,
      estimated_cost_usd: estimatedCostUsd,
      cost_basis_note: readerCheck ? costNote : 'Deterministic known-answer check (zero LLM calls; $0.00 model spend)',
      ...(readerCheck && { trial_only_model_notes: notes }),
      spend_counting_note: SPEND_COUNTING_NOTE,
      requires_unknown_cost_ack: false,
      unknown_cost_warning: null,
      reason: params.reason ?? null,
      target_part: null,
      params_sha256: paramsSha256,
      params_summary: summary,
      clicked_by: clickedBy,
      audit_notice: APP_ACTIONS_AUDIT_NOTICE,
      daily_spent_usd: dailySpentUsd,
      daily_cap_usd: guardrails.dailyUsdCap,
      max_launch_usd: guardrails.maxLaunchUsd,
      has_invisible_unicode: hasInvisible,
      expires_at: expiresAt,
      ...(studyBinding ? { study_binding: studyBinding } : {}),
      ...(params.check_id !== undefined ? { check_id: params.check_id } : {}),
      ...(params.suite_digest !== undefined ? { suite_digest: params.suite_digest } : {}),
      ...(params.dry_run !== undefined ? { dry_run: params.dry_run } : {}),
    };

    return {
      confirm_token: confirmToken,
      confirm_token_id: confirmTokenId,
      expires_at: expiresAt,
      card,
    };
  }

  async function prepareLaunchEval(
    oboRunSql: SqlRunner,
    body: unknown,
    oboApiCall?: ApiCall,
    checkSuite: CheckCurrentSuite = uncheckedSuite,
    readReaders?: ReaderSource,
    evidence?: StudyEvidence
  ): Promise<PrepareActionResponse> {
    const studioSuite = isObj(body) && body.studio_suite !== undefined;
    if (studioSuite && isObj(body)) {
      const { studio_suite, ...request } = body;
      if (
        studio_suite !== true ||
        request.action_name !== 'launch_eval_run' ||
        request.studio_once !== undefined ||
        !isObj(request.params) ||
        !request.params.gateway_config_inputs
      )
        throw new ActionRefused('Invalid guided suite request.', 400, 'Review the current installed suite.');
      body = request;
    }
    // Studio can request stricter duplicate protection only for a single sealed
    // study action. Never pass the flag through to job parameters.
    const studioOnce = isObj(body) && body.studio_once !== undefined;
    if (studioOnce && isObj(body)) {
      const { studio_once, ...request } = body;
      const p = request.params;
      if (
        studio_once !== true ||
        !isObj(p) ||
        !p.study_id ||
        p.suites !== undefined ||
        p.dry_run ||
        p.gateway_config_inputs !== undefined
      )
        throw new ActionRefused(
          'This action cannot be reserved for a study.',
          400,
          'Review one saved study configuration.'
        );
      body = request;
    }
    if (isObj(body) && body.action_name === 'launch_known_answer') {
      return prepareKnownAnswer(oboRunSql, body, studioOnce, oboApiCall, readReaders, evidence);
    }
    const effectiveOboApiCall = requireOboApiCall(oboApiCall);
    const { action_name, params: rawParams } = validatePrepareRequest(body, env.catalog, env.target);
    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverObo(oboRunSql, env.workspaceId, env.target);

    const reviewedJob = studioSuite
      ? await lookupAndVerifyEvalJobSp(spApiCall, rawParams.job_key, evalAppId)
      : undefined;
    const checks = gatewayChecks(rawParams, oboRunSql, effectiveOboApiCall, reviewedJob);
    const gateway = checks ? await verifyGatewayLaunch(checks) : undefined;
    let studyBinding: StudyLaunchBinding | undefined;
    let allowSyntheticNames: true | undefined;
    let restrictedSandbox: true | undefined;
    let controlledQuery: true | undefined;
    // Keep the browser contract closed. Only the verified guided runner can
    // supply these fields, before pricing, kill checks, reservation and signing.
    let params: LaunchEvalRunInput = gateway?.runnerOverride ? { ...rawParams, ...gateway.runnerOverride } : rawParams;
    const review =
      studioOnce || params.arms[0]?.reader_pair
        ? await reviewStudyInstallation(effectiveOboApiCall, oboRunSql, params.suite)
        : undefined;
    if (rawParams.study_id) {
      ({
        binding: studyBinding,
        allowSyntheticNames,
        restrictedSandbox,
        controlledQuery,
      } = await resolveAndVerifyStudyBindingObo({
        evidence,
        installation: review?.binding,
        readers: { env, user: clickedBy, read: readReaders },
        oboRunSql,
        catalog: env.catalog,
        mode: 'eval',
        suite: rawParams.suite,
        study_id: rawParams.study_id,
        study_revision: rawParams.study_revision,
        value_card_digest: rawParams.value_card_digest,
        study_lock_digest: rawParams.study_lock_digest,
        study_suite_digest: rawParams.study_suite_digest,
        study_run_kind: rawParams.study_run_kind ?? (rawParams.calibration_mode ? 'calibration' : 'measurement'),
        evalParams: rawParams,
      }));
      await verifyStudyImage(rawParams);
      params = {
        ...rawParams,
        study_id: studyBinding.study_id,
        study_revision: studyBinding.study_revision,
        value_card_digest: studyBinding.value_card_digest,
        study_lock_digest: studyBinding.study_lock_digest,
        ...(studyBinding.study_suite_digest !== undefined
          ? { study_suite_digest: studyBinding.study_suite_digest }
          : {}),
        study_run_kind: studyBinding.study_run_kind,
      };
    }

    await verifySubagentsDirsExistObo({
      params,
      env,
      oboApiCall: effectiveOboApiCall,
      listSubagentsDir: deps.listSubagentsDir,
    });
    await verifyArmOverlaysExistObo({
      params,
      env,
      oboApiCall: effectiveOboApiCall,
      listSubagentsDir: deps.listSubagentsDir,
    });

    const candidateModels = params.arms
      .map((a) => a.model)
      .filter((m): m is string => typeof m === 'string' && m.length > 0);
    // Always run kill-switch check on effective models of every arm (including default when model is omitted).
    const offerCheck = await verifyHarnessModelsOfferedObo({
      env,
      installation: review?.binding,
      oboRunSql,
      oboApiCall: effectiveOboApiCall,
      jobKey: params.job_key,
      currentModel: params.model,
      candidateModels,
    });
    const trialOnlyModelNotes = offerCheck.trialOnlyModelNotes;
    if (allowSyntheticNames) trialOnlyModelNotes.push(SYNTHETIC_NAMES_NOTICE);
    if (restrictedSandbox)
      trialOnlyModelNotes.push(controlledQuery ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE);

    await verifyDatasetArmsLimitObo({
      params,
      env,
      oboRunSql,
      oboApiCall: effectiveOboApiCall,
      readSuiteBytes: review?.readSuiteBytes ?? deps.readSuiteBytes,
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
        installation: review?.binding,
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

    const jobId = reviewedJob ?? (await lookupAndVerifyEvalJobSp(spApiCall, params.job_key, evalAppId));
    await ensureActiveRunCapacitySp(spApiCall, jobId, params.job_key, groupSuites ? groupSuites.length : null);

    const targetResource = `${params.job_key}:${jobId}`;
    const policy = [allowSyntheticNames, restrictedSandbox, controlledQuery] as const;
    const paramsSha256 = computeParamsSha256(params, estimatedCostUsd, ...policy);
    if (studioSuite && !gateway) {
      throw new ActionRefused('Missing guided suite settings.', 400, 'Review the current installed suite.');
    }
    const reservation =
      studioSuite && gateway
        ? await suiteReservation(oboRunSql, clickedBy, targetResource, params, gateway.binding)
        : undefined;
    if (reservation && checks && gateway) await checkSuite(checks, gateway.binding.installed_inputs_digest);
    const { summary: baseSummary, hasInvisibleUnicode: hasInvisible } = buildParamsSummary(
      params,
      estimatedCostUsd,
      ...policy
    );
    const summary = reservation ? baseSummary + ' ' + reservation.marker : baseSummary;

    if (review) await readStudyInstallation(env, effectiveOboApiCall, review.binding);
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
      ...(gateway ? { gateway_binding: gateway.binding } : {}),
      ...(reservation ? { studio_suite_key: reservation.key } : {}),
      ...(studyBinding ? { study_binding: studyBinding } : {}),
      validated_params: params,
      ...(review ? { studio_once: true, studio_installation: review.binding } : {}),
    });

    const measurementGroupRoles = groupSuites ? canonicalGroupRoles(groupSuites) : undefined;
    const card: ActionConfirmCardData = {
      action_name,
      ...(review ? { studio_once: true, ...review.binding } : {}),
      job_key: params.job_key,
      target_resource: targetResource,
      suite: params.suite,
      ...(reservation ? { studio_suite_key: reservation.key, previous_suite_run_id: reservation.previousRun } : {}),
      ...(gateway
        ? {
            gateway_config_inputs: params.gateway_config_inputs,
            installed_inputs_digest: gateway.binding.installed_inputs_digest,
          }
        : {}),
      ...(params.subagents_dir !== undefined ? { subagents_dir: params.subagents_dir } : {}),
      ...(groupSuites ? { suites: groupSuites } : {}),
      ...(params.pre_registered_claim ? { pre_registered_claim: params.pre_registered_claim } : {}),
      ...(measurementGroupRoles ? { measurement_group_roles: measurementGroupRoles } : {}),
      ...(params.calibration_mode ? { calibration_mode: true } : {}),
      ...(studyBinding ? { study_binding: studyBinding } : {}),
      arms: params.arms.map((arm) =>
        arm.command_env_allowlist && arm.command_env_allowlist.length > 0
          ? {
              ...arm,
              command_env_allowlist: arm.command_env_allowlist
                .map((kv) => kv.split('=')[0]?.trim() ?? '')
                .filter(Boolean),
            }
          : arm
      ),
      attempts: params.attempts,
      n_concurrent: params.n_concurrent,
      estimated_cost_usd: estimatedCostUsd,
      cost_basis_note: allowSyntheticNames ? costBasisNote + ' ' + SYNTHETIC_NAMES_NOTICE : costBasisNote,
      spend_counting_note:
        (params.shipped_components === 'none'
          ? `${SPEND_COUNTING_NOTE} This run excludes published skills and MCP servers. Only explicitly configured arm components apply.`
          : SPEND_COUNTING_NOTE) +
        (studyBinding && params.reasoning_effort ? ` Codex reasoning effort is ${params.reasoning_effort}.` : '') +
        (gateway?.runnerOverride
          ? ` Codex uses ${gateway.runnerOverride.model} with ${gateway.runnerOverride.reasoning_effort} reasoning effort.`
          : ''),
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
    oboApiCall?: ApiCall,
    createStudioClaim?: (path: string, bytes: Buffer) => Promise<void>,
    checkSuite: CheckCurrentSuite = uncheckedSuite,
    readReaders?: ReaderSource,
    evidence?: StudyEvidence
  ): Promise<ConfirmActionResponse> {
    if (!isObj(body)) {
      throw new ActionRefused('Request body must be a JSON object', 400, 'Submit a valid confirmation payload.');
    }
    rejectForbiddenKeys(body, 'confirm');
    if (Object.keys(body).some((key) => !['confirm_token', 'studio_once', 'acknowledge_unknown_cost'].includes(key)))
      throw new ActionRefused('Confirmation cannot override the reviewed inputs.', 400, 'Review the action again.');

    const effectiveOboApiCall = requireOboApiCall(oboApiCall);
    const guardrails = parseGuardrailsOrThrow(actionsEnv(), env.target);
    const clickedBy = await resolveCurrentUserObo(oboRunSql);
    await verifyApproverObo(oboRunSql, env.workspaceId, env.target);

    const verified = confirmStore.consume(body.confirm_token, clickedBy);
    if (!verified.ok) {
      throw new ActionRefused(verified.error, verified.status, 'Prepare the action again from the UI.');
    }
    const payload = verified.payload;
    // A switch to the manual editor cannot lower a restriction signed at review.
    // A switch to chat can add the same restriction to a manually prepared study.
    const studioOnce =
      payload.studio_once || body.studio_once === true || !!payload.validated_params?.arms[0]?.reader_pair;
    if (
      (body.studio_once !== undefined && body.studio_once !== true) ||
      (studioOnce &&
        (!payload.study_binding ||
          payload.validated_known_answer_params?.dry_run ||
          payload.validated_params?.suites ||
          payload.gateway_binding))
    ) {
      throw new ActionRefused('Invalid once-only study confirmation.', 400, 'Review the saved study again.');
    }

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
      const evalParams = payload.validated_params;
      const kaParams = payload.validated_known_answer_params;
      if (payload.action_name === 'launch_known_answer' && !kaParams) {
        throw new ActionRefused('Invalid known-answer confirmation payload', 400, 'Prepare the action again.');
      }
      if (payload.action_name === 'launch_eval_run' && !evalParams) {
        throw new ActionRefused('Invalid eval-launch confirmation payload', 400, 'Prepare the action again.');
      }
      const checks =
        evalParams &&
        gatewayChecks(
          evalParams,
          oboRunSql,
          effectiveOboApiCall,
          payload.studio_suite_key ? payload.job_id : undefined
        );
      let gateway: Awaited<ReturnType<typeof verifyGatewayLaunch>> | undefined;
      if (checks && evalParams) {
        if (
          !payload.gateway_binding ||
          payload.target_resource !== `${evalParams.job_key}:${payload.job_id}` ||
          Object.keys(body).some((key) => key !== 'confirm_token' && key !== 'acknowledge_unknown_cost') ||
          computeParamsSha256(evalParams, payload.estimated_cost_usd) !== payload.params_sha256
        ) {
          throw new ActionRefused('Invalid Gateway launch confirmation.', 400, 'Review the launch again.');
        }
        // Replay only the original browser request through the closed allowlist.
        // Verify the two server-derived fields separately, even if both are absent.
        const { model: _model, reasoning_effort: _effort, ...submitted } = evalParams;
        const params = payload.studio_suite_key && evalParams.job_key === 'cap_harbor_codex' ? submitted : evalParams;
        validatePrepareRequest({ action_name: payload.action_name, params }, env.catalog, env.target);
        gateway = await verifyGatewayLaunch(checks, payload.gateway_binding);
        checkGatewayRunner(evalParams, gateway.runnerOverride);
        const reservation = payload.studio_suite_key
          ? await suiteReservation(oboRunSql, clickedBy, payload.target_resource, evalParams, payload.gateway_binding)
          : undefined;
        const { summary } = buildParamsSummary(evalParams, payload.estimated_cost_usd);
        if (reservation?.key !== payload.studio_suite_key) {
          throw new ActionRefused(
            'The launch review changed.',
            409,
            'Check for an earlier run before reviewing again.'
          );
        }
        if ((reservation ? summary + ' ' + reservation.marker : summary) !== payload.params_summary) {
          throw new ActionRefused('Invalid Gateway launch confirmation.', 400, 'Review the launch again.');
        }
      }
      // Rebuild the signed disclosure, then independently compare it to the
      // current profile and consent below. The marker alone cannot opt in.
      const fields =
        payload.study_binding?.measurement_mode === 'pilot' && evalParams?.arms[0]?.reader_pair
          ? payload.params_summary.split(' ')
          : [];
      const reviewedNames = fields.includes('synthetic_names=true') ? true : undefined;
      const reviewedSandbox = fields.includes('restricted_sandbox=true') ? true : undefined;
      const reviewedQuery = fields.includes('controlled_query=true') ? true : undefined;
      const reviewedPolicy = [reviewedNames, reviewedSandbox, reviewedQuery] as const;
      if ((reviewedNames && reviewedSandbox) || (reviewedQuery && !reviewedSandbox))
        throw new ActionRefused(
          'Conflicting reader policies.',
          409,
          'Review the sealed study again.',
          'STUDY_PLAN_DRIFT'
        );
      if (
        payload.study_binding &&
        evalParams?.reasoning_effort &&
        (computeParamsSha256(evalParams, payload.estimated_cost_usd, ...reviewedPolicy) !== payload.params_sha256 ||
          buildParamsSummary(evalParams, payload.estimated_cost_usd, ...reviewedPolicy).summary !==
            payload.params_summary)
      )
        throw new ActionRefused(
          'Invalid study effort confirmation.',
          409,
          'Review the sealed study again.',
          'STUDY_PLAN_DRIFT'
        );
      // A component exclusion and its distinct baseline slot must travel together.
      if (evalParams?.variant === EXPLICIT_COMPONENTS.variant || evalParams?.shipped_components === 'none') {
        if (
          !payload.study_binding ||
          evalParams.shipped_components !== 'none' ||
          evalParams.variant !== EXPLICIT_COMPONENTS.variant ||
          computeParamsSha256(evalParams, payload.estimated_cost_usd, ...reviewedPolicy) !== payload.params_sha256
        ) {
          throw new ActionRefused(
            'Invalid explicit-components study confirmation',
            409,
            'Prepare the action again.',
            'STUDY_PLAN_DRIFT'
          );
        }
      }
      if (evalParams?.arms.some(hasStudioArmPins)) {
        // Only the broker may add the explicit-components slot. Validate all
        // other signed inputs again against the live kit before replay.
        const { variant, ...submitted } = evalParams;
        if (
          variant !== EXPLICIT_COMPONENTS.variant ||
          !payload.study_binding ||
          payload.study_binding.study_run_kind !== 'measurement' ||
          evalParams.job_key !== payload.job_key ||
          buildParamsSummary(evalParams, payload.estimated_cost_usd, ...reviewedPolicy).summary !==
            payload.params_summary
        )
          throw new ActionRefused('Invalid isolated study confirmation.', 409, 'Review the sealed study again.');
        validatePrepareRequest({ action_name: payload.action_name, params: submitted }, env.catalog, env.target);
      }
      // G5: Re-resolve locked study revision (+ calibration receipt for measurement runs) at confirm
      // BEFORE spend check, 'started' audit insert, or jobs/run-now to block TOCTOU plan drift.
      let readerCheck: ReaderCheck | undefined;
      if (payload.study_binding) {
        if (studioOnce && !payload.studio_installation && (kaParams ?? evalParams!)?.suite.startsWith('envs/'))
          throw studyInstallationRefusal();
        if (payload.action_name === 'launch_known_answer' && kaParams) {
          ({ readerCheck } = await resolveAndVerifyStudyBindingObo({
            evidence,
            installation: payload.studio_installation,
            readers: { env, user: clickedBy, read: readReaders },
            oboRunSql,
            catalog: env.catalog,
            mode: 'known_answer',
            suite: kaParams.suite,
            study_id: payload.study_binding.study_id,
            study_revision: payload.study_binding.study_revision,
            value_card_digest: payload.study_binding.value_card_digest,
            study_lock_digest: payload.study_binding.study_lock_digest,
            study_suite_digest: payload.study_binding.study_suite_digest,
            study_run_kind: payload.study_binding.study_run_kind,
            expectedBinding: payload.study_binding,
          }));
          if (
            readerCheck &&
            (!payload.studio_once ||
              payload.params_summary !==
                buildKnownAnswerParamsSummary(
                  kaParams,
                  readerCheck.pair,
                  readerCheck.allowSyntheticNames,
                  readerCheck.restrictedSandbox,
                  readerCheck.controlledQuery
                ).summary ||
              payload.params_sha256 !== computeKnownAnswerParamsSha256(kaParams, readerCheck))
          )
            throw new ActionRefused(
              'The reviewed reader check has changed.',
              409,
              'Review temporary access and confirm a new known-answer check.',
              'STUDY_PLAN_DRIFT'
            );
        } else if (evalParams) {
          const verifiedStudy = await resolveAndVerifyStudyBindingObo({
            evidence,
            installation: payload.studio_installation,
            readers: { env, user: clickedBy, read: readReaders },
            oboRunSql,
            catalog: env.catalog,
            mode: 'eval',
            suite: evalParams.suite,
            study_id: payload.study_binding.study_id,
            study_revision: payload.study_binding.study_revision,
            value_card_digest: payload.study_binding.value_card_digest,
            study_lock_digest: payload.study_binding.study_lock_digest,
            study_suite_digest: payload.study_binding.study_suite_digest,
            study_run_kind: payload.study_binding.study_run_kind,
            evalParams,
            expectedBinding: payload.study_binding,
          });
          if (
            reviewedNames !== verifiedStudy.allowSyntheticNames ||
            reviewedSandbox !== verifiedStudy.restrictedSandbox ||
            reviewedQuery !== verifiedStudy.controlledQuery
          )
            throw new ActionRefused(
              'The reviewed reader policy has changed.',
              409,
              'Review reader access and prepare the measurement again.',
              'STUDY_PLAN_DRIFT'
            );
          await verifyStudyImage(evalParams);
        }
      }
      // The signed review remains binding when the user switches clients and omits studio_once at confirm.
      const review = payload.studio_installation
        ? await reviewStudyInstallation(
            effectiveOboApiCall,
            oboRunSql,
            (kaParams ?? evalParams!).suite,
            payload.studio_installation
          )
        : undefined;
      const groupSuites = evalParams && evalParams.suites && evalParams.suites.length > 0 ? evalParams.suites : null;
      // B1 server-side claim guard at confirm (mirrors e6-banner.ts Spec §4: valid margin for Better/Safe
      // and non-empty margin_rationale for Safe; re-reads live profile to block TOCTOU and direct-token
      // bypasses before any spend check, 'started' audit insert, or jobs/run-now call).
      if (groupSuites && evalParams) {
        await verifyGroupSuiteProfilesObo({
          suites: groupSuites,
          claim: evalParams.pre_registered_claim ?? 'better',
          env,
          oboRunSql,
          oboApiCall: effectiveOboApiCall,
          repoRoot: effectiveRepoRoot,
          readSuiteBytes: deps.readSuiteBytes,
        });
      } else if (evalParams && evalParams.pre_registered_claim !== undefined) {
        await verifySingleSuiteClaimProfileObo({
          suite: evalParams.suite,
          claim: evalParams.pre_registered_claim,
          env,
          oboRunSql,
          oboApiCall: effectiveOboApiCall,
          repoRoot: effectiveRepoRoot,
          readSuiteBytes: deps.readSuiteBytes,
        });
      }
      if (evalParams) {
        await verifySubagentsDirsExistObo({
          params: evalParams,
          env,
          oboApiCall: effectiveOboApiCall,
          listSubagentsDir: deps.listSubagentsDir,
        });
        await verifyArmOverlaysExistObo({
          params: evalParams,
          env,
          oboApiCall: effectiveOboApiCall,
          listSubagentsDir: deps.listSubagentsDir,
        });
        await verifyDatasetArmsLimitObo({
          params: evalParams,
          env,
          oboRunSql,
          oboApiCall: effectiveOboApiCall,
          readSuiteBytes: review?.readSuiteBytes ?? deps.readSuiteBytes,
        });
      }
      const table = tableName(env.catalog);
      const dailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd);
      checkSpendCeilings(
        payload.estimated_cost_usd,
        guardrails.maxLaunchUsd,
        dailySpentUsd,
        guardrails.dailyUsdCap,
        payload.effective_cap_cost_usd
      );

      if (evalParams?.arms.some(hasStudioArmPins)) {
        const installedJob = await lookupAndVerifyEvalJobSp(spApiCall, evalParams.job_key, evalAppId);
        if (installedJob !== payload.job_id)
          throw new ActionRefused('The installed study job has changed.', 409, 'Review the sealed study again.');
      } else {
        await verifyJobByIdSp(spApiCall, payload.job_key, payload.job_id, evalAppId);
      }
      await ensureActiveRunCapacitySp(
        spApiCall,
        payload.job_id,
        payload.job_key,
        groupSuites ? groupSuites.length : null
      );

      const actionId = randomUUID();
      const audit = {
        action_id: actionId,
        clicked_by: clickedBy,
        action_name: payload.action_name,
        target_resource: payload.target_resource,
        params_sha256: payload.params_sha256,
        params_summary: payload.params_summary,
        confirm_token_id: payload.confirm_token_id,
        estimated_cost_usd: payload.estimated_cost_usd,
      };
      const recordRefusal = (error_code?: AppActionErrorCode) =>
        insertAuditRowObo(oboRunSql, table, { ...audit, status: 'refused', error_code }).catch(() => undefined);

      // The audit reserves spend before the final checks. A failed insert must stop dispatch.
      try {
        await insertAuditRowObo(oboRunSql, table, { ...audit, status: 'started' });
      } catch (e) {
        throw classifyActionsSqlError(e, 'write');
      }

      const postInsertDailySpentUsd = await queryDailySpendUsdObo(oboRunSql, table, guardrails.maxLaunchUsd).catch(
        async (e: unknown) => {
          await recordRefusal();
          throw e;
        }
      );
      if (postInsertDailySpentUsd > guardrails.dailyUsdCap) {
        await recordRefusal('DAILY_CAP_RACE');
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
        if (checks && gateway && evalParams) {
          if (payload.studio_suite_key) await checkSuite(checks, gateway.binding.installed_inputs_digest);
          const runner = await verifyGatewayDeployment(checks, gateway.binding, gateway.configHash);
          checkGatewayRunner(evalParams, runner);
        }
        if (review) await readStudyInstallation(env, effectiveOboApiCall, review.binding);
      } catch (e) {
        const errCode: AppActionErrorCode =
          e instanceof ActionRefused && (e.code === 'GATEWAY_CONFIG_DRIFT' || e.code === 'STUDY_PLAN_DRIFT')
            ? e.code
            : e instanceof ActionRefused && e.status === 409
              ? 'ACTIVE_RUN_RACE'
              : 'ACTIVE_RUN_CHECK_FAILED';
        await recordRefusal(errCode);
        throw e;
      }

      const baseHost = env.workspaceUrl.replace(/\/+$/, '');

      if (groupSuites && evalParams) {
        const roster = canonicalGroupRoles(groupSuites);
        const claim: EvalPreRegisteredClaim = evalParams.pre_registered_claim ?? 'better';
        const metaByKey = new Map((payload.child_metadata ?? []).map((m) => [`${m.role}\0${m.suite}`, m] as const));
        const startedRuns: ChildRunResult[] = [];
        const failedChildren: FailedChildLaunch[] = [];

        // Launch children sequentially; NEVER retry silently on failure.
        for (const childSpec of groupSuites) {
          const childMeta = metaByKey.get(`${childSpec.role}\0${childSpec.suite}`);
          const childJobParams = buildGroupChildJobParameters(evalParams, childSpec, childMeta, {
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

      const jobParams =
        payload.action_name === 'launch_known_answer' && kaParams
          ? buildKnownAnswerJobParameters(kaParams)
          : buildJobParameters(evalParams!);
      // The target comes only from the authenticated, rechecked study binding.
      // Never forward an agent or browser supplied probe or a raw domain name.
      if (payload.study_binding?.ontology_access && !kaParams?.dry_run) {
        jobParams.ontology_access = payload.study_binding.ontology_access;
      }
      if (kaParams && payload.study_binding?.measurement_mode === 'pilot') {
        const b = payload.study_binding;
        if (
          !b.study_suite_digest ||
          kaParams.dry_run ||
          kaParams.check_id !== undefined ||
          kaParams.suite_digest !== undefined
        )
          throw studyInstallationRefusal();
        jobParams.study_pilot = pilotJobParameter(
          b.study_id,
          b.study_revision,
          b.value_card_digest,
          b.study_lock_digest,
          b.study_suite_digest
        );
      }

      // Claim the reviewed decision only after all preflight checks. Never release
      // a create-only claim, even if the Jobs response is lost or the app restarts.
      let dispatchKey = payload.studio_suite_key;
      let slot = dispatchKey;
      if (studioOnce && payload.study_binding) {
        const binding = payload.study_binding;
        const digest = (v: unknown) => createHash('sha256').update(canonicalJsonStringify(v)).digest('hex');
        slot = digest([
          'studio-v1',
          env.workspaceId,
          env.catalog,
          env.target,
          binding.study_id,
          binding.study_revision,
          binding.study_lock_digest,
          payload.action_name,
          binding.study_run_kind,
          // Each confirmed failure can authorize only one subsequent check.
          ...(readerCheck?.retryAfter ? [readerCheck.retryAfter] : []),
        ]);
        // The Jobs key also binds the exact reviewed inputs and caller. Never
        // accept a different caller's run or an earlier set of control files.
        dispatchKey = digest([slot, clickedBy, payload.target_resource, payload.params_sha256]);
      }
      if (slot) {
        try {
          if (!createStudioClaim || !PLAIN_CATALOG_RE.test(env.catalog)) throw new Error('No reservation store');
          await createStudioClaim(
            '/Volumes/' + env.catalog + '/cap_evals/upload_inbox/_studio_launch-' + slot + '.json',
            Buffer.from(JSON.stringify({ actionId, paramsDigest: payload.params_sha256 }))
          );
        } catch {
          await recordRefusal();
          throw new ActionRefused(
            'I couldn’t reserve a unique launch. An earlier request may already be in progress.',
            503,
            payload.studio_suite_key
              ? 'Check for an earlier evaluation before continuing. No additional run was submitted.'
              : 'Check the saved study activity before continuing. No additional run was submitted.'
          );
        }
      }

      // Creating the once-only claim is another remote operation. An install can finish during
      // that write. Leave the claim in place and refuse before calling Jobs if the pin moved.
      if (review) {
        try {
          await readStudyInstallation(env, effectiveOboApiCall, review.binding);
        } catch (error) {
          await recordRefusal('STUDY_PLAN_DRIFT');
          throw new ActionRefused(
            'The installation could not be verified after reservation. No run was submitted.',
            error instanceof ActionRefused ? error.status : 409,
            'This decision remains reserved. Check the study activity before reviewing a new revision.',
            'STUDY_PLAN_DRIFT'
          );
        }
      }

      let runId = '';
      const protectedLaunch =
        !!readerCheck || (payload.study_binding?.measurement_mode === 'pilot' && !!evalParams?.arms[0]?.reader_pair);
      let runNowErrorCode: AppActionErrorCode = 'RUN_NOW_FAILED';
      try {
        const launched = (await spApiCall('POST', '/api/2.2/jobs/run-now', undefined, {
          job_id: Number(payload.job_id) || payload.job_id,
          job_parameters: jobParams,
          ...(dispatchKey ? { idempotency_token: dispatchKey } : {}),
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
          protectedLaunch || payload.studio_suite_key
            ? 'The launch outcome is unknown.'
            : `Failed to launch ${payload.job_key}: ${errMsg}`,
          502,
          protectedLaunch || payload.studio_suite_key
            ? 'Check for an existing evaluation before continuing.'
            : 'Check the job permissions and retry.'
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
        auditWarning = protectedLaunch
          ? 'The run launched, but its final audit record could not be confirmed. Check study activity before continuing.'
          : `Run ${runId} launched and 'started' row is recorded, but post-launch 'succeeded' audit write failed: ${errorMessage(e)}`;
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

  async function listGovernedSubagentsDirs(oboRunSql: SqlRunner, oboApiCall?: ApiCall): Promise<SubagentsDirsResponse> {
    await resolveCurrentUserObo(oboRunSql);
    const effectiveOboApiCall = requireOboApiCall(oboApiCall);
    if (!PLAIN_CATALOG_RE.test(env.catalog) || !SUBAGENT_TARGET_ENV_RE.test(env.target)) {
      return { dirs: [] };
    }

    const listDir =
      deps.listSubagentsDir ?? ((dirPath: string) => listVolumeDirEntriesObo(effectiveOboApiCall, dirPath));
    const roots: Array<{ rootPath: string; source: 'applied_inputs' | 'study_config' }> = [];

    try {
      const rec = await readInstallRecord(effectiveOboApiCall, env.kitFolder, env.catalog);
      const digest = rec.ok ? rec.record?.inputsDigest : null;
      if (digest && /^[0-9a-f]{64}$/.test(digest)) {
        roots.push({
          rootPath: `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}/evals/harbor/envs/${env.target}/subagents`,
          source: 'applied_inputs',
        });
        roots.push({
          rootPath: `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}/subagents`,
          source: 'applied_inputs',
        });
      }
    } catch {
      // Applied inputs record unavailable; fall through to study_config root.
    }
    roots.push({
      rootPath: `/Volumes/${env.catalog}/cap_evals/study_config/subagents`,
      source: 'study_config',
    });

    const discovered: SubagentsDirOption[] = [];
    const seenPaths = new Set<string>();
    for (const root of roots) {
      let children: SubagentsDirEntry[];
      try {
        children = await listDir(root.rootPath);
      } catch (e) {
        if (classifyDatabricksError(e) === 'not_found') continue;
        continue;
      }
      for (const child of children) {
        if (!child.is_directory || !SUBAGENT_SLUG_RE.test(child.name)) continue;
        const candidatePath = `${root.rootPath}/${child.name}`;
        if (seenPaths.has(candidatePath)) continue;
        if (!parseGovernedSubagentsDir(candidatePath, env.catalog, env.target)) continue;
        let filesEntries: SubagentsDirEntry[];
        try {
          filesEntries = await listDir(candidatePath);
        } catch {
          continue;
        }
        if (filesEntries.length === 0) continue;
        if (filesEntries.some((f) => f.is_directory || !SUBAGENT_FILENAME_RE.test(f.name))) continue;
        seenPaths.add(candidatePath);
        discovered.push({
          path: candidatePath,
          slug: child.name,
          source: root.source,
          files: filesEntries.map((f) => f.name).sort(),
        });
      }
    }

    discovered.sort((a, b) => a.slug.localeCompare(b.slug) || a.path.localeCompare(b.path));
    return { dirs: discovered };
  }

  async function listGovernedByoOverlays(
    oboRunSql: SqlRunner,
    oboApiCall?: ApiCall
  ): Promise<GovernedByoOverlaysResponse> {
    const { dirs: subagentsDirs } = await listGovernedSubagentsDirs(oboRunSql, oboApiCall);
    const effectiveOboApiCall = requireOboApiCall(oboApiCall);
    if (!PLAIN_CATALOG_RE.test(env.catalog) || !SUBAGENT_TARGET_ENV_RE.test(env.target)) {
      return {
        subagentsDirs,
        instructionsFiles: [],
        claudeDropinsDirs: [],
        commandConfigDirs: [],
        commandRequirementsFiles: [],
        commandWheelhouseDirs: [],
      };
    }

    const listDir =
      deps.listSubagentsDir ?? ((dirPath: string) => listVolumeDirEntriesObo(effectiveOboApiCall, dirPath));
    const baseRoots: Array<{ rootPath: string; source: 'applied_inputs' | 'study_config' }> = [];
    try {
      const rec = await readInstallRecord(effectiveOboApiCall, env.kitFolder, env.catalog);
      const digest = rec.ok ? rec.record?.inputsDigest : null;
      if (digest && /^[0-9a-f]{64}$/.test(digest)) {
        baseRoots.push({
          rootPath: `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}/evals/harbor/envs/${env.target}`,
          source: 'applied_inputs',
        });
        baseRoots.push({
          rootPath: `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}`,
          source: 'applied_inputs',
        });
      }
    } catch {
      // Fall through to study_config root.
    }
    baseRoots.push({
      rootPath: `/Volumes/${env.catalog}/cap_evals/study_config`,
      source: 'study_config',
    });

    const safeList = async (dirPath: string): Promise<SubagentsDirEntry[]> => {
      try {
        return await listDir(dirPath);
      } catch {
        return [];
      }
    };

    const instructionsFiles: GovernedOverlayOption[] = [];
    const claudeDropinsDirs: GovernedOverlayOption[] = [];
    const commandConfigDirs: GovernedOverlayOption[] = [];
    const commandRequirementsFiles: GovernedOverlayOption[] = [];
    const commandWheelhouseDirs: GovernedOverlayOption[] = [];
    const seen = new Set<string>();
    const pushUnique = (
      bucket: GovernedOverlayOption[],
      kind: GovernedOverlayArtifactKind,
      fullPath: string,
      label: string,
      source: 'applied_inputs' | 'study_config'
    ) => {
      const key = `${kind}\0${fullPath}`;
      if (seen.has(key)) return;
      if (!parseGovernedOverlayPath(fullPath, env.catalog, env.target, kind)) return;
      seen.add(key);
      bucket.push({ path: fullPath, label, source });
    };

    for (const root of baseRoots) {
      // instructions/*.md and instructions/<slug>/*.md
      for (const entry of await safeList(`${root.rootPath}/instructions`)) {
        if (!entry.is_directory && entry.name.toLowerCase().endsWith('.md')) {
          pushUnique(
            instructionsFiles,
            'instructions_file',
            `${root.rootPath}/instructions/${entry.name}`,
            entry.name,
            root.source
          );
        } else if (entry.is_directory && SUBAGENT_SLUG_RE.test(entry.name)) {
          for (const sub of await safeList(`${root.rootPath}/instructions/${entry.name}`)) {
            if (!sub.is_directory && sub.name.toLowerCase().endsWith('.md')) {
              pushUnique(
                instructionsFiles,
                'instructions_file',
                `${root.rootPath}/instructions/${entry.name}/${sub.name}`,
                `${entry.name}/${sub.name}`,
                root.source
              );
            }
          }
        }
      }
      // dropins/<slug> and claude_dropins/<slug>
      for (const folder of ['dropins', 'claude_dropins'] as const) {
        for (const entry of await safeList(`${root.rootPath}/${folder}`)) {
          if (!entry.is_directory || !SUBAGENT_SLUG_RE.test(entry.name)) continue;
          const dirPath = `${root.rootPath}/${folder}/${entry.name}`;
          const files = await safeList(dirPath);
          if (files.length === 0) continue;
          if (files.some((f) => f.is_directory || validateClaudeDropinFilename(f.name) !== null)) continue;
          pushUnique(claudeDropinsDirs, 'claude_dropins_dir', dirPath, entry.name, root.source);
        }
      }
      // byo/<slug> (may contain config/, dropins/, wheelhouse/, *.lock|*.txt, or direct files)
      for (const entry of await safeList(`${root.rootPath}/byo`)) {
        if (!entry.is_directory || !SUBAGENT_SLUG_RE.test(entry.name)) continue;
        const slugDir = `${root.rootPath}/byo/${entry.name}`;
        const children = await safeList(slugDir);
        if (children.length === 0) continue;
        const hasConfigSubdir = children.some((c) => c.is_directory && c.name === 'config');
        if (hasConfigSubdir) {
          const cfgFiles = await safeList(`${slugDir}/config`);
          if (cfgFiles.length > 0) {
            pushUnique(
              commandConfigDirs,
              'command_config_dir',
              `${slugDir}/config`,
              `${entry.name}/config`,
              root.source
            );
          }
        } else {
          pushUnique(commandConfigDirs, 'command_config_dir', slugDir, entry.name, root.source);
        }
        if (children.some((c) => c.is_directory && c.name === 'dropins')) {
          const dFiles = await safeList(`${slugDir}/dropins`);
          if (
            dFiles.length > 0 &&
            !dFiles.some((f) => f.is_directory || validateClaudeDropinFilename(f.name) !== null)
          ) {
            pushUnique(
              claudeDropinsDirs,
              'claude_dropins_dir',
              `${slugDir}/dropins`,
              `${entry.name}/dropins`,
              root.source
            );
          }
        }
        if (children.some((c) => c.is_directory && c.name === 'wheelhouse')) {
          const wFiles = await safeList(`${slugDir}/wheelhouse`);
          if (wFiles.length > 0) {
            pushUnique(
              commandWheelhouseDirs,
              'command_pip_find_links',
              `${slugDir}/wheelhouse`,
              `${entry.name}/wheelhouse`,
              root.source
            );
          }
        }
        for (const c of children) {
          if (!c.is_directory && /\.(?:lock|txt)$/i.test(c.name)) {
            pushUnique(
              commandRequirementsFiles,
              'command_setup_requirements',
              `${slugDir}/${c.name}`,
              `${entry.name}/${c.name}`,
              root.source
            );
          }
        }
      }
      // requirements/*.lock|*.txt
      for (const entry of await safeList(`${root.rootPath}/requirements`)) {
        if (!entry.is_directory && /\.(?:lock|txt)$/i.test(entry.name)) {
          pushUnique(
            commandRequirementsFiles,
            'command_setup_requirements',
            `${root.rootPath}/requirements/${entry.name}`,
            entry.name,
            root.source
          );
        }
      }
      // wheelhouse/<slug>
      for (const entry of await safeList(`${root.rootPath}/wheelhouse`)) {
        if (!entry.is_directory || !SUBAGENT_SLUG_RE.test(entry.name)) continue;
        const wFiles = await safeList(`${root.rootPath}/wheelhouse/${entry.name}`);
        if (wFiles.length > 0) {
          pushUnique(
            commandWheelhouseDirs,
            'command_pip_find_links',
            `${root.rootPath}/wheelhouse/${entry.name}`,
            entry.name,
            root.source
          );
        }
      }
    }

    const byLabel = (a: GovernedOverlayOption, b: GovernedOverlayOption) =>
      a.label.localeCompare(b.label) || a.path.localeCompare(b.path);
    instructionsFiles.sort(byLabel);
    claudeDropinsDirs.sort(byLabel);
    commandConfigDirs.sort(byLabel);
    commandRequirementsFiles.sort(byLabel);
    commandWheelhouseDirs.sort(byLabel);

    return {
      subagentsDirs,
      instructionsFiles,
      claudeDropinsDirs,
      commandConfigDirs,
      commandRequirementsFiles,
      commandWheelhouseDirs,
    };
  }

  return {
    getStatus,
    listGovernedSubagentsDirs,
    listGovernedByoOverlays,
    prepareLaunchEval,
    confirmLaunchEval,
  };
}
