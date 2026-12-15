/**
 * Shared server-side types, diff parsing, and pure review state-machine rules
 * used identically by both the production OBO SQL adapter (`adapter.ts`) and
 * the test-only `InMemoryReviewStore` (`tests/admin/server/review/in-memory-store.ts`).
 */

import {
  DEFAULT_QUESTION_ID,
  DEFAULT_QUESTION_PROMPT,
  DEFAULT_WEEKLY_TARGET,
  MAX_SECONDS_ON_ITEM,
  MEASURED_ESTIMATE_MIN_ANSWERS,
  REVIEW_DECISIVE_VALUE_SET,
  REVIEW_EXPIRY_DAYS,
  SEEDED_SECONDS_PER_REVIEW,
  UNSURE_CAUTION_THRESHOLD,
  type GraderAgreementSummary,
  type ReviewAnswerValue,
  type ReviewDecisiveAnswerValue,
  type ReviewDiffFileStatus,
  type ReviewEstimateBasis,
  type ReviewReasonTagId,
  type ReviewSkipReason,
  type SecondReviewStatus,
} from '../../shared/review-types';

export type ReviewSamplingCell = 'cand_pass' | 'cand_fail' | 'curr_pass' | 'curr_fail';
export type LegacyOrCurrentAnswerValue = ReviewAnswerValue | 'yes' | 'no';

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

/**
 * Row model matching the 13-column append-only UC table `cap_evals.faithfulness_answers`
 * declared in `infra/terraform/workspace/eval_results.tf` (plus normalized legacy rows from
 * `cap_evals.faithfulness_review.expectations`).
 */
export interface StoredReviewAnswerEvent {
  answerId: string;
  sampleKey: string;
  queue: string;
  sittingId: string;
  eventKind: 'answer' | 'skip';
  level: LegacyOrCurrentAnswerValue | null;
  reasons: ReviewReasonTagId[];
  note: string | null;
  secondsOnItem: number | null;
  skipReason: ReviewSkipReason | null;
  secondReviewStatus: SecondReviewStatus | null;
  /** Always `human:<email>` (stamped by SQL `concat('human:', current_user())`). */
  answeredBy: string;
  answeredAt: string;
}

/**
 * Internal source record held server-side ONLY.
 * May contain sensitive metadata (setup/arm, grader verdict, judge answer, task slug,
 * measurement scrubTerms, prior events) that MUST NEVER cross the HTTP boundary.
 */
export interface InternalReviewItem {
  itemId: string;
  queue: string;
  repo: string;
  request: string;
  files: InternalReviewFileInput[];
  queuedAt: string;
  /** Internal-only cell metadata for WP2.1 4-cell balancing; stripped before response. */
  cell?: ReviewSamplingCell;
  graderPassed?: boolean;
  /** Measurement's own distinguishing terms (harness, model, service, candidate/run/trial/comparison IDs). */
  scrubTerms?: string[];
  /** Optional suite-defined question_prompt (scrubbed + linted before response). */
  questionPrompt?: string | null;
  /** Optional human-readable suite label (never a task slug or setup/arm). */
  suiteLabel?: string | null;
  /** All recorded human answer/skip events for this item (from `faithfulness_answers` + legacy `expectations`). */
  events: StoredReviewAnswerEvent[];
  /** Optional extra internal fields from upstream records; strictly ignored by allowlist projection. */
  [extraKey: string]: unknown;
}

export interface ReviewQueueSnapshot {
  queue: string;
  suiteLabel: string | null;
  questionId: string;
  questionPrompt: string | null;
  adminContact: string;
  weeklyDone: number;
  weeklyTarget: number;
  needsMoreAnswers: number;
  nextSampleNote: string | null;
  measuredSecondsHistory: number[];
  /** Viewer identity stamped from OBO SQL `current_user()` (e.g. `human:alice@example.com`). */
  viewerAnsweredBy: string;
  /** Whether the viewer holds reviewer privileges (SELECT on review + SELECT/MODIFY on answers). */
  isReviewer: boolean;
  /** Pending items with no assigned reviewer group (shown only to non-reviewer admins on Home). */
  unassignedPending: number;
  items: InternalReviewItem[];
  /** Queue-level distinguishing scrub terms aggregated across the measurement. */
  scrubTerms: string[];
}

