/**
 * Production OBO SQL adapter for `/review` (Contract v3 §6C, b01b9c39 B1).
 *
 * Reads blind items from `<catalog>.cap_evals.faithfulness_review` and reads/appends
 * human answers & skips to `<catalog>.cap_evals.faithfulness_answers` (13 columns,
 * `delta.appendOnly = "true"`, declared in `infra/terraform/workspace/eval_results.tf`)
 * strictly through the SQL warehouse as the signed-in user (OBO).
 *
 * Security invariants:
 * - Zero new `user_api_scopes` (uses existing `sql` scope).
 * - `answered_by` is ALWAYS stamped by SQL `concat('human:', current_user())`, never from request JSON.
 * - `answered_at` is ALWAYS stamped by SQL `current_timestamp()`.
 * - `level` stores the raw 4-level grade (`as_is | small_fixes | rework | wrong | unsure`), never a cutoff-derived binary.
 * - UC `PERMISSION_DENIED` maps cleanly to `not_reviewer` (never a raw 403 stack trace).
 */

import crypto from 'node:crypto';
import {
  DEFAULT_QUESTION_ID,
  DEFAULT_REVIEW_QUEUE,
  DEFAULT_WEEKLY_TARGET,
  REVIEW_REASON_TAG_ID_SET,
  type ReviewReasonTagId,
  type ReviewSkipReason,
  type SecondReviewStatus,
} from '../../shared/review-types';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  runSqlStatement,
  type ApiCall,
} from '../install-record';
import {
  currentUtcWeekStartMs,
  evaluateAnswerWriteRules,
  isHumanAnsweredBy,
  normalizeHumanIdentity,
  parseUnifiedDiffToFiles,
  reduceItemHumanState,
  summarizeDistinctItemMetrics,
  type InternalReviewItem,
  type LegacyOrCurrentAnswerValue,
  type ReviewAnswerWriteInput,
  type ReviewItemMetaEntry,
  type ReviewItemMetaResult,
  type ReviewQueueSnapshot,
  type ReviewSamplingCell,
  type ReviewSkipWriteInput,
  type ReviewStore,
  type ReviewStoreReadResult,
  type ReviewStoreSaveAnswerResult,
  type ReviewStoreSaveSkipResult,
  type StoredReviewAnswerEvent,
} from './store-types';

export const FAITHFULNESS_REVIEW_TABLE = 'cap_evals.faithfulness_review';
export const FAITHFULNESS_ANSWERS_TABLE = 'cap_evals.faithfulness_answers';
export const FAITHFULNESS_ITEM_META_TABLE = 'cap_evals.faithfulness_item_meta';

const SP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_QUERY_CHUNK_SIZE = 100;

export type ReviewSqlRunner = (statement: string, params?: Record<string, string>) => Promise<(string | null)[][]>;

export interface OboSqlReviewStoreConfig {
  catalog: string;
  warehouse: string;
  /** Configured UC account group whose members may review (S2; defaults to cap-reviewers-<workspaceId>-<env>). */
  reviewersGroup?: string;
  adminContact?: string;
  apiCall?: ApiCall;
  /** Optional OBO SQL runner override for unit / contract tests (defaults to OBO `runSqlStatement`). */
  runSql?: ReviewSqlRunner;
  /**
   * Server-side SP SQL runner executed strictly OUTSIDE `appkit.asUser(req).run(...)` (Contract v4 / M3).
   * Reads `<catalog>.cap_evals.faithfulness_item_meta` as the app's own SP (`local.admin_app_sp`), never OBO.
   */
  spRunSql?: ReviewSqlRunner;
  /** Server-side warning logger for fail-closed item-meta failures. */
  logWarn?: (message: string) => void;
  now?: () => number;
  uuid?: () => string;
}

