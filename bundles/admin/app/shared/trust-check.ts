// Deterministic Step 8 Trust Check evaluation & Step 9 launch gate (Studio Phase 4, P4-3).
//
// Combines Layer A (`cap-known-answer` mutant fidelity) and Layer B (single-window non-circular
// `current / aa-null / known-bad` + optional `known-good-oracle-hint` gate calibration) receipts
// from `cap_evals.study_calibration_v1` and verifies digest parity against the active study lock.

import { isStudyStatusLaunchable } from './study-launch-validation';
import { calibrationIssue, isPilotReceipt, PILOT_LIMIT } from './study-calibration';
import type { StudyCalibrationReceipt, StudySpecRevision } from './study-types';
export { selectLatestCalibrationReceipt, selectLatestMatchingCalibrationReceipt } from './study-calibration';

export const KNOWN_ANSWER_HONESTY_CAVEAT =
  'False-pass rate is an upper bound (diff-only equivalent-mutant exclusions; zero LLM calls, zero human labels).';

export type Step9GateReason =
  | 'study_not_locked'
  | 'no_calibration'
  | 'digest_mismatch'
  | 'trust_failed'
  | 'trust_warn'
  | 'trust_passed';

export interface Step9GateResult {
  allowed: boolean;
  withWarning: boolean;
  reason: Step9GateReason;
  trustBannerStatus: 'pass' | 'warn' | 'fail' | 'stale' | 'empty';
  message: string;
}

/**
 * Pure deterministic Step 9 launch gate:
 * - Blocks Step 9 when the study is archived or not sealed (`study_lock_digest` / `value_card_digest` missing),
 *   when no Step 8 calibration receipt exists, when the receipt's digests don't match the sealed study
 *   (`stale`), or when `overall_trust_status === 'fail'`.
 * - Allows Step 9 with a warning when `overall_trust_status === 'warn'`, and cleanly on `'pass'`.
 */
export function evaluateStep9Gate(
  study: Pick<StudySpecRevision, 'study_id' | 'status' | 'value_card_digest' | 'study_lock_digest'> &
    Partial<Pick<StudySpecRevision, 'claims_matrix'>>,
  latestReceipt: StudyCalibrationReceipt | null
): Step9GateResult {
  if (study.status === 'archived') {
    return {
      allowed: false,
      withWarning: false,
      reason: 'study_not_locked',
      trustBannerStatus: latestReceipt ? latestReceipt.overall_trust_status : 'empty',
      message: 'Archived studies cannot launch Step 9 measurement runs.',
    };
  }
  const isSealed =
    isStudyStatusLaunchable(study.status) && Boolean(study.study_lock_digest) && Boolean(study.value_card_digest);
  if (!isSealed) {
    return {
      allowed: false,
      withWarning: false,
      reason: 'study_not_locked',
      trustBannerStatus: latestReceipt ? latestReceipt.overall_trust_status : 'empty',
      message: 'Seal Step 7 Study Lock before running Step 8 Trust Check or proceeding to Step 9.',
    };
  }
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  if (!latestReceipt?.recorded_at?.trim()) {
    return {
      allowed: false,
      withWarning: false,
      reason: 'no_calibration',
      trustBannerStatus: 'empty',
      message: pilot
        ? 'Verify the reference and weak answers before the first readout.'
        : 'Run Step 8 Trust Check (cap-known-answer + single-window calibration) before Step 9 launch.',
    };
  }
  if (
    latestReceipt.study_id !== study.study_id ||
    latestReceipt.study_lock_digest !== study.study_lock_digest ||
    latestReceipt.value_card_digest !== study.value_card_digest
  ) {
    return {
      allowed: false,
      withWarning: false,
      reason: 'digest_mismatch',
      trustBannerStatus: 'stale',
      message:
        'Latest calibration receipt does not match the current sealed study digests — Step 9 blocked until Step 8 is re-run.',
    };
  }
  if (pilot || latestReceipt.calibration_id?.startsWith('pilot-')) {
    const allowed = pilot && isPilotReceipt(latestReceipt, study.claims_matrix?.sealed_suite_digest ?? '');
    return {
      allowed,
      withWarning: allowed,
      reason: allowed ? 'trust_warn' : 'trust_failed',
      trustBannerStatus: allowed ? 'warn' : 'fail',
      message: allowed
        ? PILOT_LIMIT
        : 'The grader check does not match the chosen measurement. Check the sealed study and verification results.',
    };
  }
  const issue = calibrationIssue(latestReceipt);
  if (issue === 'suite_digest') {
    return {
      allowed: false,
      withWarning: false,
      reason: 'digest_mismatch',
      trustBannerStatus: 'stale',
      message: 'Latest Step 8 calibration receipt is missing a valid 64-hex suite_digest. Re-run Step 8.',
    };
  }
  if (issue === 'trust') {
    return {
      allowed: false,
      withWarning: false,
      reason: 'trust_failed',
      trustBannerStatus: 'fail',
      message:
        'Step 8 Trust Check failed — Step 9 blocked. Fix grader false-pass issues or calibration sensitivity and re-run Step 8.',
    };
  }
  if (latestReceipt.overall_trust_status === 'warn') {
    return {
      allowed: true,
      withWarning: true,
      reason: 'trust_warn',
      trustBannerStatus: 'warn',
      message: 'Step 8 Trust Check passed with warnings. Review Layer A & Layer B caveats before launching Step 9.',
    };
  }
  return {
    allowed: true,
    withWarning: false,
    reason: 'trust_passed',
    trustBannerStatus: 'pass',
    message: 'Step 8 Trust Check passed — digests verified and Step 9 launch unlocked.',
  };
}

export function formatTrustPct(rate: number | null | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}
