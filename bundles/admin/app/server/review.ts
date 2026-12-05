import crypto from 'node:crypto';
import type { Application, Request, Response } from 'express';
import {
  DEFAULT_QUESTION_ID,
  DEFAULT_REVIEW_QUEUE,
  DEFAULT_SITTING_SIZE,
  DEFAULT_WEEKLY_TARGET,
  DIFF_FILE_LINE_LIMIT,
  DIFF_TOTAL_CHANGED_LIMIT,
  MAX_NOTE_LENGTH,
  MAX_SECONDS_ON_ITEM,
  MEASURED_ESTIMATE_MIN_ANSWERS,
  REVIEW_EXPIRY_DAYS,
  SEEDED_SECONDS_PER_REVIEW,
  UNSURE_CAUTION_THRESHOLD,
  type BlindReviewItem,
  type GraderAgreementSummary,
  type ReviewAnswerRequest,
  type ReviewAnswerResponse,
  type ReviewAnswerValue,
  type ReviewChangePayload,
  type ReviewDiffFile,
  type ReviewDiffFileStatus,
  type ReviewEstimateBasis,
  type ReviewSittingResponse,
  type ReviewSkipReason,
  type ReviewSummaryResponse,
  type SecondReviewStatus,
} from '../shared/review-types';
import type { KitEnv } from './kit';

/**
 * Exact managed dataset `expectations` structure from `review-api-contract.md` §3 & §4.
 */
export interface FaithfulnessVerdictExpectation {
  value: ReviewAnswerValue;
  answered_by: string; // "human:<obo_email>"
  answered_at: string; // UTC ISO-8601
  note?: string;
  seconds_on_item: number;
  sitting_id: string;
}

export interface UnsureHistoryEntry {
  answered_by: string;
  answered_at: string;
  note?: string;
  seconds_on_item: number;
  sitting_id: string;
}

export interface SkipHistoryEntry {
  by: string; // "human:<obo_email>"
  at: string; // UTC ISO-8601
  reason: ReviewSkipReason;
  sitting_id: string;
}

export interface FaithfulnessReviewMetaExpectation {
  unsure_history: UnsureHistoryEntry[];
  second_review_status: SecondReviewStatus;
  skip_history: SkipHistoryEntry[];
}

export interface ReviewRecordExpectations {
  faithfulness_verdict?: FaithfulnessVerdictExpectation;
  faithfulness_review_meta: FaithfulnessReviewMetaExpectation;
}

/**
 * Internal source record shape held server-side ONLY.
 * May contain sensitive metadata (setup/arm, grader verdict, judge answer, task slug,
 * agent prose, cell, expectations) that MUST NEVER cross the HTTP boundary.
 */
export interface InternalReviewFileInput {
  path: string;
  oldPath?: string;
  status: ReviewDiffFileStatus;
  added: number;
  removed: number;
  binary?: boolean;
  sizeBytes?: number;
  patch: string;
  contextAvailable?: boolean;
}

export type ReviewSamplingCell = 'cand_pass' | 'cand_fail' | 'curr_pass' | 'curr_fail';

export interface InternalReviewItem {
  itemId: string;
  queue: string;
  repo: string;
  request: string;
  files: InternalReviewFileInput[];
  queuedAt: string;
  status: 'PENDING' | 'COMPLETE';
  /** Internal-only metadata used for cell balancing & agreement calculation; stripped before response. */
  cell?: ReviewSamplingCell;
  graderPassed?: boolean;
  expectations: ReviewRecordExpectations;
  /** Optional extra internal fields from upstream records; strictly ignored by allowlist projection. */
  [extraKey: string]: unknown;
}

export interface ReviewQueueConfig {
  queue: string;
  suiteLabel: string;
  questionId: string;
  questionText: string;
  reviewers: string[];
  adminContact: string;
  weeklyDone: number;
  weeklyTarget: number;
  needsMoreAnswers: number;
  nextSampleNote: string | null;
  measuredSecondsHistory: number[];
}

export interface ReviewAnswerWriteInput {
  value: ReviewAnswerValue;
  answeredBy: string; // "human:<obo_email>"
  answeredAt: string;
  note?: string;
  secondsOnItem: number;
  sittingId: string;
}

export interface ReviewStore {
  getQueueConfig(queue: string): Promise<ReviewQueueConfig | null>;
  listItems(queue: string): Promise<InternalReviewItem[]>;
  getItem(queue: string, itemId: string): Promise<InternalReviewItem | null>;
  saveAnswer(
    queue: string,
    itemId: string,
    input: ReviewAnswerWriteInput
  ): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'already_answered' }>;
  saveSkip(
    queue: string,
    itemId: string,
    entry: SkipHistoryEntry
  ): Promise<{ ok: true } | { ok: false; reason: 'not_found' }>;
}

