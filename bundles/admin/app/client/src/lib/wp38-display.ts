// WP3.8-Lite client display helpers (`packets/value-proof/wp3.8-lite-client-display-spec.md`).
// Pure parsers and exact-string formatters for:
// - §1.1 Expired / awaiting integrity review (`card.incomplete_kinds`)
// - §1.2 Review provenance pill (`card.review_provenance`)
// - §3.1 Value suite sample manifest provenance & rule breakdown (`sample_manifest`)
// - §3.2 Online review audit counts (`classify_session_review_answers`)
// - §4 Rollout comparison missingness & Manski bounds (`check_rollout_missingness`)

import { formatPointsValue } from '../../../shared/measurement-group';

export const EXPIRED_INTEGRITY_REVIEW_BADGE = 'Integrity review expired (>7d)';
export const AWAITING_INTEGRITY_REVIEW_BADGE = 'Awaiting integrity review';
export const EXPIRED_INTEGRITY_REVIEW_SUBTITLE =
  'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.';

export const DIAGNOSTIC_ONLY_EXPIRED_BADGE = 'Diagnostic only (>5% expired unreviewed)';
export const PROVISIONAL_RULE_TAG_CAVEAT = 'Provisional rule tag (unconfirmed by human)';
export const EXPIRED_SESSION_VALUE_LABEL = 'Unreviewed (expired >7d)';

export const ROLLOUT_PENDING_BADGE = 'Pending review';
export const ROLLOUT_PENDING_SUBTITLE = 'Wait for pending reviews before reading rollout verdict.';
export const ROLLOUT_INCONCLUSIVE_MISSINGNESS_BADGE = 'Inconclusive (missingness)';

export const RULE_NO_LABELS: Readonly<Record<string, string>> = {
  'rule:empty_prompt': 'Empty user prompt (excluded)',
  'rule:mcp_live_service': 'Live MCP service call (excluded)',
  'rule:touched_credentials': 'Touched credentials / sensitive path (excluded)',
  'rule:truncated_transcript': 'Truncated transcript (excluded)',
};

export type IntegrityReviewIncompleteState = 'expired_integrity_review' | 'awaiting_integrity_review' | null;

export interface IntegrityReviewIncompleteDisplay {
  kind: Exclude<IntegrityReviewIncompleteState, null>;
  badgeText: string;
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
      subtitle: EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
      tone: 'warn',
    };
  }
  if (kinds.includes('awaiting_integrity_review')) {
    return {
      kind: 'awaiting_integrity_review',
      badgeText: AWAITING_INTEGRITY_REVIEW_BADGE,
      subtitle: null,
      tone: 'warn',
    };
  }
  return null;
}

export interface ReviewProvenanceCounts {
  human: number;
  rule: number;
  expired: number;
  pending: number;
  text: string;
}

const NON_NEG_INT_RE = /^\d+$/;

/**
 * §1.2: Parses `harbor_gate_results.labels['card.review_provenance']`:
 * - `"none"` or absent -> `null` (hide pill).
 * - `"human=<H>,rule=<R>,expired=<E>,pending=<P>"` -> structured counts + exact display string.
 * Never collapses `rule` or `expired` into `human`.
 */
export function parseReviewProvenance(raw: string | null | undefined): ReviewProvenanceCounts | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  const kv = new Map<string, number>();
  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const key = part.slice(0, eq).trim().toLowerCase();
    const valStr = part.slice(eq + 1).trim();
    if (!NON_NEG_INT_RE.test(valStr)) return null;
    const val = Number(valStr);
    if (!Number.isSafeInteger(val) || val < 0) return null;
    kv.set(key, val);
  }

  const human = kv.get('human');
  const rule = kv.get('rule');
  const expired = kv.get('expired');
  const pending = kv.get('pending');
  if (human === undefined || rule === undefined || expired === undefined || pending === undefined) {
    return null;
  }

  return {
    human,
    rule,
    expired,
    pending,
    text: `Review answers: ${human} human · ${rule} rule · ${expired} expired · ${pending} pending`,
  };
}

export interface SampleManifestAuditInput {
  sampled: number;
  answered_by_counts: {
    human: number;
    rule: number;
    unreviewed_expired: number;
  };
  rule_no_breakdown?: Readonly<Record<string, number>> | null;
  expired_rate?: number | null;
  value_claim_warning?: string | null;
  diagnostic_only?: boolean | null;
}

export interface SampleManifestRuleRow {
  ruleId: string;
  label: string;
  count: number;
}

export interface SampleManifestAuditDisplay {
  summaryLine: string;
  expiredRatePct: string;
  expiredRate: number;
  ruleRows: SampleManifestRuleRow[];
  warningCallout: string | null;
  diagnosticOnly: boolean;
  diagnosticOnlyBadge: string | null;
  suppressValueClaim: boolean;
}

