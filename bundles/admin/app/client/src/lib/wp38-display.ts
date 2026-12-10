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
