// Closed App Actions contract & shared types (Release L).
// Security invariant: ZERO arbitrary URL, HTTP method, job_id, or free-form job_parameters bag.

export const ALLOWED_APP_ACTIONS = ['launch_eval_run', 'launch_known_answer'] as const;
export type AppActionName = (typeof ALLOWED_APP_ACTIONS)[number];

export const ALLOWED_EVAL_JOB_KEYS = ['cap_harbor_regression', 'cap_harbor_codex'] as const;
export type EvalJobKey = (typeof ALLOWED_EVAL_JOB_KEYS)[number];

// Guided suites omit model overrides. The server checks this contract against
// the deployed runner and the reviewed agent configuration before dispatch.
export function studioRunnerModel(job: EvalJobKey, catalog: string) {
  return job === 'cap_harbor_codex'
    ? `openai/${catalog}.cap_gateway.coding_codex`
    : `anthropic/${catalog}.cap_gateway.coding_default`;
}

export const ALLOWED_KNOWN_ANSWER_JOB_KEYS = ['cap_known_answer'] as const;
export type KnownAnswerJobKey = (typeof ALLOWED_KNOWN_ANSWER_JOB_KEYS)[number];

export type BrokerJobKey = EvalJobKey | KnownAnswerJobKey;

/** Closed single-window calibration arm roster (Studio P4-1; strictly zero study arms allowed). */
export const ALLOWED_CALIBRATION_ARM_NAMES = ['aa-null', 'known-bad', 'known-good-oracle-hint'] as const;
export type CalibrationArmName = (typeof ALLOWED_CALIBRATION_ARM_NAMES)[number];

export const ALLOWED_ARM_AGENTS = ['claude-code', 'codex', 'command'] as const;
export type ArmAgentKind = (typeof ALLOWED_ARM_AGENTS)[number];

export const ALLOWED_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof ALLOWED_REASONING_EFFORTS)[number];

export const ALLOWED_EVAL_SUITE_ROLES = ['value', 'guard', 'diagnostic'] as const;
export type EvalSuiteRole = (typeof ALLOWED_EVAL_SUITE_ROLES)[number];

export const ALLOWED_PRE_REGISTERED_CLAIMS = ['better', 'safe'] as const;
export type EvalPreRegisteredClaim = (typeof ALLOWED_PRE_REGISTERED_CLAIMS)[number];

export const ALLOWED_STUDY_RUN_KINDS = ['calibration', 'measurement'] as const;
export type StudyRunKind = (typeof ALLOWED_STUDY_RUN_KINDS)[number];

export interface StudyLaunchBinding {
  /** Derived from the verified seal. A launch request cannot opt itself into this mode. */
  measurement_mode?: 'pilot';
  /** Derived by the broker from the sealed plan. Never accepted as a request parameter. */
  ontology_access?: string;
  study_id: string;
  study_revision: number;
  value_card_digest: string;
  study_lock_digest: string;
  study_suite_digest?: string;
  study_run_kind: StudyRunKind;
}

export const MAX_MEASUREMENT_GROUP_SUITES = 3;

export type AppActionErrorCode =
  | 'RUN_NOW_FAILED'
  | 'MISSING_RUN_ID'
  | 'DAILY_CAP_RACE'
  | 'ACTIVE_RUN_RACE'
  | 'ACTIVE_RUN_CHECK_FAILED'
  | 'GATEWAY_CONFIG_DRIFT'
  | 'JOB_IDENTITY_MISMATCH'
  | 'PARTIAL_GROUP_LAUNCH'
  | 'STUDY_PLAN_DRIFT';

