// E6 Power & Pre-Registration Banner (20:28Z + cleanup-to-owner.md 20:21Z §2).
// Pure helper reading suite `.profile.yaml` metadata (already served by `/api/cc/benchmarks/suites`)
// to render pre-launch power, margin, pre-registration digest, and all five Spec §4 warnings.

import type { EvalPreRegisteredClaim } from '../../../shared/action-types';
import type { BenchmarkSuiteProfileSummary } from '../../../shared/benchmark-types';
import { evaluateSuiteClaimEligibility } from '../../../shared/claim-eligibility';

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
  basePlannedPower: number | null;
  candidateCount: number;
  totalArmCount: number;
  preRegistrationDigestPrefix: string | null;
  nMinForSafe: number | null;
  totalAttempts: number | null;
  disableClaim: boolean;
  disableSafeClaim: boolean;
  warnings: E6BannerWarning[];
}

/** Standard normal CDF Φ(z) via Abramowitz & Stegun 7.1.26 (max abs error < 1.5e-7). */
function normalCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  const erf = 1 - poly;
  return 0.5 * (1 + sign * erf);
}

/** Inverse standard normal CDF Φ⁻¹(p) via Peter Acklam's rational approximation (error < 1.15e-9). */
function normalInvCdf(p: number): number {
  const clamped = Math.min(1 - 1e-12, Math.max(1e-12, p));
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239,
  ];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968,
    2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (clamped < pLow) {
    const q = Math.sqrt(-2 * Math.log(clamped));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (clamped <= pHigh) {
    const q = clamped - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - clamped));
  return (
    -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

/**
 * Adjusts 2-arm planned power for `candidateCount` simultaneous candidates against `current`
 * using the Holm/Bonferroni multiplicity step-1 threshold (`alpha / candidateCount`, two-sided `alpha = 0.05`).
 * At `candidateCount <= 1` (the 2-arm default), returns `basePower` unchanged.
 */
export function adjustPlannedPowerForCandidates(basePower: number | null, candidateCount: number): number | null {
  if (basePower === null || !Number.isFinite(basePower) || basePower <= 0 || basePower > 1) return null;
  const m = Math.max(1, Math.floor(candidateCount));
  if (m === 1) return basePower;
  const z1 = normalInvCdf(1 - 0.025);
  const zm = normalInvCdf(1 - 0.025 / m);
  const baseZ = basePower >= 1 ? 6 : normalInvCdf(basePower);
  const adjusted = normalCdf(baseZ - (zm - z1));
  return Math.max(0.01, Math.min(0.999, Math.round(adjusted * 1000) / 1000));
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
  candidateCount?: number;
}): E6BannerState {
  const { profile, taskCount, attempts, claim } = opts;
  const candidateCount = Math.max(1, Math.floor(opts.candidateCount ?? 1));
  const totalArmCount = 1 + candidateCount;
  const claimLabel: 'Better' | 'Safe' = claim === 'safe' ? 'Safe' : 'Better';
  const { hasValidMargin, marginRationale, disableClaim, disableSafeClaim } = evaluateSuiteClaimEligibility(profile);
  const marginPoints = hasValidMargin && profile.margin !== null ? Math.round(profile.margin * 100) : null;
  const targetGainPoints =
    profile.target_gain !== null && Number.isFinite(profile.target_gain) ? Math.round(profile.target_gain * 100) : null;
  const basePlannedPower =
    profile.power !== null && Number.isFinite(profile.power) && profile.power > 0 && profile.power <= 1
      ? profile.power
      : null;
  const plannedPower = adjustPlannedPowerForCandidates(basePlannedPower, candidateCount);
  const preRegistrationDigestPrefix = profile.pre_registration_digest?.trim()
    ? profile.pre_registration_digest.trim().slice(0, 12)
    : null;

  const nMinForSafe = hasValidMargin && profile.margin !== null ? computeMinAttemptsForSafe(profile.margin) : null;
  const totalAttempts = taskCount !== null && taskCount > 0 ? taskCount * attempts : null;

  const warnings: E6BannerWarning[] = [];

  // 1. Missing margin disables Better/Safe claims; empty margin_rationale disables Safe claim (B1, Spec §4).
  if (disableClaim) {
    warnings.push({
      id: 'missing_margin',
      severity: 'error',
      message: 'Missing margin in suite profile — Better/Safe claims are disabled (gate reads No breakage at best).',
    });
  } else if (disableSafeClaim && claim === 'safe') {
    warnings.push({
      id: 'missing_margin_rationale',
      severity: 'error',
      message: 'Safe claim is disabled — add a non-empty margin_rationale in the suite profile to claim Safe.',
    });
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
    basePlannedPower,
    candidateCount,
    totalArmCount,
    preRegistrationDigestPrefix,
    nMinForSafe,
    totalAttempts,
    disableClaim,
    disableSafeClaim,
    warnings,
  };
}