const VALID_SECOND_REVIEW_STATUSES: ReadonlySet<string> = new Set([
  'none',
  'awaiting_second_reviewer',
  'resolved_by_second_reviewer',
  'request_unclear',
]);
const VALID_SKIP_REASONS: ReadonlySet<string> = new Set(['too_large', 'unreadable', 'missing']);
const VALID_STORED_LEVELS: ReadonlySet<string> = new Set([
  'as_is',
  'small_fixes',
  'rework',
  'wrong',
  'unsure',
  'yes',
  'no',
]);

function safeJsonParse(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseReasonsJson(raw: string | null | undefined): ReviewReasonTagId[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (tag): tag is ReviewReasonTagId => typeof tag === 'string' && REVIEW_REASON_TAG_ID_SET.has(tag)
    );
  } catch {
    return [];
  }
}

function parseOptionalInt(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function parseStoredLevel(raw: string | null | undefined): LegacyOrCurrentAnswerValue | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  return VALID_STORED_LEVELS.has(lower) ? (lower as LegacyOrCurrentAnswerValue) : null;
}

function parseSecondReviewStatus(raw: string | null | undefined): SecondReviewStatus | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  return VALID_SECOND_REVIEW_STATUSES.has(lower) ? (lower as SecondReviewStatus) : null;
}

function parseSkipReason(raw: string | null | undefined): ReviewSkipReason | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  return VALID_SKIP_REASONS.has(lower) ? (lower as ReviewSkipReason) : null;
}

function isTableNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\bwarehouse\b/i.test(msg)) return false;
  return /TABLE_OR_VIEW_NOT_FOUND|RESOURCE_DOES_NOT_EXIST|cannot be found|does not exist/i.test(msg);
}

function isMissingGroupError(err: unknown, reviewersGroup: string): boolean {
  const group = reviewersGroup.trim();
  if (!group) return false;
  const msg = err instanceof Error ? err.message : String(err);
  // 4c 10:32Z: require the configured group name in the error text so unrelated
  // RESOURCE_DOES_NOT_EXIST errors (e.g. a deleted SQL warehouse) stay 503 unavailable, never 403 not_reviewer.
  if (!msg.toLowerCase().includes(group.toLowerCase())) return false;
  const code =
    typeof err === 'object' &&
    err !== null &&
    'errorCode' in err &&
    typeof (err as { errorCode?: unknown }).errorCode === 'string'
      ? (err as { errorCode: string }).errorCode
      : '';
  if (/RESOURCE_DOES_NOT_EXIST|GROUP_NOT_FOUND|PRINCIPAL_DOES_NOT_EXIST/i.test(code)) return true;
  return /RESOURCE_DOES_NOT_EXIST|GROUP_NOT_FOUND|PRINCIPAL_DOES_NOT_EXIST|cannot be found|does not exist|not found/i.test(
    msg
  );
}

/**
 * Extracts legacy human expectations written to `cap_evals.faithfulness_review.expectations`
 * (e.g. from the Databricks Reviews UI) so dual-store conflict and eligibility checks honor them.
 */