export interface ReviewItemMetaEntry {
  cell?: ReviewSamplingCell;
  terms: string[];
}

export type ReviewItemMetaResult =
  | { ok: true; bySampleKey: Map<string, ReviewItemMetaEntry>; globalTerms: string[] }
  | { ok: false; reason: 'not_found' | 'unavailable'; message: string };

export interface ReviewAnswerWriteInput {
  sittingId: string;
  queue: string;
  itemId: string;
  value: ReviewAnswerValue;
  reasons: ReviewReasonTagId[];
  note: string | null;
  secondsOnItem: number;
}

export interface ReviewSkipWriteInput {
  sittingId: string;
  queue: string;
  itemId: string;
  reason: ReviewSkipReason;
}

export type ReviewStoreReadResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: 'not_reviewer'; ask: string; reviewersGroup?: string }
  | { ok: false; reason: 'unavailable'; message: string };

export type ReviewStoreSaveAnswerResult =
  | { ok: true; secondReviewStatus: SecondReviewStatus }
  | { ok: false; reason: 'not_found' | 'already_answered' }
  | { ok: false; reason: 'not_reviewer'; ask: string; reviewersGroup?: string }
  | { ok: false; reason: 'unavailable'; message: string };

export type ReviewStoreSaveSkipResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'not_reviewer'; ask: string; reviewersGroup?: string }
  | { ok: false; reason: 'unavailable'; message: string };

export interface ReviewStore {
  /** Identifies store implementation (used by B1 guard tests). */
  readonly kind: 'obo_sql' | 'in_memory_test_only';
  /** Runs strictly inside `asUser(req, ...)` (OBO identity). */
  loadQueueSnapshot(queue: string): Promise<ReviewStoreReadResult<ReviewQueueSnapshot>>;
  /**
   * Runs strictly OUTSIDE `asUser(req, ...)` as the app's own SP identity (S1-1 Option 2).
   * Reads `/Volumes/<catalog>/cap_evals/faithfulness_meta/v1/items/<sample_key>.json` via Files API.
   */
  loadItemMeta(sampleKeys: ReadonlyArray<string>): Promise<ReviewItemMetaResult>;
  /** Runs strictly inside `asUser(req, ...)` (OBO identity). */
  saveAnswer(input: ReviewAnswerWriteInput): Promise<ReviewStoreSaveAnswerResult>;
  /** Runs strictly inside `asUser(req, ...)` (OBO identity). */
  saveSkip(input: ReviewSkipWriteInput): Promise<ReviewStoreSaveSkipResult>;
}

export function normalizeHumanIdentity(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.startsWith('human:') ? trimmed : `human:${trimmed}`;
}

export function isHumanAnsweredBy(answeredBy: string | null | undefined): boolean {
  if (!answeredBy) return false;
  const lower = answeredBy.trim().toLowerCase();
  if (!lower) return false;
  return !lower.startsWith('rule:') && !lower.startsWith('judge:') && lower !== 'expiry_default';
}

export function isDecisiveAnswerValue(value: string | null | undefined): boolean {
  if (!value) return false;
  return REVIEW_DECISIVE_VALUE_SET.has(value) || value === 'yes' || value === 'no';
}

export function isItemExpired(queuedAt: string, nowMs: number): boolean {
  const queuedMs = Date.parse(queuedAt);
  if (!Number.isFinite(queuedMs)) return false;
  return nowMs - queuedMs > REVIEW_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
}

export function currentUtcWeekStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = day === 0 ? 6 : day - 1;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMonday, 0, 0, 0, 0);
}