export const MAX_EVAL_ATTEMPTS = 5;
export const MAX_EVAL_CONCURRENT = 4;
/** Mirrors `evals/harbor/cap_harbor/arms.py:MAX_CANDIDATES` (up to 3 candidate arms + 1 `current` arm = 4 total). */
export const MAX_EVAL_CANDIDATE_ARMS = 3;
export const MULTI_ARM_TRADEOFF_NOTE = 'More arms mean more trials and a stricter regression test.';
export const MAX_EVAL_SPEND_CAP_USD = 1000;
export const MAX_SUITE_PATH_CHARS = 200;
export const MAX_SUBAGENTS_DIR_CHARS = 300;
export const MAX_BYO_ARGV_JSON_CHARS = 4096;
export const MAX_BYO_ARGV_ITEMS = 64;
export const MAX_BYO_ENV_ALLOWLIST_ITEMS = 32;
export const MAX_REASON_CHARS = 160;
export const MAX_ARM_NAME_CHARS = 40;

export const APP_ACTIONS_AUDIT_NOTICE =
  'Recorded in cap_obs.app_actions_v1 under your identity; everyone in obs_readers can see who clicked what.';

export const SPEND_COUNTING_NOTE = "today's spend counts every launch started";

export const UNKNOWN_COST_WARNING = 'Estimated cost is unknown — unpriced models are never treated as $0';

export function formatUsdCompact(usd: number): string {
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}

export function formatUnknownCostWarning(
  maxLaunchUsd: number,
  dailyUsdCap: number,
  opts?: { unshippedSuite?: boolean }
): string {
  const launches = Math.floor(dailyUsdCap / maxLaunchUsd);
  const unit = launches === 1 ? 'launch' : 'launches';
  const prefix = opts?.unshippedSuite ? "Cost unknown (this suite isn't one the release ships)" : 'Cost unknown';
  return `${prefix}: counted as ${formatUsdCompact(maxLaunchUsd)}. With the daily cap that allows ${launches} ${unit} per 24 hours; a launch that fails to start still counts (refusals before the 'started' row are free); the real cost can be higher.`;
}

// Keep the component policy and its separate Harbor baseline slot together.
export const EXPLICIT_COMPONENTS = { shipped_components: 'none', variant: 'study:explicit-components' } as const;

// Exact mirror of evals/harbor/cap_harbor/arms.py KEYS (allow_apt_venv / command_allow_apt_venv strictly excluded).
export const ALLOWED_ARM_SPEC_KEYS: ReadonlySet<string> = new Set<keyof EvalArmSpec>([
  'name',
  'agent',
  'model',
  'skills',
  'mcp_servers',
  'runtime_image',
  'sdk_package',
  'mcp_tools',
  'reader_pair',
  'variant',
  'subagents_dir',
  'instructions_file',
  'claude_dropins_dir',
  'command_argv_json',
  'command_setup_requirements',
  'command_pip_find_links',
  'command_config_dir',
  'command_env_allowlist',
]);

export interface EvalArmSpec {
  name: string;
  /** Optional per-arm agent override (`claude-code` | `codex` | `command`; matches `cap_harbor/arms.py`). */
  agent?: ArmAgentKind;
  model?: string;
  skills?: string;
  mcp_servers?: string;
  /** Isolated study candidates only. The SDK and image travel together, separately from MCP tools. */
  runtime_image?: string;
  sdk_package?: string;
  mcp_tools?: string;
  /** Digest of the administrator's approved reader assignment. Never an identity or a path. */
  reader_pair?: string;
  variant?: string;
  /** Governed Claude Code subagents directory mounted 0444 under $CLAUDE_CONFIG_DIR/agents/ (Claude Code only). */
  subagents_dir?: string;
  /** Governed Claude Code lead instructions `.md` file mounted 0444 at $CLAUDE_CONFIG_DIR/CLAUDE.md (Claude Code only). */
  instructions_file?: string;
  /** Governed extra Claude Code drop-ins directory (`5[6-9]-*.json`, `56-trial-attribution.json` reserved). */
  claude_dropins_dir?: string;
  /** For `agent: 'command'` (BYO): JSON array of argv strings (argv[0] under `/opt/` or `/usr/local/bin/`, no shell, no `..`). */
  command_argv_json?: string;
  /** For `agent: 'command'` (BYO): optional governed hash-pinned requirements lockfile path. */
  command_setup_requirements?: string;
  /** For `agent: 'command'` (BYO): optional governed air-gapped wheelhouse directory path. */
  command_pip_find_links?: string;
  /** For `agent: 'command'` (BYO): optional governed overlay directory copied into `/etc/cap-byo-agent/config/`. */
  command_config_dir?: string;
  /** For `agent: 'command'` (BYO): optional non-secret `KEY=VALUE` env allowlist entries. */
  command_env_allowlist?: string[];
}

