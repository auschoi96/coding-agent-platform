// Single source of truth for E6/E8 Spec §4 & E1.7/F4.3 pre-registered claim eligibility, shared by
// client (`e6-banner.ts`, `MeasureCandidateModal.tsx`, `value-statement.ts`) and server (`actions/broker.ts`).
//
// Rules:
// - Missing or invalid `margin` (not finite or outside `(0, 1)`) disables BOTH `better` and `safe`.
// - Missing, blank, or whitespace-only `margin_rationale` disables `safe` (while `better` stays allowed).
// - E1.7 / F4.3: a `Safe` verdict with fewer than 5 informative tasks (or without a valid recorded
//   `card.informative_tasks` count) never supports a value claim / Value Statement.
// - E1.7 (T3): the printed 95% interval applies to the sampled tasks in the suite, not all unsampled work.

import type { EvalPreRegisteredClaim } from './action-types';
import type { BenchmarkSuiteProfileSummary } from './benchmark-types';

export type ClaimRefusalReason = 'missing_margin' | 'missing_margin_rationale';

/** F4.3 hard gate: minimum informative tasks required for a `Safe` verdict to support a value claim. */
export const MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM = 5;

/** E1.7 (T3): explicit scope of the printed task-clustered 95% interval. */
export const SAMPLED_TASKS_INTERVAL_SCOPE_NOTE =
  'The printed 95% interval estimates the pass-rate difference on the sampled tasks in this suite, not all unsampled work.';

export interface ParsedInformativeTasks {
  informative: number;
  total: number;
}

export interface SafeValueClaimCheck {
  allowed: boolean;
  informativeTasks: number | null;
  totalTasks: number | null;
  reason: string | null;
}

export interface SuiteClaimEligibility {
  hasValidMargin: boolean;
  marginRationale: string | null;
  disableClaim: boolean;
  disableSafeClaim: boolean;
}

export function hasValidSuiteMargin(margin: number | null | undefined): boolean {
  return margin !== null && margin !== undefined && Number.isFinite(margin) && margin > 0 && margin < 1;
}

/**
 * Parses `gate.py`'s `card.informative_tasks` label (`"<m> of <n>"`).
 * Fails closed (`null`) on missing, non-integer, negative, or `m > n` values.
 */
export function parseInformativeTasksLabel(raw: string | null | undefined): ParsedInformativeTasks | null {
  if (typeof raw !== 'string') return null;
  const match = /^\s*(\d+)\s+of\s+(\d+)\s*$/i.exec(raw);
  if (!match) return null;
  const informative = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(informative) ||
    !Number.isSafeInteger(total) ||
    informative < 0 ||
    total <= 0 ||
    informative > total
  ) {
    return null;
  }
  return { informative, total };
}

/**
 * Hard gate for F4.3 / E1.7:
 * A `Safe` verdict (rung `'safe'`, as opposed to `'better'`) supports a pre-registered `safe` value claim
 * ONLY when `card.informative_tasks` records at least `MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM` (5)
 * informative tasks. Fails closed when the count is missing, malformed, or below 5.
 * A `Better` verdict is unaffected by this Safe-only rule.
 */
export function evaluateSafeValueClaimEligibility(opts: {
  rung: string;
  claim: EvalPreRegisteredClaim;
  cardInformativeTasks?: string | null;
}): SafeValueClaimCheck {
  const parsed = parseInformativeTasksLabel(opts.cardInformativeTasks);
  const informativeTasks = parsed?.informative ?? null;
  const totalTasks = parsed?.total ?? null;

  if (opts.rung === 'better') {
    return { allowed: true, informativeTasks, totalTasks, reason: null };
  }
  if (opts.rung !== 'safe' || opts.claim !== 'safe') {
    return { allowed: false, informativeTasks, totalTasks, reason: null };
  }
  if (parsed === null) {
    return {
      allowed: false,
      informativeTasks: null,
      totalTasks: null,
      reason: `Safe verdict has no informative-task count recorded (at least ${MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM} informative tasks are required for a Safe value claim).`,
    };
  }
  if (parsed.informative < MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM) {
    const taskWord = parsed.informative === 1 ? 'task' : 'tasks';
    return {
      allowed: false,
      informativeTasks: parsed.informative,
      totalTasks: parsed.total,
      reason: `Safe verdict has only ${parsed.informative} of ${parsed.total} informative ${taskWord} (a Safe with fewer than ${MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM} informative tasks never supports a value claim).`,
    };
  }
  return { allowed: true, informativeTasks: parsed.informative, totalTasks: parsed.total, reason: null };
}

export function evaluateSuiteClaimEligibility(
  profile: Pick<BenchmarkSuiteProfileSummary, 'margin' | 'margin_rationale'> | null | undefined
): SuiteClaimEligibility {
  const hasValidMargin = hasValidSuiteMargin(profile?.margin);
  const marginRationale = profile?.margin_rationale?.trim() ? profile.margin_rationale.trim() : null;
  if (!hasValidMargin) {
    return {
      hasValidMargin: false,
      marginRationale,
      disableClaim: true,
      disableSafeClaim: true,
    };
  }
  return {
    hasValidMargin: true,
    marginRationale,
    disableClaim: false,
    disableSafeClaim: !marginRationale,
  };
}

export function getClaimRefusalReason(
  profile: Pick<BenchmarkSuiteProfileSummary, 'margin' | 'margin_rationale'> | null | undefined,
  claim: EvalPreRegisteredClaim
): ClaimRefusalReason | null {
  const eligibility = evaluateSuiteClaimEligibility(profile);
  if (eligibility.disableClaim) return 'missing_margin';
  if (claim === 'safe' && eligibility.disableSafeClaim) return 'missing_margin_rationale';
  return null;
}
