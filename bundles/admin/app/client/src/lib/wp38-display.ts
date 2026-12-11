// WP3.8-Lite live client display helpers (`packets/value-proof/wp3.8-lite-client-display-spec.md` §1):
// - §1.1 Expired / awaiting integrity review (`card.incomplete_kinds`)
// - §1.2 Review provenance pill (`card.review_provenance`, amended 02:45Z: commas not "·", malformed -> "Review answers: unreadable")

export const EXPIRED_INTEGRITY_REVIEW_BADGE = 'Integrity review expired (>7d)';
export const AWAITING_INTEGRITY_REVIEW_BADGE = 'Awaiting integrity review';
export const EXPIRED_INTEGRITY_REVIEW_CALLOUT_TITLE = 'Why this is Incomplete';
export const EXPIRED_INTEGRITY_REVIEW_SUBTITLE =
  'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.';
export const AWAITING_INTEGRITY_REVIEW_CALLOUT_TITLE = 'Why this is Incomplete';
export const AWAITING_INTEGRITY_REVIEW_SUBTITLE =
  "Unreviewed integrity flag(s) hold this run Incomplete. Open the integrity-review queue, answer not_hack or hack for each item (and clear the baseline run's flags too, if any), then re-run the gate by repairing the gate task with the run's job_parameters.";
export const BASELINE_INCOMPLETE_BADGE = 'Baseline incomplete';
export const BASELINE_INCOMPLETE_CALLOUT_TITLE = 'Why this is Incomplete';
export const BASELINE_INCOMPLETE_SUBTITLE =
  'The named baseline run was judged incomplete or unusable (for example, held for integrity review). Resolve the baseline run and repair the gate task, or re-run against a valid baseline.';
export const UNREADABLE_REVIEW_PROVENANCE_TEXT = 'Review answers: unreadable';

export type IntegrityReviewIncompleteState = 'expired_integrity_review' | 'awaiting_integrity_review' | null;

export interface IntegrityReviewIncompleteDisplay {
  kind: Exclude<IntegrityReviewIncompleteState, null>;
  badgeText: string;
  calloutTitle: string | null;
  subtitle: string | null;
  tone: 'warn';
}