function parseLegacyExpectationEvents(
  sampleKey: string,
  queue: string,
  expectationsJson: string | null,
  lastUpdatedBy: string | null,
  lastUpdateTime: string | null
): StoredReviewAnswerEvent[] {
  const exp = safeJsonParse(expectationsJson);
  if (!exp) return [];
  const rawVerdict = exp.faithfulness_verdict;
  if (rawVerdict === undefined || rawVerdict === null) return [];

  let level: LegacyOrCurrentAnswerValue | null = null;
  let answeredBy = lastUpdatedBy ? normalizeHumanIdentity(lastUpdatedBy) : '';
  let answeredAt = lastUpdateTime ?? '';
  let sittingId = 'legacy';
  let note: string | null = null;
  let secondsOnItem: number | null = null;

  if (typeof rawVerdict === 'string') {
    level = parseStoredLevel(rawVerdict);
  } else if (typeof rawVerdict === 'object' && !Array.isArray(rawVerdict)) {
    const rec = rawVerdict as Record<string, unknown>;
    level = parseStoredLevel(typeof rec.value === 'string' ? rec.value : null);
    if (typeof rec.answered_by === 'string' && rec.answered_by.trim()) {
      answeredBy = rec.answered_by.trim();
    }
    if (typeof rec.answered_at === 'string' && rec.answered_at.trim()) {
      answeredAt = rec.answered_at.trim();
    }
    if (typeof rec.sitting_id === 'string' && rec.sitting_id.trim()) {
      sittingId = rec.sitting_id.trim();
    }
    if (typeof rec.note === 'string' && rec.note.trim()) {
      note = rec.note.trim();
    }
    if (typeof rec.seconds_on_item === 'number' && Number.isFinite(rec.seconds_on_item)) {
      secondsOnItem = Math.trunc(rec.seconds_on_item);
    }
  }

  if (!level || !isHumanAnsweredBy(answeredBy)) return [];
  return [
    {
      answerId: `legacy:${sampleKey}`,
      sampleKey,
      queue,
      sittingId,
      eventKind: 'answer',
      level,
      reasons: [],
      note,
      secondsOnItem,
      skipReason: null,
      secondReviewStatus: level === 'unsure' ? 'awaiting_second_reviewer' : 'none',
      answeredBy: normalizeHumanIdentity(answeredBy),
      answeredAt: answeredAt || new Date(0).toISOString(),
    },
  ];
}

function parseAnswerRow(row: (string | null)[]): StoredReviewAnswerEvent | null {
  // Exact 13-column SELECT order matching `eval_results.tf`:
  // 0: answer_id, 1: sample_key, 2: queue, 3: sitting_id, 4: event_kind,
  // 5: level, 6: reasons_json, 7: note, 8: seconds_on_item, 9: skip_reason,
  // 10: second_review_status, 11: answered_by, 12: answered_at
  const answerId = (row[0] ?? '').trim();
  const sampleKey = (row[1] ?? '').trim();
  const queue = (row[2] ?? DEFAULT_REVIEW_QUEUE).trim() || DEFAULT_REVIEW_QUEUE;
  const sittingId = (row[3] ?? '').trim();
  const eventKindRaw = (row[4] ?? '').trim().toLowerCase();
  if (!answerId || !sampleKey || (eventKindRaw !== 'answer' && eventKindRaw !== 'skip')) {
    return null;
  }
  return {
    answerId,
    sampleKey,
    queue,
    sittingId,
    eventKind: eventKindRaw,
    level: parseStoredLevel(row[5]),
    reasons: parseReasonsJson(row[6]),
    note: row[7] && row[7].trim() ? row[7].trim() : null,
    secondsOnItem: parseOptionalInt(row[8]),
    skipReason: parseSkipReason(row[9]),
    secondReviewStatus: parseSecondReviewStatus(row[10]),
    answeredBy: (row[11] ?? '').trim(),
    answeredAt: (row[12] ?? '').trim(),
  };
}

export function parseSamplingCell(raw: string | null | undefined): ReviewSamplingCell | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'cand_pass' || lower === 'cand_fail' || lower === 'curr_pass' || lower === 'curr_fail') {
    return lower;
  }
  const slashIdx = lower.lastIndexOf('/');
  if (slashIdx > 0) {
    const setupPart = lower.slice(0, slashIdx).trim();
    const outcomePart = lower.slice(slashIdx + 1).trim();
    if (outcomePart === 'pass' || outcomePart === 'fail') {
      const isCurrent = setupPart === 'current' || setupPart === 'baseline' || setupPart === 'control';
      if (isCurrent) return outcomePart === 'pass' ? 'curr_pass' : 'curr_fail';
      return outcomePart === 'pass' ? 'cand_pass' : 'cand_fail';
    }
  }
  return undefined;
}

function parseScrubTermsJson(raw: string | null | undefined): string[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
    return out;
  } catch {
    return null;
  }
}

