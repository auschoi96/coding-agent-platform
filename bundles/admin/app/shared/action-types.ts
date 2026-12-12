// Closed App Actions contract & shared types (Release L).
// Security invariant: ZERO arbitrary URL, HTTP method, job_id, or free-form job_parameters bag.

export const ALLOWED_APP_ACTIONS = ['launch_eval_run'] as const;
export type AppActionName = (typeof ALLOWED_APP_ACTIONS)[number];

export const ALLOWED_EVAL_JOB_KEYS = ['cap_harbor_regression', 'cap_harbor_codex'] as const;
export type EvalJobKey = (typeof ALLOWED_EVAL_JOB_KEYS)[number];

export const ALLOWED_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof ALLOWED_REASONING_EFFORTS)[number];

export const ALLOWED_EVAL_SUITE_ROLES = ['value', 'guard', 'diagnostic'] as const;
export type EvalSuiteRole = (typeof ALLOWED_EVAL_SUITE_ROLES)[number];

export const ALLOWED_PRE_REGISTERED_CLAIMS = ['better', 'safe'] as const;
export type EvalPreRegisteredClaim = (typeof ALLOWED_PRE_REGISTERED_CLAIMS)[number];

export const MAX_MEASUREMENT_GROUP_SUITES = 3;

export type AppActionErrorCode =
  | 'RUN_NOW_FAILED'
  | 'MISSING_RUN_ID'
  | 'DAILY_CAP_RACE'
  | 'ACTIVE_RUN_RACE'
  | 'ACTIVE_RUN_CHECK_FAILED'
  | 'JOB_IDENTITY_MISMATCH'
  | 'PARTIAL_GROUP_LAUNCH';

export const MAX_EVAL_ATTEMPTS = 5;
export const MAX_EVAL_CONCURRENT = 4;
/** Mirrors `evals/harbor/cap_harbor/arms.py:MAX_CANDIDATES` (up to 3 candidate arms + 1 `current` arm = 4 total). */
export const MAX_EVAL_CANDIDATE_ARMS = 3;
export const MULTI_ARM_TRADEOFF_NOTE = 'More arms mean more trials and a stricter regression test.';
export const MAX_EVAL_SPEND_CAP_USD = 1000;
export const MAX_SUITE_PATH_CHARS = 200;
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

export interface EvalArmSpec {
  name: string;
  model?: string;
  skills?: string;
  mcp_servers?: string;
  variant?: string;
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
  reasoning_effort?: ReasoningEffort;
  reason?: string;
  target_part?: string;
}

export interface PrepareActionRequest {
  action_name: AppActionName;
  params: LaunchEvalRunInput;
}

export interface ActionConfirmCardData {
  action_name: AppActionName;
  job_key: EvalJobKey;
  target_resource: string;
  suite: string;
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
}

export interface PrepareActionResponse {
  confirm_token: string;
  confirm_token_id: string;
  expires_at: string;
  card: ActionConfirmCardData;
}

export interface ConfirmActionRequest {
  confirm_token: string;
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
  job_key: EvalJobKey;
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
}

export interface FreshGateResultsResponse {
  rows: Record<string, unknown>[];
  fetched_at: string;
  run_id: string;
}