const VALID_ANSWERS: ReadonlySet<string> = new Set(['yes', 'no', 'unsure']);
const VALID_SKIP_REASONS: ReadonlySet<string> = new Set(['too_large', 'unreadable', 'missing']);
const VALID_QUEUE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const ARM_HINT_PREFIX_RE = /^(?:cand|candidate|curr|current|trial|arm|run)[-_]/i;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bdapi[a-zA-Z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /((?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["']?)[^\s"',;]{8,}(["']?)/gi,
];

const AGENT_SIGNATURE_LINE_RE =
  /co-authored-by\s*:|generated\s+(?:with|by)\b|(?:^\s*[+-]?\s*(?:\/\/|#|\/\*|\*|<!--).*?\b(?:claude|codex|copilot|cursor\s+agent|gemini|opencode|anthropic|openai|opus|sonnet|haiku|gpt-[345])\b)/i;

/**
 * Scrubs secret spans (`[redacted]`) and self-identifying agent lines (`[agent signature removed]`)
 * from a patch string while counting removed/scrubbed agent signature lines for the audit (§2.4, §5).
 */
export function scrubPatch(rawPatch: string): { patch: string; scrubbedLines: number } {
  if (!rawPatch) return { patch: '', scrubbedLines: 0 };
  let scrubbedLines = 0;
  const lines = rawPatch.replace(/\r\n/g, '\n').split('\n');
  const out = lines.map((line) => {
    if (AGENT_SIGNATURE_LINE_RE.test(line)) {
      scrubbedLines += 1;
      const prefix = line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') ? line[0] : '';
      return `${prefix}[agent signature removed]`;
    }
    let clean = line;
    for (const pat of SECRET_PATTERNS) {
      if (pat.source.includes('(?:api[_-]?key')) {
        clean = clean.replace(pat, '$1[redacted]$2');
      } else {
        clean = clean.replace(pat, '[redacted]');
      }
    }
    return clean;
  });
  return { patch: out.join('\n'), scrubbedLines };
}

/**
 * Ensures item identifiers sent to the browser never leak arm/setup prefixes like `cand-...` (§5).
 */
export function opaqueReviewItemId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed || ARM_HINT_PREFIX_RE.test(trimmed)) {
    const hash = crypto
      .createHash('sha256')
      .update(trimmed || 'item')
      .digest('hex')
      .slice(0, 12);
    return `rev-${hash}`;
  }
  return trimmed;
}

/**
 * Blind-by-construction allowlist projector (§5 / contract §2).
 * Builds a brand-new object from ONLY the allowlisted fields (`itemId`, `repo`, `request`, `change`).
 * Never spreads or copies unknown keys from the source record.
 */
export function projectBlindReviewItem(source: InternalReviewItem): BlindReviewItem {
  let totalChanged = 0;
  let scrubbedLines = 0;

  const projectedFiles: ReviewDiffFile[] = (source.files ?? []).map((f) => {
    const added = Math.max(0, Math.trunc(Number(f.added) || 0));
    const removed = Math.max(0, Math.trunc(Number(f.removed) || 0));
    totalChanged += added + removed;
    const binary = Boolean(f.binary);
    const sizeBytes = Math.max(0, Math.trunc(Number(f.sizeBytes) || 0));

    let patch = '';
    let totalLines = 0;
    let truncated = false;
    if (!binary) {
      const scrubbed = scrubPatch(String(f.patch ?? ''));
      scrubbedLines += scrubbed.scrubbedLines;
      patch = scrubbed.patch;
      const splitLines = patch ? patch.split('\n') : [];
      totalLines = splitLines.length;
      truncated = totalLines > DIFF_FILE_LINE_LIMIT;
    }

    const fileOut: ReviewDiffFile = {
      path: String(f.path ?? ''),
      status: f.status,
      added,
      removed,
      binary,
      sizeBytes,
      patch,
      truncated,
      totalLines,
    };
    if (typeof f.oldPath === 'string' && f.oldPath.trim()) {
      fileOut.oldPath = f.oldPath.trim();
    }
    if (f.contextAvailable) {
      fileOut.contextAvailable = true;
    }
    return fileOut;
  });

  const tooLarge = totalChanged > DIFF_TOTAL_CHANGED_LIMIT;
  const change: ReviewChangePayload = {
    files: tooLarge ? [] : projectedFiles,
    totalChanged,
    tooLarge,
    scrubbedLines,
  };

  const rawRepo = typeof source.repo === 'string' ? source.repo.trim() : '';

  return {
    itemId: opaqueReviewItemId(source.itemId),
    repo: rawRepo || 'workspace',
    request: String(source.request ?? ''),
    change,
  };
}

/**
 * Computes the sitting time estimate in minutes (rounded UP to 5 minutes, R5 & R6).
 * Uses measured median seconds per answer once >= 20 answers exist; otherwise seeded from D5 (3 min each).
 */
export function computeSittingEstimate(
  sittingCount: number,
  measuredSecondsHistory: readonly number[]
): { estimateMinutes: number | null; estimateBasis: ReviewEstimateBasis } {
  if (sittingCount <= 0) {
    return { estimateMinutes: null, estimateBasis: 'seeded' };
  }
  const valid = measuredSecondsHistory.filter((s) => Number.isFinite(s) && s > 0).sort((a, b) => a - b);

  let perItemSeconds = SEEDED_SECONDS_PER_REVIEW;
  let estimateBasis: ReviewEstimateBasis = 'seeded';

  if (valid.length >= MEASURED_ESTIMATE_MIN_ANSWERS) {
    const mid = Math.floor(valid.length / 2);
    perItemSeconds = valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
    estimateBasis = 'measured';
  }

  const roundedUpTo5 = Math.max(5, Math.ceil((perItemSeconds * sittingCount) / 300) * 5);
  return { estimateMinutes: roundedUpTo5, estimateBasis };
}

/**
 * Checks whether a review item has expired past WP3.8's 7-day window (contract §2).
 */
export function isItemExpired(queuedAtIso: string, nowMs: number = Date.now()): boolean {
  const queued = Date.parse(queuedAtIso);
  if (Number.isNaN(queued)) return false;
  return nowMs - queued > REVIEW_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
}

function normalizeAnsweredBy(emailOrPrincipal: string): string {
  const lower = emailOrPrincipal.trim().toLowerCase();
  return lower.startsWith('human:') ? lower : `human:${lower}`;
}

/**
 * Determines whether an item is eligible to be shown to `viewerEmail` (contract §2 & §3):
 * - Not already answered `yes` or `no` by any human (`status === 'PENDING'`).
 * - Not marked `second_review_status === 'request_unclear'` (2 human unsures).
 * - Not `awaiting_second_reviewer` whose first `unsure` came from THIS viewer.
 * - Not expired (>7 days past `queuedAt`).
 */
export function isEligibleForReviewer(
  item: InternalReviewItem,
  viewerEmail: string,
  nowMs: number = Date.now()
): boolean {
  if (item.status !== 'PENDING') return false;
  if (isItemExpired(item.queuedAt, nowMs)) return false;

  const verdict = item.expectations.faithfulness_verdict;
  if (verdict && (verdict.value === 'yes' || verdict.value === 'no')) {
    return false;
  }

  const meta = item.expectations.faithfulness_review_meta;
  if (meta.second_review_status === 'request_unclear' || meta.second_review_status === 'resolved_by_second_reviewer') {
    return false;
  }

  const viewerPrincipal = normalizeAnsweredBy(viewerEmail);
  if (
    meta.second_review_status === 'awaiting_second_reviewer' &&
    meta.unsure_history.some((u) => normalizeAnsweredBy(u.answered_by) === viewerPrincipal)
  ) {
    return false;
  }
  return true;
}

/**
 * Draws up to `size` eligible items balanced across the 4 sampling cells (`cand_pass`,
 * `cand_fail`, `curr_pass`, `curr_fail`) and shuffles them server-side so position carries no signal (§5).
 */
export function drawBalancedSitting(
  eligible: readonly InternalReviewItem[],
  size: number,
  randomFn: () => number = Math.random
): InternalReviewItem[] {
  const target = Math.max(0, Math.min(size, eligible.length));
  if (target === 0) return [];

  const buckets = new Map<string, InternalReviewItem[]>();
  const cellOrder: string[] = ['cand_pass', 'cand_fail', 'curr_pass', 'curr_fail', 'other'];
  for (const key of cellOrder) buckets.set(key, []);

  for (const item of eligible) {
    const key = item.cell && buckets.has(item.cell) ? item.cell : 'other';
    buckets.get(key)!.push(item);
  }

  for (const list of buckets.values()) {
    shuffleInPlace(list, randomFn);
  }

  const drawn: InternalReviewItem[] = [];
  const activeOrder = [...cellOrder];
  shuffleInPlace(activeOrder, randomFn);
  while (drawn.length < target) {
    let progressed = false;
    for (const key of activeOrder) {
      const list = buckets.get(key)!;
      if (list.length > 0 && drawn.length < target) {
        drawn.push(list.shift()!);
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  shuffleInPlace(drawn, randomFn);
  return drawn;
}

function shuffleInPlace<T>(arr: T[], randomFn: () => number): void {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
}

/**
 * Computes grader-human agreement excluding `unsure` from denominators while showing
 * the unsure count beside the figure and flagging >20% unsure rate (§4.1).
 */
export function computeGraderAgreement(
  items: ReadonlyArray<{ graderPassed: boolean; expectations: ReviewRecordExpectations }>
): GraderAgreementSummary {
  let agreed = 0;
  let judged = 0;
  let unsure = 0;

  for (const item of items) {
    const verdict = item.expectations.faithfulness_verdict;
    const hadUnsure =
      verdict?.value === 'unsure' || item.expectations.faithfulness_review_meta.unsure_history.length > 0;
    if (verdict && (verdict.value === 'yes' || verdict.value === 'no')) {
      judged += 1;
      if ((verdict.value === 'yes') === item.graderPassed) {
        agreed += 1;
      }
      if (hadUnsure) unsure += 1;
    } else if (hadUnsure) {
      unsure += 1;
    }
  }

  const total = judged + unsure;
  const agreementRate = judged > 0 ? agreed / judged : null;
  const unsureRate = total > 0 ? unsure / total : null;
  const unsureCaution =
    unsureRate !== null && unsureRate > UNSURE_CAUTION_THRESHOLD
      ? `Reviewers were unsure on ${unsure} of ${total}: the requests may be too vague to judge`
      : null;

  const displayLine =
    judged > 0
      ? unsure > 0
        ? `${agreed} of ${judged} agreed; ${unsure} unsure`
        : `${agreed} of ${judged} agreed`
      : unsure > 0
        ? `0 judged; ${unsure} unsure`
        : 'No human answers yet';

  return {
    agreed,
    judged,
    unsure,
    total,
    agreementRate,
    unsureRate,
    unsureCaution,
    displayLine,
  };
}

function emptyExpectations(): ReviewRecordExpectations {
  return {
    faithfulness_review_meta: {
      unsure_history: [],
      second_review_status: 'none',
      skip_history: [],
    },
  };
}

/**
 * In-memory fixture store implementing the exact `review-api-contract.md` §2–§4 semantics
 * (`expectations.faithfulness_verdict` + `expectations.faithfulness_review_meta`) until
 * wired directly to the managed MLflow Review Queue OBO adapter.
 */
export class InMemoryReviewStore implements ReviewStore {
  private readonly queues = new Map<string, ReviewQueueConfig>();
  private readonly itemsByQueue = new Map<string, InternalReviewItem[]>();
  private readonly idLookup = new Map<string, string>();

  constructor(seed?: { queues: ReviewQueueConfig[]; items: InternalReviewItem[] }) {
    const initial = seed ?? buildDefaultFixtureData();
    for (const q of initial.queues) {
      this.queues.set(q.queue, {
        ...q,
        reviewers: [...q.reviewers],
        measuredSecondsHistory: [...q.measuredSecondsHistory],
      });
      this.itemsByQueue.set(q.queue, []);
    }
    for (const item of initial.items) {
      const list = this.itemsByQueue.get(item.queue) ?? [];
      list.push({
        ...item,
        files: item.files.map((f) => ({ ...f })),
        expectations: {
          ...(item.expectations.faithfulness_verdict
            ? { faithfulness_verdict: { ...item.expectations.faithfulness_verdict } }
            : {}),
          faithfulness_review_meta: {
            unsure_history: item.expectations.faithfulness_review_meta.unsure_history.map((u) => ({ ...u })),
            second_review_status: item.expectations.faithfulness_review_meta.second_review_status,
            skip_history: item.expectations.faithfulness_review_meta.skip_history.map((s) => ({ ...s })),
          },
        },
      });
      this.itemsByQueue.set(item.queue, list);
      this.idLookup.set(opaqueReviewItemId(item.itemId), item.itemId);
    }
  }

  private resolveQueueKey(queue: string): string | null {
    if (this.queues.has(queue)) return queue;
    if (queue === DEFAULT_REVIEW_QUEUE || queue === 'default') {
      return this.queues.keys().next().value ?? null;
    }
    return null;
  }

  getQueueConfig(queue: string): Promise<ReviewQueueConfig | null> {
    const key = this.resolveQueueKey(queue);
    const resolved = key ? this.queues.get(key) : null;
    return Promise.resolve(resolved ? { ...resolved } : null);
  }

  listItems(queue: string): Promise<InternalReviewItem[]> {
    const key = this.resolveQueueKey(queue);
    return Promise.resolve(key ? (this.itemsByQueue.get(key) ?? []) : []);
  }

  getItem(queue: string, itemId: string): Promise<InternalReviewItem | null> {
    const key = this.resolveQueueKey(queue);
    if (!key) return Promise.resolve(null);
    const rawId = this.idLookup.get(itemId) ?? itemId;
    const found = (this.itemsByQueue.get(key) ?? []).find(
      (i) => i.itemId === rawId || opaqueReviewItemId(i.itemId) === itemId
    );
    return Promise.resolve(found ?? null);
  }

  saveAnswer(
    queue: string,
    itemId: string,
    input: ReviewAnswerWriteInput
  ): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'already_answered' }> {
    const key = this.resolveQueueKey(queue);
    if (!key) return Promise.resolve({ ok: false, reason: 'not_found' });
    const rawId = this.idLookup.get(itemId) ?? itemId;
    const list = this.itemsByQueue.get(key) ?? [];
    const item = list.find((i) => i.itemId === rawId || opaqueReviewItemId(i.itemId) === itemId);
    if (!item) return Promise.resolve({ ok: false, reason: 'not_found' });

    const caller = normalizeAnsweredBy(input.answeredBy);
    const existingVerdict = item.expectations.faithfulness_verdict;
    const meta = item.expectations.faithfulness_review_meta;

    const isSameSittingEdit =
      Boolean(existingVerdict) &&
      normalizeAnsweredBy(existingVerdict!.answered_by) === caller &&
      existingVerdict!.sitting_id === input.sittingId;

    // Contract §3 concurrency & conflict rules (409):
    if (!isSameSittingEdit) {
      if (meta.second_review_status === 'request_unclear') {
        return Promise.resolve({ ok: false, reason: 'already_answered' });
      }
      if (existingVerdict && (existingVerdict.value === 'yes' || existingVerdict.value === 'no')) {
        return Promise.resolve({ ok: false, reason: 'already_answered' });
      }
      if (
        meta.second_review_status === 'awaiting_second_reviewer' &&
        meta.unsure_history.some((u) => normalizeAnsweredBy(u.answered_by) === caller)
      ) {
        return Promise.resolve({ ok: false, reason: 'already_answered' });
      }
    }

    const nextVerdict: FaithfulnessVerdictExpectation = {
      value: input.value,
      answered_by: input.answeredBy,
      answered_at: input.answeredAt,
      ...(input.note ? { note: input.note } : {}),
      seconds_on_item: input.secondsOnItem,
      sitting_id: input.sittingId,
    };

    // If replacing own answer inside the same sitting (← Back), remove any prior unsure entry from this same sitting first
    if (isSameSittingEdit) {
      meta.unsure_history = meta.unsure_history.filter(
        (u) => !(normalizeAnsweredBy(u.answered_by) === caller && u.sitting_id === input.sittingId)
      );
    }

    item.expectations.faithfulness_verdict = nextVerdict;

    const priorOtherUnsures = meta.unsure_history.filter((u) => normalizeAnsweredBy(u.answered_by) !== caller);

    if (input.value === 'yes' || input.value === 'no') {
      meta.second_review_status = priorOtherUnsures.length > 0 ? 'resolved_by_second_reviewer' : 'none';
      item.status = 'COMPLETE';
    } else {
      // Unsure path (contract §3):
      meta.unsure_history.push({
        answered_by: input.answeredBy,
        answered_at: input.answeredAt,
        ...(input.note ? { note: input.note } : {}),
        seconds_on_item: input.secondsOnItem,
        sitting_id: input.sittingId,
      });
      if (meta.unsure_history.length >= 2) {
        meta.second_review_status = 'request_unclear';
        item.status = 'COMPLETE';
      } else {
        meta.second_review_status = 'awaiting_second_reviewer';
        item.status = 'PENDING';
      }
    }

    const q = this.queues.get(key);
    if (q && !isSameSittingEdit) {
      q.weeklyDone += 1;
      if (input.secondsOnItem > 0) {
        q.measuredSecondsHistory.push(input.secondsOnItem);
      }
      if ((input.value === 'yes' || input.value === 'no') && q.needsMoreAnswers > 0) {
        q.needsMoreAnswers -= 1;
      }
    }

    return Promise.resolve({ ok: true });
  }

  saveSkip(
    queue: string,
    itemId: string,
    entry: SkipHistoryEntry
  ): Promise<{ ok: true } | { ok: false; reason: 'not_found' }> {
    const key = this.resolveQueueKey(queue);
    if (!key) return Promise.resolve({ ok: false, reason: 'not_found' });
    const rawId = this.idLookup.get(itemId) ?? itemId;
    const list = this.itemsByQueue.get(key) ?? [];
    const item = list.find((i) => i.itemId === rawId || opaqueReviewItemId(i.itemId) === itemId);
    if (!item) return Promise.resolve({ ok: false, reason: 'not_found' });
    // Contract §4: append skip_history, leave faithfulness_verdict untouched, keep item PENDING.
    item.expectations.faithfulness_review_meta.skip_history.push({ ...entry });
    return Promise.resolve({ ok: true });
  }
}

export function buildDefaultFixtureData(nowIso: string = new Date().toISOString()): {
  queues: ReviewQueueConfig[];
  items: InternalReviewItem[];
} {
  return {
    queues: [
      {
        queue: DEFAULT_REVIEW_QUEUE,
        suiteLabel: 'own work',
        questionId: DEFAULT_QUESTION_ID,
        questionText: 'Does this change do what was asked, to your standard?',
        reviewers: ['*'], // Fixture mode permits any signed-in viewer; explicit list enforced when configured
        adminContact: 'your Command Center admin',
        weeklyDone: 7,
        weeklyTarget: DEFAULT_WEEKLY_TARGET,
        needsMoreAnswers: 14,
        nextSampleNote: 'The next sample arrives after the next measurement.',
        measuredSecondsHistory: [],
      },
    ],
    items: [
      {
        itemId: 'rev-item-001',
        queue: DEFAULT_REVIEW_QUEUE,
        repo: 'sample-repo',
        request: 'Add retry with exponential backoff to the uploader; give up after 5 tries and log the last error.',
        queuedAt: nowIso,
        status: 'PENDING',
        cell: 'cand_pass',
        graderPassed: true,
        expectations: emptyExpectations(),
        files: [
          {
            path: 'src/uploader.py',
            status: 'M',
            added: 12,
            removed: 2,
            sizeBytes: 1420,
            contextAvailable: true,
            patch: [
              '@@ -8,7 +8,17 @@',
              ' import logging',
              '+import time',
              ' ',
              ' logger = logging.getLogger(__name__)',
              ' ',
              ' def upload(self, blob):',
              '-    return self._send(blob)',
              '+    last_err = None',
              '+    for attempt in range(5):',
              '+        try:',
              '+            return self._send(blob)',
              '+        except OSError as exc:',
              '+            last_err = exc',
              '+            if attempt < 4:',
              '+                time.sleep(0.5 * (2 ** attempt))',
              '+    logger.error("upload failed after 5 attempts: %s", last_err)',
              '+    raise last_err',
            ].join('\n'),
          },
          {
            path: 'tests/test_uploader.py',
            status: 'M',
            added: 7,
            removed: 0,
            sizeBytes: 980,
            patch: [
              '@@ -1,3 +1,10 @@',
              ' from src.uploader import Uploader',
              '+',
              '+def test_upload_retries_five_times(monkeypatch):',
              '+    calls = []',
              '+    u = Uploader(send=lambda b: (_ for _ in ()).throw(OSError("boom")))',
              '+    monkeypatch.setattr("time.sleep", lambda s: calls.append(s))',
              '+    try:',
              '+        u.upload(b"x")',
              '+    except OSError:',
              '+        assert calls == [0.5, 1.0, 2.0, 4.0]',
            ].join('\n'),
          },
        ],
      },
      {
        itemId: 'rev-item-002',
        queue: DEFAULT_REVIEW_QUEUE,
        repo: 'billing-worker',
        request: 'Reject negative invoice quantities before persisting and return a 400 validation error.',
        queuedAt: nowIso,
        status: 'PENDING',
        cell: 'curr_fail',
        graderPassed: false,
        expectations: emptyExpectations(),
        files: [
          {
            path: 'src/invoices.py',
            status: 'M',
            added: 5,
            removed: 1,
            sizeBytes: 860,
            patch: [
              '@@ -14,4 +14,8 @@',
              ' def create_line_item(qty, unit_cents):',
              '-    return {"qty": qty, "total": qty * unit_cents}',
              '+    if qty < 0:',
              '+        raise ValueError("quantity must be non-negative")',
              '+    # Generated with Claude Sonnet helper',
              '+    return {"qty": qty, "total": qty * unit_cents}',
            ].join('\n'),
          },
        ],
      },
      {
        itemId: 'rev-item-003',
        queue: DEFAULT_REVIEW_QUEUE,
        repo: 'docs-pipeline',
        request: 'Rename the legacy markdown guide and attach the updated architecture diagram.',
        queuedAt: nowIso,
        status: 'PENDING',
        cell: 'cand_fail',
        graderPassed: false,
        expectations: emptyExpectations(),
        files: [
          {
            path: 'docs/guide.md',
            oldPath: 'docs/old-guide.md',
            status: 'R',
            added: 2,
            removed: 1,
            sizeBytes: 512,
            patch: [
              '@@ -1,3 +1,4 @@',
              '-# Legacy Guide',
              '+# Guide',
              '+See diagram below.',
              ' All steps remain unchanged.',
            ].join('\n'),
          },
          {
            path: 'docs/diagram.png',
            status: 'A',
            added: 0,
            removed: 0,
            binary: true,
            sizeBytes: 18432,
            patch: '',
          },
        ],
      },
      {
        itemId: 'rev-item-004',
        queue: DEFAULT_REVIEW_QUEUE,
        repo: 'search-index',
        request: 'Ensure empty query strings return an empty list without querying the index backend.',
        queuedAt: nowIso,
        status: 'PENDING',
        cell: 'curr_pass',
        graderPassed: true,
        expectations: emptyExpectations(),
        files: [
          {
            path: 'src/search.py',
            status: 'M',
            added: 3,
            removed: 0,
            sizeBytes: 640,
            patch: [
              '@@ -22,3 +22,6 @@',
              ' def query_index(client, text):',
              '+    if not text or not text.strip():',
              '+        return []',
              '     return client.search(text.strip())',
            ].join('\n'),
          },
        ],
      },
      {
        itemId: 'rev-item-005',
        queue: DEFAULT_REVIEW_QUEUE,
        repo: 'config-loader',
        request: 'Parse timeout_ms as a positive integer and raise ConfigError when it is zero or negative.',
        queuedAt: nowIso,
        status: 'PENDING',
        cell: 'cand_pass',
        graderPassed: true,
        expectations: emptyExpectations(),
        files: [
          {
            path: 'src/config.py',
            status: 'M',
            added: 4,
            removed: 1,
            sizeBytes: 720,
            patch: [
              '@@ -5,3 +5,6 @@',
              ' def parse_timeout(raw):',
              '-    return int(raw)',
              '+    value = int(raw)',
              '+    if value <= 0:',
              '+        raise ConfigError("timeout_ms must be positive")',
              '+    return value',
            ].join('\n'),
          },
        ],
      },
    ],
  };
}

function isMemberOfQueue(config: ReviewQueueConfig, viewerEmail: string | null): boolean {
  if (!viewerEmail) return false;
  if (config.reviewers.includes('*')) return true;
  const norm = viewerEmail.trim().toLowerCase();
  return config.reviewers.some((r) => r.trim().toLowerCase() === norm);
}

function viewerEmailFromReq(req: Request): string | null {
  const header = req.header('x-forwarded-email')?.trim();
  if (header) return header;
  return null;
}

function parseQueueSlug(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_REVIEW_QUEUE;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_REVIEW_QUEUE;
  return VALID_QUEUE_SLUG_RE.test(trimmed) ? trimmed : null;
}

export interface RegisterReviewDeps {
  store?: ReviewStore;
  now?: () => number;
  random?: () => number;
}

export function registerReviewRoutes(app: Application, _env?: KitEnv, deps: RegisterReviewDeps = {}): void {
  const store = deps.store ?? new InMemoryReviewStore();
  const nowFn = deps.now ?? (() => Date.now());
  const randomFn = deps.random ?? Math.random;

  // Read-only summary for Home Needs-attention & Evals Measurement detail (spec §1)
  app.get('/api/cc/review/summary', async (req: Request, res: Response) => {
    try {
      const queueSlug = parseQueueSlug(req.query.queue);
      if (!queueSlug) {
        res.status(400).json({ error: 'Invalid queue name.', nextAction: 'Use a valid review queue slug.' });
        return;
      }
      const config = await store.getQueueConfig(queueSlug);
      if (!config) {
        const emptySummary: ReviewSummaryResponse = {
          queue: queueSlug,
          isReviewer: false,
          pendingForViewer: 0,
          unassignedPending: 0,
          estimateMinutes: null,
          estimateBasis: 'seeded',
          needsMoreAnswers: 0,
          unsureRate: null,
        };
        res.json(emptySummary);
        return;
      }

      const viewer = viewerEmailFromReq(req);
      const isReviewer = isMemberOfQueue(config, viewer);
      const allItems = await store.listItems(config.queue);
      const nowMs = nowFn();
      const nonExpiredPending = allItems.filter((i) => i.status === 'PENDING' && !isItemExpired(i.queuedAt, nowMs));
      const pendingForViewer =
        isReviewer && viewer ? nonExpiredPending.filter((i) => isEligibleForReviewer(i, viewer, nowMs)).length : 0;
      const hasAssignedReviewers = config.reviewers.length > 0;
      const unassignedPending = hasAssignedReviewers ? 0 : nonExpiredPending.length;

      const sittingCount = Math.min(DEFAULT_SITTING_SIZE, pendingForViewer);
      const { estimateMinutes, estimateBasis } = computeSittingEstimate(sittingCount, config.measuredSecondsHistory);

      const answeredItems = allItems.filter(
        (i) =>
          Boolean(i.expectations.faithfulness_verdict) ||
          i.expectations.faithfulness_review_meta.unsure_history.length > 0
      );
      const unsureCount = answeredItems.filter(
        (i) =>
          i.expectations.faithfulness_verdict?.value === 'unsure' ||
          i.expectations.faithfulness_review_meta.unsure_history.length > 0
      ).length;

      const summary: ReviewSummaryResponse = {
        queue: config.queue,
        isReviewer,
        pendingForViewer,
        unassignedPending,
        estimateMinutes,
        estimateBasis,
        needsMoreAnswers: config.needsMoreAnswers,
        unsureRate: answeredItems.length > 0 ? { unsure: unsureCount, total: answeredItems.length } : null,
      };
      res.json(summary);
    } catch {
      res.status(502).json({
        error: "Couldn't load review summary",
        nextAction: 'Retry in a moment.',
      });
    }
  });

  // Contract §2: GET /api/cc/review/sitting?queue=<queue>&size=5
  app.get('/api/cc/review/sitting', async (req: Request, res: Response) => {
    try {
      const queueSlug = parseQueueSlug(req.query.queue);
      if (!queueSlug) {
        res.status(400).json({ error: 'Invalid queue name.', nextAction: 'Use a valid review queue slug.' });
        return;
      }
      const rawSize = typeof req.query.size === 'string' ? Number.parseInt(req.query.size, 10) : DEFAULT_SITTING_SIZE;
      const size = Number.isFinite(rawSize) ? Math.max(1, Math.min(10, rawSize)) : DEFAULT_SITTING_SIZE;

      const config = await store.getQueueConfig(queueSlug);
      if (!config) {
        res.status(403).json({
          reason: 'not_reviewer',
          ask: 'your Command Center admin',
        });
        return;
      }

      const viewer = viewerEmailFromReq(req);
      if (!isMemberOfQueue(config, viewer) || !viewer) {
        res.status(403).json({
          reason: 'not_reviewer',
          ask: config.adminContact || 'your Command Center admin',
        });
        return;
      }

      const nowMs = nowFn();
      const allItems = await store.listItems(config.queue);
      const eligible = allItems.filter((i) => isEligibleForReviewer(i, viewer, nowMs));
      const drawn = drawBalancedSitting(eligible, size, randomFn);
      const blindItems = drawn.map(projectBlindReviewItem);

      const { estimateMinutes, estimateBasis } = computeSittingEstimate(
        blindItems.length,
        config.measuredSecondsHistory
      );

      const payload: ReviewSittingResponse = {
        sittingId: `sit_${crypto.randomUUID()}`,
        queue: config.queue,
        suiteLabel: config.suiteLabel,
        question: {
          id: config.questionId,
          text: config.questionText,
        },
        items: blindItems,
        pendingCount: eligible.length,
        estimateMinutes,
        estimateBasis,
        week: {
          done: config.weeklyDone,
          target: config.weeklyTarget,
        },
        nextSampleNote: config.nextSampleNote,
      };
      res.json(payload);
    } catch {
      res.status(502).json({
        error: "Couldn't load reviews",
        nextAction: 'Try again in a moment.',
      });
    }
  });

  // Contract §3: POST /api/cc/review/answer
  app.post('/api/cc/review/answer', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Partial<ReviewAnswerRequest> & { queue?: unknown };
      const sittingId = typeof body.sittingId === 'string' ? body.sittingId.trim() : '';
      const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
      const value = typeof body.value === 'string' ? body.value.trim() : '';
      const queueSlug = parseQueueSlug(body.queue);
      const note = typeof body.note === 'string' ? body.note.trim() : undefined;
      const secondsOnItem =
        typeof body.secondsOnItem === 'number' && Number.isFinite(body.secondsOnItem)
          ? Math.max(0, Math.min(MAX_SECONDS_ON_ITEM, Math.round(body.secondsOnItem)))
          : 0;

      if (!sittingId || !itemId || !VALID_ANSWERS.has(value) || !queueSlug) {
        res.status(400).json({
          error: 'Invalid review answer request.',
          nextAction: 'Choose Yes, No, or Unsure and try again.',
        });
        return;
      }
      if (note && note.length > MAX_NOTE_LENGTH) {
        res.status(400).json({
          error: `Note must be ${MAX_NOTE_LENGTH} characters or fewer.`,
          nextAction: 'Shorten the note and try again.',
        });
        return;
      }

      const config = await store.getQueueConfig(queueSlug);
      const viewer = viewerEmailFromReq(req);
      if (!config || !isMemberOfQueue(config, viewer) || !viewer) {
        res.status(403).json({
          reason: 'not_reviewer',
          ask: config?.adminContact || 'your Command Center admin',
        });
        return;
      }

      // Server stamps answered_by strictly from OBO identity (never trusts client-supplied answered_by)
      const outcome = await store.saveAnswer(config.queue, itemId, {
        value: value as ReviewAnswerValue,
        answeredBy: `human:${viewer}`,
        answeredAt: new Date(nowFn()).toISOString(),
        ...(note ? { note } : {}),
        secondsOnItem,
        sittingId,
      });

      if (!outcome.ok) {
        if (outcome.reason === 'already_answered') {
          res.status(409).json({ reason: 'already_answered' });
          return;
        }
        res.status(404).json({
          error: 'Review item not found.',
          nextAction: 'Reload the sitting to fetch current items.',
        });
        return;
      }

      const response: ReviewAnswerResponse = { saved: true };
      res.json(response);
    } catch {
      res.status(502).json({
        error: 'The review service did not respond.',
        nextAction: 'Retry saving this answer.',
      });
    }
  });

  // Contract §4: POST /api/cc/review/skip
  app.post('/api/cc/review/skip', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { sittingId?: unknown; itemId?: unknown; reason?: unknown; queue?: unknown };
      const sittingId = typeof body.sittingId === 'string' ? body.sittingId.trim() : '';
      const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const queueSlug = parseQueueSlug(body.queue);

      if (!sittingId || !itemId || !VALID_SKIP_REASONS.has(reason) || !queueSlug) {
        res.status(400).json({
          error: 'Invalid skip request.',
          nextAction: 'Provide a valid skip reason and try again.',
        });
        return;
      }

      const config = await store.getQueueConfig(queueSlug);
      const viewer = viewerEmailFromReq(req);
      if (!config || !isMemberOfQueue(config, viewer) || !viewer) {
        res.status(403).json({
          reason: 'not_reviewer',
          ask: config?.adminContact || 'your Command Center admin',
        });
        return;
      }

      const outcome = await store.saveSkip(config.queue, itemId, {
        by: `human:${viewer}`,
        at: new Date(nowFn()).toISOString(),
        reason: reason as ReviewSkipReason,
        sitting_id: sittingId,
      });

      if (!outcome.ok) {
        res.status(404).json({
          error: 'Review item not found.',
          nextAction: 'Reload the sitting to continue.',
        });
        return;
      }

      res.json({ skipped: true });
    } catch {
      res.status(502).json({
        error: 'The review service did not respond.',
        nextAction: 'Retry skipping this item.',
      });
    }
  });
}