export class OboSqlReviewStore implements ReviewStore {
  readonly kind = 'obo_sql' as const;
  private readonly catalog: string;
  private readonly warehouse: string;
  private readonly reviewersGroup: string;
  private readonly adminContact: string;
  private readonly runSql: ReviewSqlRunner;
  private readonly spRunSql?: ReviewSqlRunner;
  private readonly logWarn: (message: string) => void;
  private readonly now: () => number;
  private readonly uuid: () => string;

  constructor(config: OboSqlReviewStoreConfig) {
    if (!PLAIN_CATALOG_RE.test(config.catalog)) {
      throw new Error(`Invalid catalog name for OBO SQL review store: ${config.catalog || '(empty)'}`);
    }
    if (!config.warehouse || !config.warehouse.trim()) {
      throw new Error('DATABRICKS_WAREHOUSE_ID is required for OBO SQL review store');
    }
    this.catalog = config.catalog.trim();
    this.warehouse = config.warehouse.trim();
    this.reviewersGroup = config.reviewersGroup?.trim() ?? '';
    this.adminContact = config.adminContact?.trim() || 'your Command Center admin';
    const apiCall = config.apiCall ?? databricksRequest;
    this.runSql =
      config.runSql ?? ((statement, params = {}) => runSqlStatement(this.warehouse, statement, params, apiCall));
    this.spRunSql = config.spRunSql;
    this.logWarn = config.logWarn ?? ((msg) => console.warn(msg));
    this.now = config.now ?? (() => Date.now());
    this.uuid = config.uuid ?? (() => crypto.randomUUID());
  }

  private get reviewTable(): string {
    return `${this.catalog}.${FAITHFULNESS_REVIEW_TABLE}`;
  }

  private get answersTable(): string {
    return `${this.catalog}.${FAITHFULNESS_ANSWERS_TABLE}`;
  }

  private get itemMetaTable(): string {
    return `${this.catalog}.${FAITHFULNESS_ITEM_META_TABLE}`;
  }

  private notReviewerResult(): { ok: false; reason: 'not_reviewer'; ask: string; reviewersGroup?: string } {
    return {
      ok: false,
      reason: 'not_reviewer',
      ask: this.adminContact,
      ...(this.reviewersGroup ? { reviewersGroup: this.reviewersGroup } : {}),
    };
  }

  /**
   * S2: `isReviewer` means read-only OBO membership in the configured reviewers group
   * (`is_account_group_member(:group)` — same verified OBO pattern as `broker.ts:955-985`,
   * because Databricks Apps OBO tokens have no SCIM scope and UC account groups are invisible
   * to workspace SCIM), NEVER "can SELECT both tables". Fails closed when unconfigured or for SPs.
   */
  private async resolveReviewerIdentity(): Promise<{ viewerAnsweredBy: string; isReviewer: boolean }> {
    if (!this.reviewersGroup) {
      return { viewerAnsweredBy: '', isReviewer: false };
    }
    let rows: (string | null)[][];
    try {
      rows = await this.runSql('SELECT current_user() AS viewer, is_account_group_member(:group) AS is_member', {
        group: this.reviewersGroup,
      });
    } catch (err) {
      // Hardening (4c 10:13Z): if is_account_group_member(:group) throws RESOURCE_DOES_NOT_EXIST
      // (group does not exist yet before Release Y apply), fail closed as not_reviewer (403),
      // never "Review tables are not initialized..." or leaking raw backend messages on answer/skip.
      if (isMissingGroupError(err, this.reviewersGroup)) {
        return { viewerAnsweredBy: '', isReviewer: false };
      }
      throw err;
    }
    const rawUser = (rows[0]?.[0] ?? '').trim();
    if (!rawUser || SP_UUID_RE.test(rawUser)) {
      return { viewerAnsweredBy: '', isReviewer: false };
    }
    const rawMember: unknown = rows[0]?.[1];
    const normMember =
      typeof rawMember === 'boolean'
        ? rawMember
        : typeof rawMember === 'string'
          ? rawMember.trim().toLowerCase()
          : null;
    const isReviewer = normMember === true || normMember === 'true';
    return {
      viewerAnsweredBy: normalizeHumanIdentity(rawUser),
      isReviewer,
    };
  }