export interface ItemHumanResolutionState {
  /** Latest effective answer event per human reviewer (sorted newest first). */
  latestByHuman: Map<string, StoredReviewAnswerEvent>;
  /** Winning decisive answer event if any human resolved the item. */
  decisiveEvent: StoredReviewAnswerEvent | null;
  /** Distinct human reviewers whose latest event is `unsure`. */
  unsureHumans: StoredReviewAnswerEvent[];
  /** Computed second-review status. */
  secondReviewStatus: SecondReviewStatus;
  /** True when the item is closed (decisive human answer OR `request_unclear`). */
  closed: boolean;
}

function eventTimeMs(ev: StoredReviewAnswerEvent): number {
  const ms = Date.parse(ev.answeredAt);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Reduces append-only `faithfulness_answers` + legacy `expectations` events for a single item
 * into its current human resolution state.
 *
 * Rules (Contract v3 §3 & §6C):
 * - Ignore `event_kind = 'skip'` and non-human rows (`rule:*`, `judge:*`, `expiry_default`).
 * - Per human reviewer: latest `answered_at` wins (so same-sitting `←` Back edits supersede cleanly).
 * - Across humans: a decisive level (`as_is`..`wrong`, or legacy `yes`/`no`) beats `unsure`.
 * - Two distinct humans whose latest answer is `unsure` mark `request_unclear` and close the item.
 */
export function reduceItemHumanState(events: ReadonlyArray<StoredReviewAnswerEvent>): ItemHumanResolutionState {
  const answerEvents = events
    .filter((ev) => ev.eventKind === 'answer' && ev.level !== null && isHumanAnsweredBy(ev.answeredBy))
    .slice()
    .sort((a, b) => {
      const diff = eventTimeMs(a) - eventTimeMs(b);
      if (diff !== 0) return diff;
      return a.answerId.localeCompare(b.answerId);
    });

  const latestByHuman = new Map<string, StoredReviewAnswerEvent>();
  for (const ev of answerEvents) {
    const key = normalizeHumanIdentity(ev.answeredBy);
    if (!key) continue;
    latestByHuman.set(key, ev);
  }

  const decisiveEvents: StoredReviewAnswerEvent[] = [];
  const unsureHumans: StoredReviewAnswerEvent[] = [];
  for (const ev of latestByHuman.values()) {
    if (isDecisiveAnswerValue(ev.level)) {
      decisiveEvents.push(ev);
    } else if (ev.level === 'unsure') {
      unsureHumans.push(ev);
    }
  }
  decisiveEvents.sort((a, b) => eventTimeMs(b) - eventTimeMs(a));
  unsureHumans.sort((a, b) => eventTimeMs(a) - eventTimeMs(b));

  const decisiveEvent = decisiveEvents[0] ?? null;
  let secondReviewStatus: SecondReviewStatus = 'none';
  if (decisiveEvent) {
    secondReviewStatus = unsureHumans.length > 0 ? 'resolved_by_second_reviewer' : 'none';
  } else if (unsureHumans.length >= 2) {
    secondReviewStatus = 'request_unclear';
  } else if (unsureHumans.length === 1) {
    secondReviewStatus = 'awaiting_second_reviewer';
  }

  const closed = decisiveEvent !== null || secondReviewStatus === 'request_unclear';
  return {
    latestByHuman,
    decisiveEvent,
    unsureHumans,
    secondReviewStatus,
    closed,
  };
}

/**
 * Evaluates Contract v3 §3 concurrency and second-reviewer rules before appending a new answer row.
 * Shared verbatim between `OboSqlReviewStore` and `InMemoryReviewStore` (S6 contract parity).
 */
export function evaluateAnswerWriteRules(
  existingEvents: ReadonlyArray<StoredReviewAnswerEvent>,
  viewerAnsweredBy: string,
  sittingId: string,
  newValue: ReviewAnswerValue
): { ok: true; nextSecondReviewStatus: SecondReviewStatus } | { ok: false; reason: 'already_answered' } {
  const viewerKey = normalizeHumanIdentity(viewerAnsweredBy);
  const state = reduceItemHumanState(existingEvents);

  // 1. If a decisive human answer exists:
  //    - allow ONLY if it belongs to THIS reviewer under the SAME sittingId (in-sitting Back edit or lost-response retry).
  if (state.decisiveEvent) {
    const ownerKey = normalizeHumanIdentity(state.decisiveEvent.answeredBy);
    const sameReviewerSameSitting = ownerKey === viewerKey && state.decisiveEvent.sittingId === sittingId;
    if (!sameReviewerSameSitting) {
      return { ok: false, reason: 'already_answered' };
    }
  }

  // 2. If `request_unclear` (2 distinct human unsures):
  //    - allow ONLY if THIS reviewer is editing their own second unsure within the SAME sittingId.
  if (state.secondReviewStatus === 'request_unclear') {
    const ownEvent = state.latestByHuman.get(viewerKey);
    const sameSittingEdit = ownEvent !== undefined && ownEvent.sittingId === sittingId;
    if (!sameSittingEdit) {
      return { ok: false, reason: 'already_answered' };
    }
  }

  // 3. If `awaiting_second_reviewer` and the first unsure came from THIS reviewer under a DIFFERENT sittingId -> 409.
  if (state.secondReviewStatus === 'awaiting_second_reviewer') {
    const firstUnsure = state.unsureHumans[0];
    if (firstUnsure) {
      const firstKey = normalizeHumanIdentity(firstUnsure.answeredBy);
      if (firstKey === viewerKey && firstUnsure.sittingId !== sittingId) {
        return { ok: false, reason: 'already_answered' };
      }
    }
  }

  // 4. Compute resulting `second_review_status` based on OTHER distinct humans' existing `unsure` rows.
  const otherUnsures = state.unsureHumans.filter((ev) => normalizeHumanIdentity(ev.answeredBy) !== viewerKey);
  let nextSecondReviewStatus: SecondReviewStatus = 'none';
  if (newValue === 'unsure') {
    nextSecondReviewStatus = otherUnsures.length >= 1 ? 'request_unclear' : 'awaiting_second_reviewer';
  } else {
    nextSecondReviewStatus = otherUnsures.length >= 1 ? 'resolved_by_second_reviewer' : 'none';
  }

  return { ok: true, nextSecondReviewStatus };
}

/**
 * Determines whether a stored item is eligible to be offered to `viewerAnsweredBy` in a new sitting.
 */
export function isItemEligibleForViewer(item: InternalReviewItem, viewerAnsweredBy: string, nowMs: number): boolean {
  if (isItemExpired(item.queuedAt, nowMs)) return false;
  const viewerKey = normalizeHumanIdentity(viewerAnsweredBy);
  const state = reduceItemHumanState(item.events);
  if (state.closed) return false;
  if (state.secondReviewStatus === 'awaiting_second_reviewer') {
    const firstUnsure = state.unsureHumans[0];
    if (firstUnsure && normalizeHumanIdentity(firstUnsure.answeredBy) === viewerKey) {
      return false;
    }
  }
  return true;
}

/**
 * Computes sitting time estimate per spec §2.1 / §2.6 / R5 / R6 / Contract v3 §2.
 * Returns `estimateMinutes: null` when `itemCount === 0` (never invents a time for empty sittings).
 */
export function computeReviewEstimate(
  itemCount: number,
  measuredSecondsHistory: ReadonlyArray<number>
): { estimateMinutes: number | null; estimateBasis: ReviewEstimateBasis } {
  const validHistory = measuredSecondsHistory
    .filter((s) => Number.isFinite(s) && s > 0)
    .slice()
    .sort((a, b) => a - b);
  const isMeasured = validHistory.length >= MEASURED_ESTIMATE_MIN_ANSWERS;
  const estimateBasis: ReviewEstimateBasis = isMeasured ? 'measured' : 'seeded';

  if (itemCount <= 0) {
    return { estimateMinutes: null, estimateBasis };
  }

  const medianSec = isMeasured
    ? validHistory.length % 2 === 1
      ? validHistory[Math.floor(validHistory.length / 2)]
      : (validHistory[validHistory.length / 2 - 1] + validHistory[validHistory.length / 2]) / 2
    : SEEDED_SECONDS_PER_REVIEW;

  const rawSeconds = medianSec * itemCount;
  const roundedUpTo5Min = Math.max(5, Math.ceil(rawSeconds / 300) * 5);
  return { estimateMinutes: roundedUpTo5Min, estimateBasis };
}

/**
 * Balances selected sitting items evenly across WP2.1's 4 cells (`setup x grader`),
 * then shuffles the final list randomly server-side so position carries zero signal (§5).
 */
export function balanceAndShuffleSitting(
  eligible: ReadonlyArray<InternalReviewItem>,
  size: number,
  rng: () => number = Math.random
): InternalReviewItem[] {
  const buckets: Record<string, InternalReviewItem[]> = {
    cand_pass: [],
    cand_fail: [],
    curr_pass: [],
    curr_fail: [],
    other: [],
  };
  for (const item of eligible) {
    const key = item.cell && item.cell in buckets ? item.cell : 'other';
    buckets[key].push(item);
  }
  for (const arr of Object.values(buckets)) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  }

  const fourCells = ['cand_pass', 'cand_fail', 'curr_pass', 'curr_fail'];
  // M2: shuffle cell order per sitting so the extra slot (e.g. 5th item across 4 cells) is uniformly distributed (§5).
  for (let i = fourCells.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = fourCells[i];
    fourCells[i] = fourCells[j];
    fourCells[j] = tmp;
  }
  const cellOrder = [...fourCells, 'other'];
  const picked: InternalReviewItem[] = [];
  let madeProgress = true;
  while (picked.length < size && madeProgress) {
    madeProgress = false;
    for (const cell of cellOrder) {
      if (picked.length >= size) break;
      const next = buckets[cell].shift();
      if (next) {
        picked.push(next);
        madeProgress = true;
      }
    }
  }

  // Final server-side shuffle so position carries zero cell signal.
  for (let i = picked.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = picked[i];
    picked[i] = picked[j];
    picked[j] = tmp;
  }
  return picked;
}

