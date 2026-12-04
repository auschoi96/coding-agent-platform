// Single source of truth for E6/E8 Spec §4 pre-registered claim eligibility, shared by
// client (`e6-banner.ts`, `MeasureCandidateModal.tsx`) and server (`actions/broker.ts`).
//
// Rules:
// - Missing or invalid `margin` (not finite or outside `(0, 1)`) disables BOTH `better` and `safe`.
// - Missing, blank, or whitespace-only `margin_rationale` disables `safe` (while `better` stays allowed).

import type { EvalPreRegisteredClaim } from './action-types';
import type { BenchmarkSuiteProfileSummary } from './benchmark-types';

export type ClaimRefusalReason = 'missing_margin' | 'missing_margin_rationale';

export interface SuiteClaimEligibility {
  hasValidMargin: boolean;
  marginRationale: string | null;
  disableClaim: boolean;
  disableSafeClaim: boolean;
}

export function hasValidSuiteMargin(margin: number | null | undefined): boolean {
  return margin !== null && margin !== undefined && Number.isFinite(margin) && margin > 0 && margin < 1;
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