  private async loadAnswerEventsForSample(sampleKey: string): Promise<StoredReviewAnswerEvent[]> {
    const sql = `
SELECT
  answer_id,
  sample_key,
  queue,
  sitting_id,
  event_kind,
  level,
  reasons_json,
  note,
  seconds_on_item,
  skip_reason,
  second_review_status,
  answered_by,
  CAST(answered_at AS STRING) AS answered_at
FROM ${this.answersTable}
WHERE sample_key = :sample_key
ORDER BY answered_at ASC, answer_id ASC`.trim();
    const rows = await this.runSql(sql, { sample_key: sampleKey });
    const out: StoredReviewAnswerEvent[] = [];
    for (const r of rows) {
      const ev = parseAnswerRow(r);
      if (ev) out.push(ev);
    }
    return out;
  }

  private async loadLegacyEventsForSample(
    sampleKey: string,
    queue: string
  ): Promise<{
    exists: boolean;
    events: StoredReviewAnswerEvent[];
  }> {
    const sql = `
SELECT
  expectations,
  last_updated_by,
  CAST(last_update_time AS STRING) AS last_update_time
FROM ${this.reviewTable}
WHERE get_json_object(inputs, '$.sample_key') = :sample_key
LIMIT 1`.trim();
    const rows = await this.runSql(sql, { sample_key: sampleKey });
    if (rows.length === 0) {
      return { exists: false, events: [] };
    }
    const row = rows[0];
    return {
      exists: true,
      events: parseLegacyExpectationEvents(sampleKey, queue, row[0] ?? null, row[1] ?? null, row[2] ?? null),
    };
  }

  /**
   * Contract v4 §6D / M3: reads `<catalog>.cap_evals.faithfulness_item_meta`
   * (`sample_key, cell, scrub_terms_json, created_at`) strictly server-side using the app's own
   * SP identity (`spRunSql`, invoked OUTSIDE `appkit.asUser(req).run(...)`).
   *
   * Security invariants:
   * - NEVER reads raw eval trial tables, and NEVER runs OBO as the signed-in reviewer.
   * - Treats `sample_key` as completely opaque (never computes HMAC/hash of `trial_id`).
   * - Fails CLOSED when `spRunSql` is unconfigured, errors, or returns malformed `scrub_terms_json`.
   */
  async loadItemMeta(sampleKeys: ReadonlyArray<string>): Promise<ReviewItemMetaResult> {
    const uniqueKeys = Array.from(new Set(sampleKeys.map((k) => k.trim()).filter(Boolean)));
    if (uniqueKeys.length === 0) {
      return { ok: true, bySampleKey: new Map(), globalTerms: [] };
    }
    if (!this.spRunSql) {
      this.logWarn(
        '[review] faithfulness_item_meta SP reader is not configured; refusing to serve un-scrubbed items (fail closed)'
      );
      return {
        ok: false,
        reason: 'unavailable',
        message: 'Server-side SP review metadata reader is not configured.',
      };
    }

    const bySampleKey = new Map<string, ReviewItemMetaEntry>();
    const globalTermSet = new Set<string>();

    try {
      for (let offset = 0; offset < uniqueKeys.length; offset += META_QUERY_CHUNK_SIZE) {
        const chunk = uniqueKeys.slice(offset, offset + META_QUERY_CHUNK_SIZE);
        const params: Record<string, string> = {};
        const placeholders: string[] = [];
        for (let i = 0; i < chunk.length; i++) {
          const name = `k${i}`;
          params[name] = chunk[i];
          placeholders.push(`:${name}`);
        }
        const sql = `
SELECT
  sample_key,
  cell,
  scrub_terms_json,
  CAST(created_at AS STRING) AS created_at
FROM ${this.itemMetaTable}
WHERE sample_key IN (${placeholders.join(', ')})
ORDER BY created_at ASC`.trim();
        const rows = await this.spRunSql(sql, params);
        for (const r of rows) {
          const sampleKey = (r[0] ?? '').trim();
          if (!sampleKey) continue;
          const terms = parseScrubTermsJson(r[2]);
          if (terms === null) {
            this.logWarn(
              `[review] invalid scrub_terms_json in faithfulness_item_meta for sample_key ${sampleKey.slice(0, 12)}…; withholding item (fail closed)`
            );
            bySampleKey.delete(sampleKey);
            continue;
          }
          const cell = parseSamplingCell(r[1]);
          for (const t of terms) globalTermSet.add(t);
          bySampleKey.set(sampleKey, { cell, terms });
        }
      }
      return { ok: true, bySampleKey, globalTerms: Array.from(globalTermSet) };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logWarn(`[review] faithfulness_item_meta SP query failed (${detail}); failing closed`);
      if (isTableNotFoundError(err)) {
        return {
          ok: false,
          reason: 'not_found',
          message: 'Review item-metadata table is not initialized in this workspace.',
        };
      }
      return {
        ok: false,
        reason: 'unavailable',
        message: detail || 'Failed to read review item metadata.',
      };
    }
  }