/**
 * Parses unified diff text stored in `cap_evals.faithfulness_review` (`inputs.diff` + `inputs.changed_files`)
 * into structured `InternalReviewFileInput[]` entries for `ReviewDiffViewer`.
 */
export function parseUnifiedDiffToFiles(
  rawDiff: string,
  changedFilesHint: ReadonlyArray<{ status?: string; path?: string }> = []
): InternalReviewFileInput[] {
  const statusByPath = new Map<string, ReviewDiffFileStatus>();
  for (const entry of changedFilesHint) {
    const p = typeof entry.path === 'string' ? entry.path.trim() : '';
    const s = typeof entry.status === 'string' ? entry.status.trim().toUpperCase() : '';
    if (!p) continue;
    const mapped: ReviewDiffFileStatus = s === 'A' ? 'A' : s === 'D' ? 'D' : s.startsWith('R') ? 'R' : 'M';
    statusByPath.set(p, mapped);
  }

  const normalized = (rawDiff ?? '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    // Fallback to changedFilesHint if diff text is empty (e.g., missing/unreadable)
    return changedFilesHint
      .filter((e): e is { status?: string; path: string } => typeof e.path === 'string' && e.path.trim().length > 0)
      .map((e) => ({
        path: e.path.trim(),
        status: statusByPath.get(e.path.trim()) ?? 'M',
        added: 0,
        removed: 0,
        binary: false,
        sizeBytes: 0,
        patch: '',
      }));
  }

  const lines = normalized.split('\n');
  const sections: Array<{ path: string; oldPath?: string; lines: string[]; binary: boolean }> = [];
  let current: { path: string; oldPath?: string; lines: string[]; binary: boolean } | null = null;

  const stripPrefix = (raw: string): string => {
    const cleaned = raw.trim().replace(/\t.*$/, '');
    if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) return cleaned.slice(2);
    return cleaned;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      const fromPath = stripPrefix(line.slice(4));
      const toPath = stripPrefix(lines[i + 1].slice(4));
      const filePath = toPath && toPath !== '/dev/null' ? toPath : fromPath;
      const oldPath =
        fromPath && fromPath !== '/dev/null' && toPath && toPath !== '/dev/null' && fromPath !== toPath
          ? fromPath
          : undefined;
      current = { path: filePath, oldPath, lines: [], binary: false };
      sections.push(current);
      i += 1; // skip +++ line
      continue;
    }
    if (line.startsWith('Not shown (binary, not UTF-8')) {
      const colonIdx = line.lastIndexOf(':');
      const filePath = colonIdx >= 0 ? line.slice(colonIdx + 1).trim() : 'binary-file';
      sections.push({ path: filePath, lines: [], binary: true });
      current = null;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }

  if (sections.length === 0 && changedFilesHint.length > 0) {
    return changedFilesHint
      .filter((e): e is { status?: string; path: string } => typeof e.path === 'string' && e.path.trim().length > 0)
      .map((e) => ({
        path: e.path.trim(),
        status: statusByPath.get(e.path.trim()) ?? 'M',
        added: 0,
        removed: 0,
        binary: false,
        sizeBytes: 0,
        patch: normalized,
      }));
  }

  return sections.map((sec) => {
    let added = 0;
    let removed = 0;
    for (const l of sec.lines) {
      if (l.startsWith('+') && !l.startsWith('+++')) added += 1;
      else if (l.startsWith('-') && !l.startsWith('---')) removed += 1;
    }
    const status: ReviewDiffFileStatus = sec.oldPath
      ? 'R'
      : (statusByPath.get(sec.path) ?? (removed === 0 && added > 0 ? 'A' : added === 0 && removed > 0 ? 'D' : 'M'));
    const patch = sec.lines.join('\n').replace(/\n+$/, '');
    return {
      path: sec.path,
      ...(sec.oldPath ? { oldPath: sec.oldPath } : {}),
      status,
      added,
      removed,
      binary: sec.binary,
      sizeBytes: sec.binary ? 0 : Buffer.byteLength(patch, 'utf8'),
      patch,
    };
  });
}