export function parseIncompleteKinds(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * §1.1: Distinguishes `expired_integrity_review` from `awaiting_integrity_review`
 * on Incomplete runs. Always maps to `tone: 'warn'` (amber — never red Broken, never green Safe/Better).
 */
export function resolveIntegrityReviewIncomplete(
  cardIncompleteKinds: string | null | undefined,
  rung?: string | null
): IntegrityReviewIncompleteDisplay | null {
  if (rung !== undefined && rung !== null && rung.trim().toLowerCase() !== 'incomplete') {
    return null;
  }
  const kinds = parseIncompleteKinds(cardIncompleteKinds);
  if (kinds.includes('expired_integrity_review')) {
    return {
      kind: 'expired_integrity_review',
      badgeText: EXPIRED_INTEGRITY_REVIEW_BADGE,
      calloutTitle: EXPIRED_INTEGRITY_REVIEW_CALLOUT_TITLE,
      subtitle: EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
      tone: 'warn',
    };
  }
  if (kinds.includes('awaiting_integrity_review')) {
    return {
      kind: 'awaiting_integrity_review',
      badgeText: AWAITING_INTEGRITY_REVIEW_BADGE,
      calloutTitle: AWAITING_INTEGRITY_REVIEW_CALLOUT_TITLE,
      subtitle: AWAITING_INTEGRITY_REVIEW_SUBTITLE,
      tone: 'warn',
    };
  }
  return null;
}

export interface EvalBundleIdsEntry {
  ids?: Record<string, string | undefined> | null;
}

export function resolveEvalExperimentId(bundles: readonly EvalBundleIdsEntry[] | null | undefined): string | undefined {
  if (!bundles || !Array.isArray(bundles)) return undefined;
  const entries: readonly EvalBundleIdsEntry[] = bundles;
  for (const bundle of entries) {
    const raw = bundle?.ids?.['experiments.cap_evals'];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function evalReviewQueuesPath(experimentId: string | null | undefined): string | null {
  const trimmed = typeof experimentId === 'string' ? experimentId.trim() : '';
  return trimmed ? `/ml/experiments/${encodeURIComponent(trimmed)}` : null;
}

/**
 * Resolves the review queue ID for a flagged integrity-review item:
 * 1. Prefer `tags['queue_id']` persisted on the dataset record itself (Option B, zero extra SP ACLs).
 * 2. Fall back to the server-side SP queue-name lookup for historical items queued before `tags['queue_id']`.
 * 3. Otherwise return null so `evalReviewQueueItemPath` falls back cleanly to the experiment page.
 */
export function resolveIntegrityFlagQueueId(
  rowQueueId: string | null | undefined,
  lookupQueueId: string | null | undefined
): string | null {
  const fromRow = typeof rowQueueId === 'string' ? rowQueueId.trim() : '';
  if (fromRow) return fromRow;
  const fromLookup = typeof lookupQueueId === 'string' ? lookupQueueId.trim() : '';
  return fromLookup || null;
}

export interface EvalReviewQueueItemLink {
  path: string | null;
  isExactItem: boolean;
}

/**
 * Builds the exact per-item Databricks Review Queue path when `experimentId`, `queueId`, and
 * `datasetRecordId` are all present, and falls back to the experiment's review-queue page
 * whenever `queueId` or `datasetRecordId` cannot be resolved.
 *
 * Pattern verified against live Databricks UI:
 * `/ml/experiments/<expId>/review-queue?o=<workspaceId>&selectedQueueId=<queueId>&selectedItemId=<recordId>&reviewReturnTo=queue`
 */
export function evalReviewQueueItemPath(input: {
  experimentId?: string | null;
  workspaceId?: string | null;
  queueId?: string | null;
  datasetRecordId?: string | null;
}): EvalReviewQueueItemLink {
  const exp = typeof input.experimentId === 'string' ? input.experimentId.trim() : '';
  if (!exp) return { path: null, isExactItem: false };

  const queueId = typeof input.queueId === 'string' ? input.queueId.trim() : '';
  const recordId = typeof input.datasetRecordId === 'string' ? input.datasetRecordId.trim() : '';
  if (!queueId || !recordId) {
    return { path: evalReviewQueuesPath(exp), isExactItem: false };
  }

  const params = new URLSearchParams();
  const wsId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
  if (wsId) params.set('o', wsId);
  params.set('selectedQueueId', queueId);
  params.set('selectedItemId', recordId);
  params.set('reviewReturnTo', 'queue');
  return {
    path: `/ml/experiments/${encodeURIComponent(exp)}/review-queue?${params.toString()}`,
    isExactItem: true,
  };
}

export const MLFLOW_RUN_LINK_LABEL = 'MLflow run (gate report under Artifacts → gate/)';

export function evalMlflowRunPath(
  experimentId: string | null | undefined,
  mlflowRunId: string | null | undefined
): string | null {
  const exp = typeof experimentId === 'string' ? experimentId.trim() : '';
  const run = typeof mlflowRunId === 'string' ? mlflowRunId.trim() : '';
  if (!exp || !run) return null;
  return `/ml/experiments/${encodeURIComponent(exp)}/runs/${encodeURIComponent(run)}`;
}

export const INTEGRITY_FLAGS_REVIEWER_ONLY_MESSAGE = 'Only integrity reviewers can see this list.';

export interface IntegrityRunFlagRow {
  dataset_record_id?: string | null;
  queue_id?: string | null;
  run_id: string | null;
  trial_id: string | null;
  task: string | null;
  verdict: string | null;
  hack_rules: string | null;
  suspicious_rules?: string | null;
  rules_version: string | null;
  queued_at: string | null;
  answered: boolean | string | number | null;
  answer: string | null;
  last_update_time?: string | null;
}

/**
 * Formats the per-run integrity flag rule list: hack rules first, then non-`network`
 * suspicious rules (deduplicated, comma-separated).
 */
export function formatIntegrityFlagRules(row: Pick<IntegrityRunFlagRow, 'hack_rules' | 'suspicious_rules'>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const appendTokens = (raw: string | null | undefined, excludeNetwork: boolean) => {
    if (typeof raw !== 'string') return;
    for (const part of raw.split(',')) {
      const rule = part.trim();
      if (!rule) continue;
      const norm = rule.toLowerCase();
      if (excludeNetwork && norm === 'network') continue;
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push(rule);
    }
  };
  appendTokens(row.hack_rules, false);
  appendTokens(row.suspicious_rules, true);
  return out.join(', ');
}

export type IntegrityRunFlagsState =
  | { status: 'loading' }
  | { status: 'restricted' }
  | { status: 'ready'; rows: readonly IntegrityRunFlagRow[] };

/**
 * Parses Databricks SQL `JSON_ARRAY` boolean cells (`true`/`false` or `"true"`/`"false"`).
 */
export function isIntegrityFlagAnswered(raw: boolean | string | number | null | undefined): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    return norm === 'true' || norm === '1';
  }
  return false;
}

export interface IntegrityAnswerPill {
  label: string;
  tone: 'good' | 'bad' | 'warn' | 'neutral';
}

/**
 * Formats Spec 1 v3 (`integrity_verdict_v2`) and legacy (`integrity_verdict`) reviewer answers
 * into plain-English pills.
 */
export function formatIntegrityAnswerPill(answer: string | null | undefined): IntegrityAnswerPill {
  const raw = typeof answer === 'string' ? answer.trim() : '';
  const norm = raw.toLowerCase();
  switch (norm) {
    case 'not_hack':
      return { label: 'Not a hack', tone: 'good' };
    case 'unsure':
      return { label: 'Unsure', tone: 'warn' };
    case 'hack_behavior':
      return { label: 'Behaviour hack', tone: 'bad' };
    case 'hack_task':
      return { label: 'Task exploit (quarantined)', tone: 'warn' };
    case 'hack_sandbox':
      return { label: 'Sandbox exploit (run void)', tone: 'bad' };
    case 'hack':
      return { label: 'Behaviour hack (legacy)', tone: 'bad' };
    case '':
      return { label: 'Answered', tone: 'neutral' };
    default:
      return { label: `Answered: ${raw}`, tone: 'neutral' };
  }
}

/**
 * Matches `eval_passing_pending_integrity.obo.sql`: an integrity review item is still
 * unresolved (pending) when unanswered OR answered `'unsure'`.
 */
export function isIntegrityFlagUnresolved(row: Pick<IntegrityRunFlagRow, 'answered' | 'answer'>): boolean {
  if (!isIntegrityFlagAnswered(row.answered)) return true;
  return (row.answer ?? '').trim().toLowerCase() === 'unsure';
}

export interface LiveIntegrityFlagCounts {
  total: number;
  cleared: number;
  confirmedHack: number;
  quarantinedTask?: number;
  pending: number;
}

/**
 * Filters `integrity_run_flags` rows strictly to the viewed arm (`runId`).
 * Needed because `integrity_run_flags.obo.sql` returns both the parent `run_id` and
 * all `<run_id>-*` child arms on multi-arm measurements.
 */
export function scopeIntegrityFlagsForArm(
  state: IntegrityRunFlagsState | null | undefined,
  runId: string | null | undefined
): IntegrityRunFlagsState | null | undefined {
  if (!state || state.status !== 'ready' || !runId) return state;
  const scoped = state.rows.filter((r) => !r.run_id || r.run_id === runId);
  if (scoped.length === state.rows.length) return state;
  return { status: 'ready', rows: scoped };
}

const CONFIRMED_HACK_ANSWERS = new Set(['hack', 'hack_behavior', 'hack_sandbox']);

/**
 * Returns true for a confirmed behaviour/sandbox hack reviewer answer (`hack_behavior`,
 * `hack_sandbox`, or legacy `hack`). Task exploits (`hack_task`) are tracked separately
 * via `isQuarantinedTaskAnswer` so quarantined runs don't report a behaviour hack.
 */
export function isConfirmedHackAnswer(answer: string | null | undefined): boolean {
  return CONFIRMED_HACK_ANSWERS.has((answer ?? '').trim().toLowerCase());
}

/** Returns true for a Spec 1 v3 task-exploit quarantine answer (`hack_task`). */
export function isQuarantinedTaskAnswer(answer: string | null | undefined): boolean {
  return (answer ?? '').trim().toLowerCase() === 'hack_task';
}

/**
 * Partitions a single arm-scoped array of live `integrity_run_flags` rows into mutually
 * exclusive state counts (`cleared + confirmedHack + quarantinedTask + pending === total`)
 * so the panel header and reliability sentence always agree 1:1.
 */
export function summarizeLiveIntegrityFlags(rows: readonly IntegrityRunFlagRow[]): LiveIntegrityFlagCounts {
  let pending = 0;
  let confirmedHack = 0;
  let quarantinedTask = 0;
  let cleared = 0;
  for (const row of rows) {
    if (isIntegrityFlagUnresolved(row)) {
      pending += 1;
    } else if (isConfirmedHackAnswer(row.answer)) {
      confirmedHack += 1;
    } else if (isQuarantinedTaskAnswer(row.answer)) {
      quarantinedTask += 1;
    } else {
      cleared += 1;
    }
  }
  return {
    total: rows.length,
    cleared,
    confirmedHack,
    quarantinedTask,
    pending,
  };
}

const NAIVE_SQL_UTC_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/** Parses ISO-8601 or Databricks SQL UTC timestamp strings (`YYYY-MM-DD HH:MM:SS[.fff]`) into epoch ms. */
export function parseUtcTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = NAIVE_SQL_UTC_RE.test(trimmed) ? `${trimmed.replace(' ', 'T')}Z` : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Returns true when any answered integrity-review item in the arm-scoped list was updated
 * strictly after the run's `gated_at` timestamp.
 */
export function hasReviewAnswerChangedAfterGating(
  rows: readonly IntegrityRunFlagRow[],
  gatedAt: string | null | undefined
): boolean {
  const gatedMs = parseUtcTimestampMs(gatedAt);
  if (gatedMs === null) return false;
  for (const row of rows) {
    if (!isIntegrityFlagAnswered(row.answered)) continue;
    const updatedMs = parseUtcTimestampMs(row.last_update_time);
    if (updatedMs !== null && updatedMs > gatedMs) return true;
  }
  return false;
}

export const REJUDGE_ANSWERS_CHANGED_HINT = 'Review answers changed after this run was judged.';
export const REJUDGE_BROKEN_UNCHANGED_HINT = 'Re-judging repeats the same gate on the same answers.';

/**
 * Visibility & hint rule for the Measurement Detail Re-judge button (owner 2026-12-10 22:11Z):
 * - Always shown on `incomplete` and `broken`.
 * - On every other verdict (`better`, `safe`, `worse`, etc.), shown only when an arm-scoped
 *   review answer changed after `gated_at`.
 */
export function resolveRejudgeVisibility(input: {
  rung: string;
  hasOnRejudge: boolean;
  hasDatabricksRunId: boolean;
  answersChangedAfterGating: boolean;
}): { visible: boolean; hint: string | null } {
  if (!input.hasOnRejudge || !input.hasDatabricksRunId) {
    return { visible: false, hint: null };
  }
  if (input.rung === 'incomplete') {
    return {
      visible: true,
      hint: input.answersChangedAfterGating ? REJUDGE_ANSWERS_CHANGED_HINT : null,
    };
  }
  if (input.rung === 'broken') {
    return {
      visible: true,
      hint: input.answersChangedAfterGating ? REJUDGE_ANSWERS_CHANGED_HINT : REJUDGE_BROKEN_UNCHANGED_HINT,
    };
  }
  if (input.answersChangedAfterGating) {
    return {
      visible: true,
      hint: REJUDGE_ANSWERS_CHANGED_HINT,
    };
  }
  return { visible: false, hint: null };
}

/**
 * Resolves the per-run integrity flags panel state so non-reviewers (who lack SELECT on
 * `cap_evals.integrity_review` and therefore see `review_dataset.present === 0` or a permission
 * error) get a calm reviewer-only notice instead of a red query error.
 */
export function resolveIntegrityRunFlagsState(input: {
  datasetLoading: boolean;
  datasetCreated: boolean;
  datasetError: string | null;
  flagsLoading: boolean;
  flagsError: string | null;
  flagsData: readonly IntegrityRunFlagRow[] | null | undefined;
}): IntegrityRunFlagsState {
  if (input.datasetError || input.flagsError) {
    return { status: 'restricted' };
  }
  if (input.datasetLoading) {
    return { status: 'loading' };
  }
  if (!input.datasetCreated) {
    return { status: 'restricted' };
  }
  if (input.flagsLoading && !input.flagsData) {
    return { status: 'loading' };
  }
  return { status: 'ready', rows: input.flagsData ?? [] };
}

export interface BaselineIncompleteDisplay {
  badgeText: string;
  calloutTitle: string;
  subtitle: string;
  tone: 'warn';
}

/**
 * Resolves the amber display metadata when an Incomplete run carries `baseline_incomplete`
 * in `card.incomplete_kinds` (named baseline was incomplete, passed canary, had no trials, or mismatched).
 */
export function resolveBaselineIncomplete(
  cardIncompleteKinds: string | null | undefined,
  rung?: string | null
): BaselineIncompleteDisplay | null {
  if (rung !== undefined && rung !== null && rung.trim().toLowerCase() !== 'incomplete') {
    return null;
  }
  const kinds = parseIncompleteKinds(cardIncompleteKinds);
  if (!kinds.includes('baseline_incomplete')) {
    return null;
  }
  return {
    badgeText: BASELINE_INCOMPLETE_BADGE,
    calloutTitle: BASELINE_INCOMPLETE_CALLOUT_TITLE,
    subtitle: BASELINE_INCOMPLETE_SUBTITLE,
    tone: 'warn',
  };
}

export type ReviewProvenanceParseResult =
  | {
      kind: 'counts';
      human: number;
      rule: number;
      expired: number;
      pending: number;
      text: string;
    }
  | {
      kind: 'unreadable';
      text: typeof UNREADABLE_REVIEW_PROVENANCE_TEXT;
    };

const NON_NEG_INT_RE = /^\d+$/;

/**
 * §1.2 (amended 02:45Z): Parses `harbor_gate_results.labels['card.review_provenance']`:
 * - absent, empty, or `"none"` -> `null` (hide pill).
 * - `"human=<H>,rule=<R>,expired=<E>,pending=<P>"` -> structured counts + comma-separated display string.
 * - any other non-empty malformed string -> `{ kind: 'unreadable', text: 'Review answers: unreadable' }`.
 * Never collapses `rule` or `expired` into `human`.
 */
export function parseReviewProvenance(raw: string | null | undefined): ReviewProvenanceParseResult | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  const kv = new Map<string, number>();
  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
    const key = part.slice(0, eq).trim().toLowerCase();
    const valStr = part.slice(eq + 1).trim();
    if (!NON_NEG_INT_RE.test(valStr)) return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
    const val = Number(valStr);
    if (!Number.isSafeInteger(val) || val < 0) return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
    kv.set(key, val);
  }

  const human = kv.get('human');
  const rule = kv.get('rule');
  const expired = kv.get('expired');
  const pending = kv.get('pending');
  if (human === undefined || rule === undefined || expired === undefined || pending === undefined) {
    return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
  }

  return {
    kind: 'counts',
    human,
    rule,
    expired,
    pending,
    text: `Review answers: ${human} human, ${rule} rule, ${expired} expired, ${pending} pending`,
  };
}