function formatOneDecimalPct(rate: number): string {
  const safe = Number.isFinite(rate) && rate >= 0 ? rate : 0;
  return (safe * 100).toFixed(1);
}

/**
 * §3.1: Formats Value suite sample manifest provenance and rule breakdown.
 * - `0 < expired_rate <= 0.05`: amber callout verbatim.
 * - `expired_rate > 0.05` or `diagnostic_only === true`: blocking badge `Diagnostic only (>5% expired unreviewed)` and suppress Value claim.
 */
export function formatSampleManifestAudit(input: SampleManifestAuditInput): SampleManifestAuditDisplay {
  const sampled = Math.max(0, Math.trunc(input.sampled));
  const human = Math.max(0, Math.trunc(input.answered_by_counts.human));
  const rule = Math.max(0, Math.trunc(input.answered_by_counts.rule));
  const expired = Math.max(0, Math.trunc(input.answered_by_counts.unreviewed_expired));
  const expiredRate =
    typeof input.expired_rate === 'number' && Number.isFinite(input.expired_rate) && input.expired_rate >= 0
      ? input.expired_rate
      : sampled > 0
        ? expired / sampled
        : 0;
  const expiredRatePct = formatOneDecimalPct(expiredRate);

  const summaryLine = `Sample labels: ${human} human · ${rule} objective rule (no) · ${expired} expired unreviewed (${expiredRatePct}%)`;

  const breakdown = input.rule_no_breakdown ?? {};
  const ruleRows: SampleManifestRuleRow[] = Object.keys(breakdown)
    .sort((a, b) => a.localeCompare(b))
    .map((ruleId) => ({
      ruleId,
      label: RULE_NO_LABELS[ruleId] ?? `${ruleId} (excluded)`,
      count: Math.max(0, Math.trunc(breakdown[ruleId] ?? 0)),
    }));

  const diagnosticOnly = Boolean(input.diagnostic_only) || expiredRate > 0.05 + 1e-12;
  const computedWarning =
    expired > 0 && sampled > 0
      ? `${expired} of ${sampled} sampled sessions (${expiredRatePct}%) expired unreviewed (excluded, never defaulted to no)`
      : null;
  const rawWarning =
    typeof input.value_claim_warning === 'string' && input.value_claim_warning.trim()
      ? input.value_claim_warning.trim()
      : null;
  const warningCallout = !diagnosticOnly && expiredRate > 0 ? (rawWarning ?? computedWarning) : null;

  return {
    summaryLine,
    expiredRatePct,
    expiredRate,
    ruleRows,
    warningCallout,
    diagnosticOnly,
    diagnosticOnlyBadge: diagnosticOnly ? DIAGNOSTIC_ONLY_EXPIRED_BADGE : null,
    suppressValueClaim: diagnosticOnly,
  };
}

export interface SessionReviewQuestionAudit {
  total: number;
  by_answered_by: {
    human: number;
    rule: number;
    expiry_default: number;
    pending: number;
    other?: number;
  };
  by_value?: Readonly<Record<string, number>>;
  by_rule?: Readonly<Record<string, number>>;
  rule_unconfirmed?: number;
}

export interface SessionReviewAuditInput {
  expiry_days?: number;
  totals_by_answered_by: {
    human: number;
    rule: number;
    expiry_default: number;
    pending: number;
    other?: number;
  };
  by_question: Readonly<Record<string, SessionReviewQuestionAudit>>;
}

export interface SessionReviewAuditRow {
  questionKey: string;
  questionLabel: string;
  human: number;
  objectiveRule: number;
  expiredUnreviewed: number;
  pending: number;
  provisionalRuleCaveat: string | null;
  expiredDisplayLabel: string | null;
}

const QUESTION_ORDER = ['session_outcome', 'session_issue', 'offline_testable'] as const;

/**
 * §3.2: Formats `classify_session_review_answers(...)` output into the 5-column audit table.
 * - Never displays rule-tagged `session_issue` counts as human-confirmed.
 * - Displays expired rows for `session_outcome` and `session_issue` as `Unreviewed (expired >7d)` (never `not_done` or `none`).
 */
