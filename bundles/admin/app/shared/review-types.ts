/**
 * Shared contract for the blind human review flow (`/review`, spec §5 & §6).
 *
 * Blindness invariant (R4 / §5):
 * Every item crossing the server boundary is built from an explicit allowlist
 * (`BLIND_ITEM_ALLOWED_KEYS`). Setup/arm, grader verdict, judge answer, prior
 * answers, task slug, and agent prose MUST NEVER appear in any payload type here.
 */

export type ReviewAnswerValue = 'yes' | 'no' | 'unsure';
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
 * Forbidden field names that must NEVER appear anywhere in a `/api/cc/review/sitting`
 * response payload (enforced by server/review.test.ts §5 contract test).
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
  pendingCount?: number;
  estimateMinutes: number | null;
  estimateBasis: ReviewEstimateBasis;
  week: ReviewWeekProgress;
  nextSampleNote?: string | null;
}

export interface ReviewNotReviewerResponse {
  reason: 'not_reviewer';
  ask: string;
}

export interface ReviewAnswerRequest {
  sittingId: string;
  itemId: string;
  value: ReviewAnswerValue;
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
  itemId: string;
  reason: ReviewSkipReason;
}

export interface ReviewSkipResponse {
  skipped: true;
}

export interface ReviewSummaryResponse {
  queue: string;
  isReviewer: boolean;
  pendingForViewer: number;
  unassignedPending: number;
  estimateMinutes: number | null;
  estimateBasis: ReviewEstimateBasis;
  needsMoreAnswers: number;
  unsureRate: { unsure: number; total: number } | null;
}

export interface GraderAgreementSummary {
  agreed: number;
  judged: number;
  unsure: number;
  total: number;
  agreementRate: number | null;
  unsureRate: number | null;
  unsureCaution: string | null;
  displayLine: string;
}