export interface SubagentsDirOption {
  /** Full governed Volume directory path under applied inputs overlay or study_config volume. */
  path: string;
  /** Lowercase slug directory name (`[a-z0-9][a-z0-9_-]{0,63}`). */
  slug: string;
  /** Governed overlay source. */
  source: 'applied_inputs' | 'study_config';
  /** Sorted lowercase `.md` subagent filenames found inside the directory. */
  files: string[];
}

export interface SubagentsDirsResponse {
  dirs: SubagentsDirOption[];
}

export interface GovernedOverlayOption {
  /** Full governed Volume path under applied inputs overlay or study_config volume. */
  path: string;
  /** Human-readable short slug/filename label. */
  label: string;
  /** Governed overlay source. */
  source: 'applied_inputs' | 'study_config';
}

export interface GovernedByoOverlaysResponse {
  subagentsDirs: SubagentsDirOption[];
  instructionsFiles: GovernedOverlayOption[];
  claudeDropinsDirs: GovernedOverlayOption[];
  commandConfigDirs: GovernedOverlayOption[];
  commandRequirementsFiles: GovernedOverlayOption[];
  commandWheelhouseDirs: GovernedOverlayOption[];
}

export interface SuiteLaunchSpec {
  suite: string;
  role: EvalSuiteRole;
  guard_catch_15pt?: number;
  false_approve_rate?: number;
  false_block_rate?: number;
  guard_false_alarm_rate?: number;
}

export interface LaunchEvalRunInput {
  job_key: EvalJobKey;
  suite: string;
  /** Reviewed coding-agent config snapshot (Parts history treeInputs). Broker only. */
  gateway_config_inputs?: string;
  /** Only for calibration and measurement of a sealed study that excludes published components. */
  shipped_components?: 'none';
  /** E8-launch: 1..3 suites launched as one same-window measurement group (`launch_mode = measure_first`). */
  suites?: SuiteLaunchSpec[];
  /** E8-launch: pre-registered claim fixed before launch (`better` | `safe`; defaults to `better`). */
  pre_registered_claim?: EvalPreRegisteredClaim;
  arms: EvalArmSpec[];
  attempts: number;
  n_concurrent: number;
  model?: string;
  skills?: string;
  mcp_servers?: string;
  variant?: string;
  /** Optional top-level governed Claude Code subagents directory (cap_harbor_regression only). */
  subagents_dir?: string;
  reasoning_effort?: ReasoningEffort;
  /** Studio P4-1: non-circular Step 8 single-window calibration launch (`aa-null`, `known-bad`, optional `known-good-oracle-hint`; zero study arms). */
  calibration_mode?: boolean;
  /** next12 study-run binding: locked study identity verified at BOTH prepare and confirm against study_specs_v1 (+ study_calibration_v1 for measurement). */
  study_id?: string;
  study_revision?: number;
  value_card_digest?: string;
  study_lock_digest?: string;
  study_suite_digest?: string;
  study_run_kind?: StudyRunKind;
  reason?: string;
  target_part?: string;
}