  async loadQueueSnapshot(queue: string): Promise<ReviewStoreReadResult<ReviewQueueSnapshot>> {
    try {
      const { viewerAnsweredBy, isReviewer } = await this.resolveReviewerIdentity();
      if (!viewerAnsweredBy || !isReviewer) {
        return this.notReviewerResult();
      }

      const reviewSql = `
SELECT
  dataset_record_id,
  inputs,
  expectations,
  last_updated_by,
  CAST(last_update_time AS STRING) AS last_update_time
FROM ${this.reviewTable}
ORDER BY last_update_time DESC
LIMIT 500`.trim();

      const answersSql = `
SELECT
  answer_id,
  sample_key,
  queue,
  sitting_id,
  event_kind,
  level,
  reasons_json,
  note,
  seconds_on_item,
  skip_reason,
  second_review_status,
  answered_by,
  CAST(answered_at AS STRING) AS answered_at
FROM ${this.answersTable}
WHERE queue = :queue
ORDER BY answered_at ASC, answer_id ASC`.trim();

      const [reviewRows, answerRows] = await Promise.all([this.runSql(reviewSql), this.runSql(answersSql, { queue })]);

      const eventsBySample = new Map<string, StoredReviewAnswerEvent[]>();
      const weekStartMs = currentUtcWeekStartMs(this.now());

      for (const row of answerRows) {
        const ev = parseAnswerRow(row);
        if (!ev) continue;
        const list = eventsBySample.get(ev.sampleKey) ?? [];
        list.push(ev);
        eventsBySample.set(ev.sampleKey, list);
      }

      const parsedRows: Array<{
        sampleKey: string;
        repo: string;
        rawInstruction: string;
        rawDiff: string;
        changedFilesHint: Array<{ status?: string; path?: string }>;
        queuedAt: string;
        questionPrompt: string | null;
        suiteLabel: string | null;
        allEvents: StoredReviewAnswerEvent[];
      }> = [];
      let suiteLabel: string | null = null;
      let questionPrompt: string | null = null;
      const seenSampleKeys = new Set<string>();

      for (const row of reviewRows) {
        const recordId = (row[0] ?? '').trim();
        const inputs = safeJsonParse(row[1]);
        if (!inputs) continue;

        const recordQueue =
          typeof inputs.queue === 'string' && inputs.queue.trim() ? inputs.queue.trim() : DEFAULT_REVIEW_QUEUE;
        if (recordQueue !== queue) continue;

        const sampleKey = (typeof inputs.sample_key === 'string' && inputs.sample_key.trim()) || recordId;
        if (!sampleKey || seenSampleKeys.has(sampleKey)) continue;
        seenSampleKeys.add(sampleKey);

        const rawInstruction =
          typeof inputs.instruction === 'string'
            ? inputs.instruction
            : typeof inputs.request === 'string'
              ? inputs.request
              : '';
        const rawDiff = typeof inputs.diff === 'string' ? inputs.diff : '';
        const changedFilesHint = Array.isArray(inputs.changed_files)
          ? (inputs.changed_files as Array<{ status?: string; path?: string }>)
          : [];
        const repo = typeof inputs.repo === 'string' && inputs.repo.trim() ? inputs.repo.trim() : 'workspace';
        const queuedAt =
          (typeof inputs.queued_at === 'string' && inputs.queued_at.trim()) ||
          (row[4] ?? '').trim() ||
          new Date(this.now()).toISOString();

        if (!suiteLabel && typeof inputs.suite_label === 'string' && inputs.suite_label.trim()) {
          suiteLabel = inputs.suite_label.trim();
        }
        if (!questionPrompt && typeof inputs.question_prompt === 'string' && inputs.question_prompt.trim()) {
          questionPrompt = inputs.question_prompt.trim();
        }

        const legacyEvents = parseLegacyExpectationEvents(
          sampleKey,
          queue,
          row[2] ?? null,
          row[3] ?? null,
          row[4] ?? null
        );
        const answerEvents = eventsBySample.get(sampleKey) ?? [];
        const allEvents = [...legacyEvents, ...answerEvents];
        eventsBySample.set(sampleKey, allEvents);

        parsedRows.push({
          sampleKey,
          repo,
          rawInstruction,
          rawDiff,
          changedFilesHint,
          queuedAt,
          questionPrompt: typeof inputs.question_prompt === 'string' ? inputs.question_prompt : null,
          suiteLabel: typeof inputs.suite_label === 'string' ? inputs.suite_label : null,
          allEvents,
        });
      }

      // S3: count distinct items, never raw append-only events, for week.done and measuredSecondsHistory.
      const { weeklyDone, measuredSecondsHistory } = summarizeDistinctItemMetrics(eventsBySample, weekStartMs);

      const items: InternalReviewItem[] = parsedRows.map((r) => ({
        itemId: r.sampleKey,
        queue,
        repo: r.repo,
        request: r.rawInstruction,
        files: parseUnifiedDiffToFiles(r.rawDiff, r.changedFilesHint),
        queuedAt: r.queuedAt,
        scrubTerms: [],
        questionPrompt: r.questionPrompt,
        suiteLabel: r.suiteLabel,
        events: r.allEvents,
      }));

      const openCount = items.filter((item) => !reduceItemHumanState(item.events).closed).length;

      return {
        ok: true,
        data: {
          queue,
          suiteLabel,
          questionId: DEFAULT_QUESTION_ID,
          questionPrompt,
          adminContact: this.adminContact,
          weeklyDone,
          weeklyTarget: DEFAULT_WEEKLY_TARGET,
          needsMoreAnswers: openCount,
          nextSampleNote: 'The next sample arrives after the next measurement.',
          measuredSecondsHistory,
          viewerAnsweredBy,
          isReviewer: true,
          unassignedPending: 0,
          items,
          scrubTerms: [],
        },
      };
    } catch (err) {
      if (classifyDatabricksError(err) === 'permission_denied') {
        return this.notReviewerResult();
      }
      if (isTableNotFoundError(err)) {
        return { ok: false, reason: 'unavailable', message: 'Review tables are not initialized in this workspace.' };
      }
      return {
        ok: false,
        reason: 'unavailable',
        message: err instanceof Error ? err.message : 'Failed to query review tables.',
      };
    }
  }