/**
 * Analysis-only agreement helper (NEVER sent to `/review` endpoints).
 * Maps stored 4-level answers through the pre-registered cutoff (`accept` or `strict`)
 * and excludes `unsure` and skips from denominators (§4.1 / R7).
 */
export function computeGraderAgreement(
  items: ReadonlyArray<InternalReviewItem>,
  cutoff: 'accept' | 'strict' = 'accept'
): GraderAgreementSummary {
  let agreed = 0;
  let decisiveTotal = 0;
  let unsureCount = 0;
  let requestUnclearCount = 0;
  let skippedCount = 0;
  let falsePassCount = 0;
  let falseFailCount = 0;
  const levels: Record<ReviewDecisiveAnswerValue, number> = {
    as_is: 0,
    small_fixes: 0,
    rework: 0,
    wrong: 0,
  };

  for (const item of items) {
    skippedCount += item.events.filter((e) => e.eventKind === 'skip').length;
    const state = reduceItemHumanState(item.events);
    if (state.secondReviewStatus === 'request_unclear') {
      requestUnclearCount += 1;
      unsureCount += 1;
      continue;
    }
    if (state.decisiveEvent && state.decisiveEvent.level) {
      const lv = state.decisiveEvent.level;
      let humanYes: boolean | null = null;
      if (lv === 'as_is') {
        levels.as_is += 1;
        humanYes = true;
      } else if (lv === 'small_fixes') {
        levels.small_fixes += 1;
        humanYes = cutoff === 'accept';
      } else if (lv === 'rework') {
        levels.rework += 1;
        humanYes = false;
      } else if (lv === 'wrong') {
        levels.wrong += 1;
        humanYes = false;
      } else if (lv === 'yes') {
        // Legacy binary `yes`: counts as yes under `accept`, unmapped (excluded) under `strict` (Contract v3 §5).
        humanYes = cutoff === 'accept' ? true : null;
      } else if (lv === 'no') {
        humanYes = false;
      }

      if (humanYes !== null) {
        decisiveTotal += 1;
        if (typeof item.graderPassed === 'boolean') {
          if (item.graderPassed === humanYes) agreed += 1;
          else if (item.graderPassed && !humanYes) falsePassCount += 1;
          else falseFailCount += 1;
        }
      }
    } else if (state.unsureHumans.length > 0) {
      unsureCount += 1;
    }
  }

  const denomForUnsure = decisiveTotal + unsureCount;
  const unsureRate = denomForUnsure > 0 ? unsureCount / denomForUnsure : 0;
  return {
    agreed,
    decisiveTotal,
    unsureCount,
    requestUnclearCount,
    skippedCount,
    falsePassCount,
    falseFailCount,
    unsureRate,
    unsureCaution: denomForUnsure > 0 && unsureRate > UNSURE_CAUTION_THRESHOLD,
    levels,
  };
}