export interface LaunchKnownAnswerInput {
  job_key: KnownAnswerJobKey;
  suite: string;
  check_id?: string;
  suite_digest?: string;
  dry_run?: boolean;
  study_id?: string;
  study_revision?: number;
  value_card_digest?: string;
  study_lock_digest?: string;
  reason?: string;
}

export type PrepareActionRequest =
  | { action_name: 'launch_eval_run'; params: LaunchEvalRunInput; studio_once?: true; studio_suite?: true }
  | { action_name: 'launch_known_answer'; params: LaunchKnownAnswerInput; studio_once?: true };

export interface ActionConfirmCardData {
  action_name: AppActionName;
  /** This guided decision can dispatch only once per sealed study revision. */
  studio_once?: true;
  /** Server-issued reservation for a guided, current-installation suite review. */
  studio_suite_key?: string;
  previous_suite_run_id?: string | null;
  /** May differ after a per-part rollback into a new installed tree. */
  gateway_config_inputs?: string;
  installed_inputs_digest?: string;
  /** Guided study reviews bind the installed release and suite size even when model prices are unknown. */
  installed_release?: string;
  task_count?: number;
  job_key: BrokerJobKey;
  target_resource: string;
  suite: string;
  subagents_dir?: string;
  arms: EvalArmSpec[];
  attempts: number;
  n_concurrent: number;
  estimated_cost_usd: number | null;
  cost_basis_note: string;
  spend_counting_note: string;
  requires_unknown_cost_ack: boolean;
  unknown_cost_warning: string | null;
  reason: string | null;
  target_part: string | null;
  params_sha256: string;
  params_summary: string;
  clicked_by: string;
  audit_notice: string;
  daily_spent_usd: number;
  daily_cap_usd: number;
  max_launch_usd: number;
  has_invisible_unicode: boolean;
  expires_at: string;
  trial_only_model_notes?: string[];
  suites?: SuiteLaunchSpec[];
  pre_registered_claim?: EvalPreRegisteredClaim;
  measurement_group_roles?: string;
  calibration_mode?: boolean;
  study_binding?: StudyLaunchBinding;
  check_id?: string;
  suite_digest?: string;
  dry_run?: boolean;
}

export interface PrepareActionResponse {
  confirm_token: string;
  confirm_token_id: string;
  expires_at: string;
  card: ActionConfirmCardData;
}

export interface ConfirmActionRequest {
  confirm_token: string;
  studio_once?: true;
  acknowledge_unknown_cost?: boolean;
}

export interface ChildRunResult {
  suite: string;
  role: EvalSuiteRole;
  run_id: string;
  result_ref: string | null;
}

export interface FailedChildLaunch {
  suite: string;
  role: EvalSuiteRole;
  error: string;
}

export interface ChildCancelResult {
  suite: string;
  role: EvalSuiteRole;
  run_id: string;
  cancelled: boolean;
  error?: string;
}

export interface ConfirmActionResponse {
  action_id: string;
  action_name: AppActionName;
  job_key: BrokerJobKey;
  job_id: string;
  run_id: string;
  result_ref: string | null;
  estimated_cost_usd: number | null;
  audit_warning?: string;
  measurement_group?: string;
  measurement_group_roles?: string;
  child_runs?: ChildRunResult[];
  failed_children?: FailedChildLaunch[];
  cancel_results?: ChildCancelResult[];
  partial_launch?: boolean;
}

export interface AppActionsStatusResponse {
  allowEvalLaunch: boolean;
  maxLaunchUsd: number | null;
  dailyUsdCap: number | null;
  dailySpentUsd: number;
  dailyRemainingUsd: number | null;
  auditTableReady: boolean;
  problem: string | null;
}

export interface UnicodeSegment {
  text: string;
  isInvisible: boolean;
  codePointHex?: string;
}

const DEFAULT_IGNORABLE_RE = /^\p{Default_Ignorable_Code_Point}$/u;
const FORMAT_CF_RE = /^\p{Cf}$/u;
const PRIVATE_USE_CO_RE = /^\p{Co}$/u;

