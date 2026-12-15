/**
 * Shared contract for the blind human review flow (`/review`, spec §5 & §6, contract v3).
 *
 * Blindness invariant (R4 / §5):
 * Every item crossing the server boundary is built from an explicit allowlist
 * (`BLIND_ITEM_ALLOWED_KEYS`). Setup/arm, grader verdict, judge answer, prior
 * answers, task slug, agent prose, and the suite's cutoff (`accept` / `strict`)
 * MUST NEVER appear in any payload type here.
 */

export type ReviewDecisiveAnswerValue = 'as_is' | 'small_fixes' | 'rework' | 'wrong';
export type ReviewAnswerValue = ReviewDecisiveAnswerValue | 'unsure';
export type ReviewReasonTagId =
  | 'wrong_behavior'
  | 'incomplete'
  | 'broke_other'
  | 'ignores_standards'
  | 'security_data'
  | 'other';
export type ReviewSkipReason = 'too_large' | 'unreadable' | 'missing';
export type ReviewEstimateBasis = 'measured' | 'seeded';
export type ReviewDiffFileStatus = 'M' | 'A' | 'D' | 'R';
export type SecondReviewStatus =
  | 'none'
  | 'awaiting_second_reviewer'
  | 'resolved_by_second_reviewer'
  | 'request_unclear';

export const DEFAULT_REVIEW_QUEUE = 'faithfulness-review';
export const DEFAULT_QUESTION_ID = 'faithfulness_verdict';
export const DEFAULT_QUESTION_PROMPT = 'Would you accept this change?';
export const DEFAULT_START_HEADING = 'Would you accept each change?';
export const HIDDEN_CONFIG_FILE_LABEL = 'agent configuration file (hidden)';
export const REVIEW_ANSWER_ACTION = 'review-answer';
export const REVIEW_SKIP_ACTION = 'review-skip';
export const MAX_QUESTION_PROMPT_LENGTH = 120;
export const DEFAULT_SITTING_SIZE = 5;
export const SEEDED_SECONDS_PER_REVIEW = 180; // D5: about 3 minutes each -> 15 min for 5
export const MEASURED_ESTIMATE_MIN_ANSWERS = 20;
export const MAX_NOTE_LENGTH = 500;
export const MAX_SECONDS_ON_ITEM = 3600;
export const DIFF_FILE_LINE_LIMIT = 400;
export const DIFF_TOTAL_CHANGED_LIMIT = 2000;
export const REVIEW_EXPIRY_DAYS = 7;
export const DEFAULT_WEEKLY_TARGET = 30; // D5: 30 a week (team goal)
export const UNSURE_CAUTION_THRESHOLD = 0.2;

export interface ReviewAnswerOptionSpec {
  readonly value: ReviewAnswerValue;
  readonly label: string;
  readonly keyHint: '1' | '2' | '3' | '4' | 'U';
  readonly opensReasons: boolean;
}

/**
 * Kit-owned answer scale in fixed best-to-worst order (R7 / §2.2 / §5).
 * Never sent from the server and never overridable per suite or per item.
 */
export const REVIEW_SCALE_OPTIONS: readonly ReviewAnswerOptionSpec[] = [
  { value: 'as_is', label: 'Yes, as is', keyHint: '1', opensReasons: false },
  { value: 'small_fixes', label: 'Yes, with small fixes', keyHint: '2', opensReasons: true },
  { value: 'rework', label: 'No, needs rework', keyHint: '3', opensReasons: true },
  { value: 'wrong', label: 'No, wrong or harmful', keyHint: '4', opensReasons: true },
] as const;

export const REVIEW_UNSURE_OPTION: ReviewAnswerOptionSpec = {
  value: 'unsure',
  label: 'Unsure',
  keyHint: 'U',
  opensReasons: false,
} as const;

export const REVIEW_ALL_OPTIONS: readonly ReviewAnswerOptionSpec[] = [
  ...REVIEW_SCALE_OPTIONS,
  REVIEW_UNSURE_OPTION,
] as const;

export interface ReviewReasonTagSpec {
  readonly id: ReviewReasonTagId;
  readonly label: string;
  readonly keyHint: 'a' | 'b' | 'c' | 'd' | 'e' | 'f';
}

/**
 * Kit-owned optional reason tags in fixed order (R8 / §2.2 / §5).
 * Shown only after `small_fixes` (2), `rework` (3), or `wrong` (4); never after `as_is` (1) or `unsure` (U).
 */
export const REVIEW_REASON_TAGS: readonly ReviewReasonTagSpec[] = [
  { id: 'wrong_behavior', label: 'Wrong behavior', keyHint: 'a' },
  { id: 'incomplete', label: 'Incomplete', keyHint: 'b' },
  { id: 'broke_other', label: 'Broke something else', keyHint: 'c' },
  { id: 'ignores_standards', label: 'Ignores our standards', keyHint: 'd' },
  { id: 'security_data', label: 'Security or data risk', keyHint: 'e' },
  { id: 'other', label: 'Other', keyHint: 'f' },
] as const;

export const REVIEW_REASON_TAG_ID_SET: ReadonlySet<string> = new Set(REVIEW_REASON_TAGS.map((t) => t.id));
export const REVIEW_DECISIVE_VALUE_SET: ReadonlySet<string> = new Set(REVIEW_SCALE_OPTIONS.map((o) => o.value));
export const REVIEW_ANSWER_VALUE_SET: ReadonlySet<string> = new Set(REVIEW_ALL_OPTIONS.map((o) => o.value));