export function formatSessionReviewAuditRows(input: SessionReviewAuditInput): SessionReviewAuditRow[] {
  const keys = [
    ...QUESTION_ORDER.filter((q) => q in input.by_question),
    ...Object.keys(input.by_question)
      .filter((q) => !(QUESTION_ORDER as readonly string[]).includes(q))
      .sort((a, b) => a.localeCompare(b)),
  ];

  return keys.map((questionKey) => {
    const slot = input.by_question[questionKey];
    const counts = slot.by_answered_by;
    const expiredUnreviewed = Math.max(0, Math.trunc(counts.expiry_default ?? 0));
    const ruleUnconfirmed = Math.max(0, Math.trunc(slot.rule_unconfirmed ?? 0));
    const isOutcomeOrIssue = questionKey === 'session_outcome' || questionKey === 'session_issue';
    return {
      questionKey,
      questionLabel: questionKey,
      human: Math.max(0, Math.trunc(counts.human ?? 0)),
      objectiveRule: Math.max(0, Math.trunc(counts.rule ?? 0)),
      expiredUnreviewed,
      pending: Math.max(0, Math.trunc(counts.pending ?? 0)),
      provisionalRuleCaveat: questionKey === 'session_issue' && ruleUnconfirmed > 0 ? PROVISIONAL_RULE_TAG_CAVEAT : null,
      expiredDisplayLabel: isOutcomeOrIssue && expiredUnreviewed > 0 ? EXPIRED_SESSION_VALUE_LABEL : null,
    };
  });
}

export interface RolloutArmMissingnessInput {
  sampled: number;
  reviewed: number;
  done: number;
  pending: number;
  unreviewed_expired: number;
  missing_rate: number;
  done_rate?: number | null;
  answered_by?: Readonly<Record<string, number>>;
}

export type RolloutMissingnessStatus = 'pending_review' | 'inconclusive_missingness' | 'eligible_for_confirmation';

export interface RolloutMissingnessInput {
  status: RolloutMissingnessStatus;
  can_confirm: boolean;
  reasons: readonly string[];
  max_arm_missing_rate: number;
  arm_missing_diff?: number;
  observed_delta: number | null;
  observed_ci?: readonly [number, number] | null;
  manski_bounds: readonly [number, number] | null;
  arms: {
    current: RolloutArmMissingnessInput;
    candidate: RolloutArmMissingnessInput;
  };
}

export interface RolloutMissingnessDisplay {
  status: RolloutMissingnessStatus;
  badgeText: string | null;
  badgeTone: 'neutral' | 'warn' | 'good';
  subtitle: string | null;
  currentArmLine: string;
  candidateArmLine: string;
  reasons: string[];
  manskiBoundsText: string | null;
  canConfirm: boolean;
}

function formatRolloutArmRow(label: 'Current arm' | 'Candidate arm', arm: RolloutArmMissingnessInput): string {
  const missingPct = formatOneDecimalPct(arm.missing_rate);
  return `${label}: ${arm.reviewed}/${arm.sampled} reviewed (${missingPct}% missing; ${arm.unreviewed_expired} expired)`;
}

/**
 * §4: Formats `check_rollout_missingness(...)` output for the Rollout comparison card.
 */
export function formatRolloutMissingness(input: RolloutMissingnessInput): RolloutMissingnessDisplay {
  const currentArmLine = formatRolloutArmRow('Current arm', input.arms.current);
  const candidateArmLine = formatRolloutArmRow('Candidate arm', input.arms.candidate);

  if (input.status === 'pending_review') {
    return {
      status: 'pending_review',
      badgeText: ROLLOUT_PENDING_BADGE,
      badgeTone: 'neutral',
      subtitle: ROLLOUT_PENDING_SUBTITLE,
      currentArmLine,
      candidateArmLine,
      reasons: [...input.reasons],
      manskiBoundsText: null,
      canConfirm: false,
    };
  }

  if (input.status === 'inconclusive_missingness') {
    return {
      status: 'inconclusive_missingness',
      badgeText: ROLLOUT_INCONCLUSIVE_MISSINGNESS_BADGE,
      badgeTone: 'warn',
      subtitle: null,
      currentArmLine,
      candidateArmLine,
      reasons: [...input.reasons],
      manskiBoundsText: null,
      canConfirm: false,
    };
  }

  let manskiBoundsText: string | null = null;
  if (
    input.manski_bounds !== null &&
    input.manski_bounds.length === 2 &&
    Number.isFinite(input.manski_bounds[0]) &&
    Number.isFinite(input.manski_bounds[1]) &&
    input.max_arm_missing_rate > 0
  ) {
    const loPts = formatPointsValue(input.manski_bounds[0]);
    const hiPts = formatPointsValue(input.manski_bounds[1]);
    manskiBoundsText = `Manski worst-case bounds: [${loPts}, ${hiPts}] points`;
  }

  return {
    status: 'eligible_for_confirmation',
    badgeText: null,
    badgeTone: 'good',
    subtitle: null,
    currentArmLine,
    candidateArmLine,
    reasons: [],
    manskiBoundsText,
    canConfirm: Boolean(input.can_confirm),
  };
}