export function isInvisibleOrPrivateUnicode(codePoint: number): boolean {
  // Tag block U+E0000..U+E007F plus all Default_Ignorable_Code_Point (CGJ U+034F, VS16 U+FE0F,
  // variation selectors U+E0100..U+E01EF, Hangul fillers U+3164/U+FFA0, Cf) and Private-Use (Co).
  if (codePoint >= 0xe0000 && codePoint <= 0xe007f) return true;
  const ch = String.fromCodePoint(codePoint);
  return DEFAULT_IGNORABLE_RE.test(ch) || FORMAT_CF_RE.test(ch) || PRIVATE_USE_CO_RE.test(ch);
}

export function formatCodePointTag(codePoint: number): string {
  const hex = codePoint.toString(16).toUpperCase().padStart(4, '0');
  return `<U+${hex}>`;
}

export function segmentInvisibleUnicode(input: string): UnicodeSegment[] {
  const segments: UnicodeSegment[] = [];
  let plain = '';
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isInvisibleOrPrivateUnicode(cp)) {
      if (plain) {
        segments.push({ text: plain, isInvisible: false });
        plain = '';
      }
      const tag = formatCodePointTag(cp);
      segments.push({ text: tag, isInvisible: true, codePointHex: tag });
    } else {
      plain += ch;
    }
  }
  if (plain) {
    segments.push({ text: plain, isInvisible: false });
  }
  return segments;
}

export function escapeInvisibleUnicode(input: string): {
  escaped: string;
  count: number;
  hasInvisible: boolean;
} {
  let escaped = '';
  let count = 0;
  for (const seg of segmentInvisibleUnicode(input)) {
    if (seg.isInvisible) {
      count += 1;
    }
    escaped += seg.text;
  }
  return { escaped, count, hasInvisible: count > 0 };
}

export function hasInvisibleUnicode(input: string): boolean {
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isInvisibleOrPrivateUnicode(cp)) {
      return true;
    }
  }
  return false;
}

export function hasAsciiControlChars(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const REJUDGE_ALLOWED_JOB_NAMES = ['cap-harbor-regression', 'cap-harbor-codex', 'cap-harbor-terminus'] as const;
export type RejudgeAllowedJobName = (typeof REJUDGE_ALLOWED_JOB_NAMES)[number];

const DATABRICKS_EVAL_RUN_ID_RE = /^job-([1-9][0-9]{0,17})(?:-[a-z][a-z0-9-]{0,39})?$/;

/**
 * Extract the parent Databricks Jobs numeric run_id from a `harbor_gate_results.run_id`
 * (`job-<digits>` or `job-<digits>-<arm>`). Returns null for non-Job run IDs.
 */
export function parseDatabricksEvalRunId(runId: string): number | null {
  if (typeof runId !== 'string') return null;
  const trimmed = runId.trim();
  const match = DATABRICKS_EVAL_RUN_ID_RE.exec(trimmed);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export interface RejudgeRequest {
  run_id: string;
}

export interface RejudgeResponse {
  run_id: string;
  databricks_run_id: number;
  repair_id: number | null;
  job_name: RejudgeAllowedJobName;
  run_page_url: string | null;
  repaired_tasks: readonly ['gate'];
  previous_repair_id: number | null;
}

export const WATCH_TOKEN_REJECTED_CODE = 'watch_token_rejected' as const;

export interface RejudgeStatusResponse {
  databricks_run_id: number;
  job_name: RejudgeAllowedJobName;
  life_cycle_state: string;
  result_state: string | null;
  state_message: string | null;
  run_page_url: string | null;
  done: boolean;
  succeeded: boolean;
  start_time?: number | null;
  end_time?: number | null;
  watch_token?: string;
}

export interface FreshGateResultsResponse {
  rows: Record<string, unknown>[];
  fetched_at: string;
  run_id: string;
}