  async saveAnswer(input: ReviewAnswerWriteInput): Promise<ReviewStoreSaveAnswerResult> {
    try {
      const { viewerAnsweredBy, isReviewer } = await this.resolveReviewerIdentity();
      if (!viewerAnsweredBy || !isReviewer) {
        return this.notReviewerResult();
      }

      const [legacy, existingAnswers] = await Promise.all([
        this.loadLegacyEventsForSample(input.itemId, input.queue),
        this.loadAnswerEventsForSample(input.itemId),
      ]);
      if (!legacy.exists) {
        return { ok: false, reason: 'not_found' };
      }

      const combinedEvents = [...legacy.events, ...existingAnswers];
      const ruleCheck = evaluateAnswerWriteRules(combinedEvents, viewerAnsweredBy, input.sittingId, input.value);
      if (!ruleCheck.ok) {
        return { ok: false, reason: 'already_answered' };
      }

      const answerId = `ans_${this.uuid()}`;
      const reasonsJson = input.reasons.length > 0 ? JSON.stringify(input.reasons) : '';
      const noteValue = input.note ?? '';

      // Parameterized append-only OBO INSERT matching `eval_results.tf` (13 columns).
      // `answered_by` and `answered_at` are ALWAYS computed in SQL, never bound from client input.
      const insertSql = `
INSERT INTO ${this.answersTable} (
  answer_id,
  sample_key,
  queue,
  sitting_id,
  event_kind,
  level,
  reasons_json,
  note,
  seconds_on_item,
  skip_reason,
  second_review_status,
  answered_by,
  answered_at
) VALUES (
  :answer_id,
  :sample_key,
  :queue,
  :sitting_id,
  'answer',
  :level,
  NULLIF(:reasons_json, ''),
  NULLIF(:note, ''),
  CAST(:seconds_on_item AS BIGINT),
  NULL,
  :second_review_status,
  concat('human:', current_user()),
  current_timestamp()
)`.trim();

      await this.runSql(insertSql, {
        answer_id: answerId,
        sample_key: input.itemId,
        queue: input.queue,
        sitting_id: input.sittingId,
        level: input.value,
        reasons_json: reasonsJson,
        note: noteValue,
        seconds_on_item: String(Math.max(0, Math.trunc(input.secondsOnItem))),
        second_review_status: ruleCheck.nextSecondReviewStatus,
      });

      return { ok: true, secondReviewStatus: ruleCheck.nextSecondReviewStatus };
    } catch (err) {
      if (classifyDatabricksError(err) === 'permission_denied') {
        return this.notReviewerResult();
      }
      return {
        ok: false,
        reason: 'unavailable',
        message: err instanceof Error ? err.message : 'Failed to save review answer.',
      };
    }
  }

