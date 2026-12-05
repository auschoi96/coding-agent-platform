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
  type InternalReviewItem,
  type LegacyOrCurrentAnswerValue,
  type ReviewAnswerWriteInput,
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
export const HARBOR_TRIALS_TABLE = 'cap_evals.harbor_trials';

export type ReviewSqlRunner = (statement: string, params?: Record<string, string>) => Promise<(string | null)[][]>;

export interface OboSqlReviewStoreConfig {
  catalog: string;
  warehouse: string;
  adminContact?: string;
  apiCall?: ApiCall;
  /** Optional SQL runner override for unit / contract tests (defaults to OBO `runSqlStatement`). */
  runSql?: ReviewSqlRunner;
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
  return /TABLE_OR_VIEW_NOT_FOUND|RESOURCE_DOES_NOT_EXIST|cannot be found|does not exist/i.test(msg);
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
  lastUpdatedTime: string | null
): StoredReviewAnswerEvent[] {
  const exp = safeJsonParse(expectationsJson);
  if (!exp) return [];
  const rawVerdict = exp.faithfulness_verdict;
  if (rawVerdict === undefined || rawVerdict === null) return [];

  let level: LegacyOrCurrentAnswerValue | null = null;
  let answeredBy = lastUpdatedBy ? normalizeHumanIdentity(lastUpdatedBy) : '';
  let answeredAt = lastUpdatedTime ?? '';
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

function computeCellFromTrial(arm: string, reward: number | null): ReviewSamplingCell | undefined {
  if (reward === null) return undefined;
  const passed = reward >= 1;
  const lowerArm = arm.trim().toLowerCase();
  const isCurrent = lowerArm === 'current' || lowerArm === 'baseline' || lowerArm === 'control';
  if (isCurrent) return passed ? 'curr_pass' : 'curr_fail';
  return passed ? 'cand_pass' : 'cand_fail';
}

export class OboSqlReviewStore implements ReviewStore {
  readonly kind = 'obo_sql' as const;
  private readonly catalog: string;
  private readonly warehouse: string;
  private readonly adminContact: string;
  private readonly runSql: ReviewSqlRunner;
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
    this.adminContact = config.adminContact?.trim() || 'your Command Center admin';
    const apiCall = config.apiCall ?? databricksRequest;
    this.runSql =
      config.runSql ?? ((statement, params = {}) => runSqlStatement(this.warehouse, statement, params, apiCall));
    this.now = config.now ?? (() => Date.now());
    this.uuid = config.uuid ?? (() => crypto.randomUUID());
  }

  private get reviewTable(): string {
    return `${this.catalog}.${FAITHFULNESS_REVIEW_TABLE}`;
  }

  private get answersTable(): string {
    return `${this.catalog}.${FAITHFULNESS_ANSWERS_TABLE}`;
  }

  private get trialsTable(): string {
    return `${this.catalog}.${HARBOR_TRIALS_TABLE}`;
  }

  private async resolveCurrentUser(): Promise<string> {
    const rows = await this.runSql('SELECT current_user()');
    const raw = (rows[0]?.[0] ?? '').trim();
    return normalizeHumanIdentity(raw);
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
  CAST(last_updated_time AS STRING) AS last_updated_time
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
   * Server-side-only enrichment from `cap_evals.harbor_trials` to obtain WP2.1 cell metadata
   * (`setup x grader`) and the measurement's own distinguishing scrub terms (harness, model,
   * variant, run_id, trial_id, comparison). Fails open to empty map if the reviewer doesn't hold
   * `SELECT` on `harbor_trials` (non-admin reviewers only need `faithfulness_review` + `faithfulness_answers`).
   */
  private async loadServerOnlyTrialMetadata(): Promise<{
    bySampleKey: Map<string, { cell?: ReviewSamplingCell; graderPassed?: boolean; terms: string[] }>;
    globalTerms: string[];
  }> {
    const bySampleKey = new Map<string, { cell?: ReviewSamplingCell; graderPassed?: boolean; terms: string[] }>();
    const globalTermSet = new Set<string>();
    try {
      const sql = `
SELECT
  substring(sha2(concat('faithfulness:', trial_id), 256), 1, 32) AS sample_key,
  run_id,
  trial_id,
  harness,
  model,
  variant,
  reward,
  try_element_at(labels, 'comparison') AS comparison_id,
  try_element_at(labels, 'arm') AS arm_label
FROM ${this.trialsTable}
ORDER BY started_at DESC
LIMIT 2000`.trim();
      const rows = await this.runSql(sql);
      for (const r of rows) {
        const sampleKey = (r[0] ?? '').trim();
        const runId = (r[1] ?? '').trim();
        const trialId = (r[2] ?? '').trim();
        const harness = (r[3] ?? '').trim();
        const model = (r[4] ?? '').trim();
        const variant = (r[5] ?? '').trim();
        const reward = r[6] !== null && r[6] !== undefined && r[6] !== '' ? Number(r[6]) : null;
        const comparisonId = (r[7] ?? '').trim();
        const armLabel = (r[8] ?? '').trim();

        const terms = [runId, trialId, harness, model, variant, comparisonId, armLabel].filter((t) => t.length >= 4);
        for (const t of terms) globalTermSet.add(t);
        if (sampleKey) {
          bySampleKey.set(sampleKey, {
            cell: computeCellFromTrial(armLabel || variant, Number.isFinite(reward) ? reward : null),
            graderPassed: Number.isFinite(reward) ? (reward as number) >= 1 : undefined,
            terms,
          });
        }
      }
    } catch {
      // Non-admin reviewers may not hold SELECT on harbor_trials; scrubbers still apply generic + record terms.
    }
    return { bySampleKey, globalTerms: Array.from(globalTermSet) };
  }

  async loadQueueSnapshot(queue: string): Promise<ReviewStoreReadResult<ReviewQueueSnapshot>> {
    try {
      const viewerAnsweredBy = await this.resolveCurrentUser();
      if (!viewerAnsweredBy) {
        return { ok: false, reason: 'not_reviewer', ask: this.adminContact };
      }

      const reviewSql = `
SELECT
  dataset_record_id,
  inputs,
  expectations,
  last_updated_by,
  CAST(last_updated_time AS STRING) AS last_updated_time
FROM ${this.reviewTable}
ORDER BY last_updated_time DESC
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

      const { bySampleKey: trialMeta, globalTerms } = await this.loadServerOnlyTrialMetadata();

      const eventsBySample = new Map<string, StoredReviewAnswerEvent[]>();
      const measuredSecondsHistory: number[] = [];
      const weekStartMs = currentUtcWeekStartMs(this.now());
      let weeklyDone = 0;

      for (const row of answerRows) {
        const ev = parseAnswerRow(row);
        if (!ev) continue;
        const list = eventsBySample.get(ev.sampleKey) ?? [];
        list.push(ev);
        eventsBySample.set(ev.sampleKey, list);

        if (ev.eventKind === 'answer' && isHumanAnsweredBy(ev.answeredBy)) {
          if (ev.secondsOnItem !== null && ev.secondsOnItem > 0) {
            measuredSecondsHistory.push(ev.secondsOnItem);
          }
          const ts = Date.parse(ev.answeredAt);
          if (Number.isFinite(ts) && ts >= weekStartMs) {
            weeklyDone += 1;
          }
        }
      }

      const items: InternalReviewItem[] = [];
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

        const meta = trialMeta.get(sampleKey);
        items.push({
          itemId: sampleKey,
          queue,
          repo,
          request: rawInstruction,
          files: parseUnifiedDiffToFiles(rawDiff, changedFilesHint),
          queuedAt,
          cell: meta?.cell,
          graderPassed: meta?.graderPassed,
          scrubTerms: meta?.terms ?? [],
          questionPrompt: typeof inputs.question_prompt === 'string' ? inputs.question_prompt : null,
          suiteLabel: typeof inputs.suite_label === 'string' ? inputs.suite_label : null,
          events: allEvents,
        });
      }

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
          scrubTerms: globalTerms,
        },
      };
    } catch (err) {
      if (classifyDatabricksError(err) === 'permission_denied') {
        return { ok: false, reason: 'not_reviewer', ask: this.adminContact };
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
      const viewerAnsweredBy = await this.resolveCurrentUser();
      if (!viewerAnsweredBy) {
        return { ok: false, reason: 'not_reviewer', ask: this.adminContact };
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
        return { ok: false, reason: 'not_reviewer', ask: this.adminContact };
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
      const viewerAnsweredBy = await this.resolveCurrentUser();
      if (!viewerAnsweredBy) {
        return { ok: false, reason: 'not_reviewer', ask: this.adminContact };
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
        return { ok: false, reason: 'not_reviewer', ask: this.adminContact };
      }
      return {
        ok: false,
        reason: 'unavailable',
        message: err instanceof Error ? err.message : 'Failed to record skip.',
      };
    }
  }
}