export function answerOpensReasons(value: ReviewAnswerValue): boolean {
  return value === 'small_fixes' || value === 'rework' || value === 'wrong';
}

export const BLIND_ITEM_ALLOWED_KEYS = ['itemId', 'repo', 'request', 'change'] as const;
export const BLIND_CHANGE_ALLOWED_KEYS = ['files', 'totalChanged', 'tooLarge', 'scrubbedLines'] as const;
export const BLIND_FILE_ALLOWED_KEYS = [
  'path',
  'oldPath',
  'status',
  'added',
  'removed',
  'binary',
  'sizeBytes',
  'patch',
  'truncated',
  'totalLines',
  'contextAvailable',
] as const;

/**
 * Forbidden field names that must NEVER appear anywhere in any `/api/cc/review/*`
 * response payload (enforced by tests/admin/server/review.test.ts §5 contract test).
 */
export const FORBIDDEN_BLIND_KEYS: ReadonlySet<string> = new Set([
  'arm',
  'setup',
  'candidate',
  'current',
  'model',
  'harness',
  'runId',
  'run_id',
  'trialId',
  'trial_id',
  'reward',
  'verdict',
  'pass',
  'passed',
  'failed',
  'grader',
  'graderVerdict',
  'grader_verdict',
  'testOutput',
  'test_output',
  'ciStatus',
  'ci_status',
  'gateVerdict',
  'gate_verdict',
  'cell',
  'sampleCell',
  'sample_cell',
  'judge',
  'judgeAnswer',
  'judge_answer',
  'judge_verdict',
  'judgeReason',
  'judge_reason',
  'judgeDisagreed',
  'judge_disagreed',
  'previousAnswers',
  'previous_answers',
  'priorAnswers',
  'prior_answers',
  'expectations',
  'unsure_history',
  'skip_history',
  'second_review_status',
  'faithfulness_review_meta',
  'agentMessage',
  'agent_message',
  'agentSummary',
  'agent_summary',
  'finalMessage',
  'final_message',
  'prDescription',
  'pr_description',
  'commitMessage',
  'commit_message',
  'taskName',
  'task_name',
  'taskSlug',
  'task_slug',
  'defaultApplied',
  'default_applied',
  'expiredDefault',
  'expired_default',
  // R7 / Contract v3 §2: cutoff & binary mapping NEVER appear in any /api/cc/review/* response.
  'cutoff',
  'accept',
  'strict',
  'counts_as',
  'countsAs',
  'yes_cutoff',
  'yesCutoff',
  'positiveValues',
  'positive_values',
  'binaryValue',
  'binary_value',
]);

export interface ReviewDiffFile {
  path: string;
  oldPath?: string;
  status: ReviewDiffFileStatus;
  added: number;
  removed: number;
  binary: boolean;
  sizeBytes: number;
  patch: string;
  truncated: boolean;
  totalLines: number;
  contextAvailable?: boolean;
}

export interface ReviewChangePayload {
  files: ReviewDiffFile[];
  totalChanged: number;
  tooLarge: boolean;
  scrubbedLines: number;
}

export interface BlindReviewItem {
  itemId: string;
  repo: string;
  request: string;
  change: ReviewChangePayload;
}

export interface ReviewQuestion {
  id: string;
  text: string;
}

export interface ReviewWeekProgress {
  done: number;
  target: number;
}

export interface ReviewSittingResponse {
  sittingId: string;
  queue: string;
  suiteLabel?: string;
  question: ReviewQuestion;
  items: BlindReviewItem[];
  estimateMinutes: number | null;
  estimateBasis: ReviewEstimateBasis;
  week: ReviewWeekProgress;
  pendingCount?: number;
  nextSampleNote?: string | null;
}

export interface ReviewNotReviewerResponse {
  reason: 'not_reviewer';
  ask: string;
  reviewersGroup?: string;
}

export interface ReviewAnswerRequest {
  sittingId: string;
  queue?: string;
  itemId: string;
  value: ReviewAnswerValue;
  reasons?: ReviewReasonTagId[];
  note?: string;
  secondsOnItem: number;
}

export interface ReviewAnswerResponse {
  saved: true;
}

export interface ReviewAlreadyAnsweredResponse {
  reason: 'already_answered';
}

export interface ReviewSkipRequest {
  sittingId: string;
  queue?: string;
  itemId: string;
  reason: ReviewSkipReason;
}

export interface ReviewSkipResponse {
  skipped: true;
}

export interface ReviewUnsureRateSummary {
  unsure: number;
  total: number;
  requestUnclearCount: number;
}

export interface ReviewSummaryResponse {
  queue: string;
  isReviewer: boolean;
  pendingForViewer: number;
  unassignedPending: number;
  estimateMinutes: number | null;
  estimateBasis: ReviewEstimateBasis;
  needsMoreAnswers: number;
  unsureRate: ReviewUnsureRateSummary | null;
  week: ReviewWeekProgress;
}

export interface GraderAgreementSummary {
  agreed: number;
  decisiveTotal: number;
  unsureCount: number;
  requestUnclearCount: number;
  skippedCount: number;
  falsePassCount: number;
  falseFailCount: number;
  unsureRate: number;
  unsureCaution: boolean;
  levels: Record<ReviewDecisiveAnswerValue, number>;
}