/**
 * Counts team weekly completions (`week.done`) and per-item review durations
 * across DISTINCT items (`sampleKey`), never raw append-only events (S3).
 *
 * - Same-sitting `← Back` edits or second-reviewer resolutions count as ONE item in `weeklyDone`
 *   and contribute ONE entry to `measuredSecondsHistory` (summing same-reviewer same-sitting
 *   edits on that item, capped at `MAX_SECONDS_ON_ITEM`).
 * - Skips and automated/judge rows are excluded.
 */
export function summarizeDistinctItemMetrics(
  eventsBySample: ReadonlyMap<string, ReadonlyArray<StoredReviewAnswerEvent>>,
  weekStartMs: number
): { weeklyDone: number; measuredSecondsHistory: number[] } {
  let weeklyDone = 0;
  const measuredSecondsHistory: number[] = [];

  for (const events of eventsBySample.values()) {
    const state = reduceItemHumanState(events);
    const representative =
      state.decisiveEvent ?? (state.unsureHumans.length > 0 ? state.unsureHumans[state.unsureHumans.length - 1] : null);
    if (!representative) continue;

    const ts = Date.parse(representative.answeredAt);
    if (Number.isFinite(ts) && ts >= weekStartMs) {
      weeklyDone += 1;
    }

    const repHuman = normalizeHumanIdentity(representative.answeredBy);
    let itemSeconds = 0;
    for (const ev of events) {
      if (ev.eventKind !== 'answer' || !isHumanAnsweredBy(ev.answeredBy)) continue;
      if (normalizeHumanIdentity(ev.answeredBy) !== repHuman) continue;
      if (representative.sittingId && ev.sittingId && ev.sittingId !== representative.sittingId) continue;
      if (ev.secondsOnItem !== null && ev.secondsOnItem > 0) {
        itemSeconds += ev.secondsOnItem;
      }
    }
    if (itemSeconds <= 0 && representative.secondsOnItem !== null && representative.secondsOnItem > 0) {
      itemSeconds = representative.secondsOnItem;
    }
    if (itemSeconds > 0) {
      measuredSecondsHistory.push(Math.min(MAX_SECONDS_ON_ITEM, itemSeconds));
    }
  }

  return { weeklyDone, measuredSecondsHistory };
}

export const DEFAULT_STORE_QUESTION_ID = DEFAULT_QUESTION_ID;
export const DEFAULT_STORE_QUESTION_PROMPT = DEFAULT_QUESTION_PROMPT;
export const DEFAULT_STORE_WEEKLY_TARGET = DEFAULT_WEEKLY_TARGET;
