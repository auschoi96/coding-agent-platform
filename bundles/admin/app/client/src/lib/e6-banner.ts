// E6 Power & Pre-Registration Banner (20:28Z + cleanup-to-owner.md 20:21Z §2).
// Pure helper reading suite `.profile.yaml` metadata (already served by `/api/cc/benchmarks/suites`)
// to render pre-launch power, margin, pre-registration digest, and all five Spec §4 warnings.

import type { EvalPreRegisteredClaim } from '../../../shared/action-types';
import type { BenchmarkSuiteProfileSummary } from '../../../shared/benchmark-types';

export interface E6BannerWarning {
  id:
    | 'missing_margin'
    | 'missing_margin_rationale'
    | 'attempts_below_n_min'
    | 'under_powered'
    | 'value_preview_only'
    | 'redraw'
    | 'attempts_not_5';
  severity: 'error' | 'warn';
  message: string;
}

export interface E6BannerState {
  claimLabel: 'Better' | 'Safe';
  marginPoints: number | null;
  marginRationale: string | null;
  targetGainPoints: number | null;
  plannedPower: number | null;
  preRegistrationDigestPrefix: string | null;
  nMinForSafe: number | null;
  totalAttempts: number | null;
  disableClaim: boolean;
  disableSafeClaim: boolean;
  warnings: E6BannerWarning[];
}

/**
 * Exact minimum total attempts `N_min = ceil(ln(0.025) / ln(1 - margin))` required for an
 * all-pass / unchanged run to clear the Safe margin (36 at margin=0.10, 72 at margin=0.05).
 */
export function computeMinAttemptsForSafe(margin: number): number | null {
  if (!Number.isFinite(margin) || margin <= 0 || margin >= 1) return null;
  return Math.ceil(Math.log(0.025) / Math.log(1 - margin));
}

export function buildE6BannerState(opts: {
  profile: BenchmarkSuiteProfileSummary;
  taskCount: number | null;
  attempts: number;
  claim: EvalPreRegisteredClaim;
}): E6BannerState {
  const { profile, taskCount, attempts, claim } = opts;
  const claimLabel: 'Better' | 'Safe' = claim === 'safe' ? 'Safe' : 'Better';
  const hasValidMargin =
    profile.margin !== null && Number.isFinite(profile.margin) && profile.margin > 0 && profile.margin < 1;
  const marginPoints = hasValidMargin && profile.margin !== null ? Math.round(profile.margin * 100) : null;
  const marginRationale = profile.margin_rationale?.trim() ? profile.margin_rationale.trim() : null;
  const targetGainPoints =
    profile.target_gain !== null && Number.isFinite(profile.target_gain) ? Math.round(profile.target_gain * 100) : null;
  const plannedPower =
    profile.power !== null && Number.isFinite(profile.power) && profile.power > 0 && profile.power <= 1
      ? profile.power
      : null;
  const preRegistrationDigestPrefix = profile.pre_registration_digest?.trim()
    ? profile.pre_registration_digest.trim().slice(0, 12)
    : null;

  const nMinForSafe = hasValidMargin && profile.margin !== null ? computeMinAttemptsForSafe(profile.margin) : null;
  const totalAttempts = taskCount !== null && taskCount > 0 ? taskCount * attempts : null;

  const warnings: E6BannerWarning[] = [];
  let disableClaim = false;
  let disableSafeClaim = false;

  // 1. Missing margin disables Better/Safe claims; empty margin_rationale disables Safe claim (B1, Spec §4).
  if (!hasValidMargin) {
    disableClaim = true;
    disableSafeClaim = true;
    warnings.push({
      id: 'missing_margin',
      severity: 'error',
      message: 'Missing margin in suite profile — Better/Safe claims are disabled (gate reads No breakage at best).',
    });
  } else if (!marginRationale) {
    disableSafeClaim = true;
    if (claim === 'safe') {
      warnings.push({
        id: 'missing_margin_rationale',
        severity: 'error',
        message: 'Safe claim is disabled — add a non-empty margin_rationale in the suite profile to claim Safe.',
      });
    }
  }

  // 2. n * k < ceil(ln(0.025) / ln(1 - margin))
  if (nMinForSafe !== null && totalAttempts !== null && totalAttempts < nMinForSafe) {
    warnings.push({
      id: 'attempts_below_n_min',
      severity: 'warn',
      message: `Too few attempts (${totalAttempts}) to read Safe — even an unchanged run needs at least ${nMinForSafe} total attempts.`,
    });
  }

  // 3. planned_power < 0.80 -> labelled "about" per 20:28Z contract
  if (plannedPower !== null && plannedPower < 0.8) {
    warnings.push({
      id: 'under_powered',
      severity: 'warn',
      message: `Low power: if the change really helps by the size you registered, a run this size reads Better only about ${Math.round(plannedPower * 100)}% of the time.`,
    });
  }

  // 4. suite_role == "value" without sample_manifest (or < 16 tasks), plus draw_count > 1 re-draw warning
  if (profile.suite_role === 'value' && (!profile.sample_manifest?.seed || (taskCount !== null && taskCount < 16))) {
    warnings.push({
      id: 'value_preview_only',
      severity: 'warn',
      message:
        "Preview only: this suite has no seeded random sample of your sessions, so it can't support a value claim.",
    });
  }
  if (
    profile.sample_manifest?.draw_count !== null &&
    profile.sample_manifest?.draw_count !== undefined &&
    profile.sample_manifest.draw_count > 1
  ) {
    warnings.push({
      id: 'redraw',
      severity: 'warn',
      message: `Re-draw warning: sampled ${profile.sample_manifest.draw_count} times; report all draws.`,
    });
  }

  // 5. k != 5
  if (attempts !== 5) {
    warnings.push({
      id: 'attempts_not_5',
      severity: 'warn',
      message: 'At a fixed budget, more tasks beat more attempts (recommended k=5).',
    });
  }

  return {
    claimLabel,
    marginPoints,
    marginRationale,
    targetGainPoints,
    plannedPower,
    preRegistrationDigestPrefix,
    nMinForSafe,
    totalAttempts,
    disableClaim,
    disableSafeClaim,
    warnings,
  };
}