  async saveSkip(input: ReviewSkipWriteInput): Promise<ReviewStoreSaveSkipResult> {
    try {
      const { viewerAnsweredBy, isReviewer } = await this.resolveReviewerIdentity();
      if (!viewerAnsweredBy || !isReviewer) {
        return this.notReviewerResult();
      }

      const legacy = await this.loadLegacyEventsForSample(input.itemId, input.queue);
      if (!legacy.exists) {
        return { ok: false, reason: 'not_found' };
      }

      const answerId = `skip_${this.uuid()}`;
      const insertSql = `
INSERT INTO ${this.answersTable} (
  answer_id,
  sample_key,
  queue,
  sitting_id,
  event_kind,
  level,
  reasons_json,
  note,
  seconds_on_item,
  skip_reason,
  second_review_status,
  answered_by,
  answered_at
) VALUES (
  :answer_id,
  :sample_key,
  :queue,
  :sitting_id,
  'skip',
  NULL,
  NULL,
  NULL,
  NULL,
  :skip_reason,
  NULL,
  concat('human:', current_user()),
  current_timestamp()
)`.trim();

      await this.runSql(insertSql, {
        answer_id: answerId,
        sample_key: input.itemId,
        queue: input.queue,
        sitting_id: input.sittingId,
        skip_reason: input.reason,
      });

      return { ok: true };
    } catch (err) {
      if (classifyDatabricksError(err) === 'permission_denied') {
        return this.notReviewerResult();
      }
      return {
        ok: false,
        reason: 'unavailable',
        message: err instanceof Error ? err.message : 'Failed to record skip.',
      };
    }
  }
}
