// Deterministic Step 8 Trust Check evaluation & Step 9 launch gate (Studio Phase 4, P4-3).
//
// Combines Layer A (`cap-known-answer` mutant fidelity) and Layer B (single-window non-circular
// `current / aa-null / known-bad` + optional `known-good-oracle-hint` gate calibration) receipts
// from `cap_evals.study_calibration_v1` and verifies digest parity against the active study lock.

import { isStudyStatusLaunchable } from '@/lib/studies';
import type { StudyCalibrationReceipt, StudySpecRevision } from '../../../shared/study-types';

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
 * Selects the newest calibration receipt by `recorded_at` descending (breaking ties by `calibration_id`).
 */
export function selectLatestCalibrationReceipt(
  calibrations: ReadonlyArray<StudyCalibrationReceipt>
): StudyCalibrationReceipt | null {
  if (!calibrations || calibrations.length === 0) return null;
  const sorted = [...calibrations].sort((a, b) => {
    const ta = Date.parse(a.recorded_at);
    const tb = Date.parse(b.recorded_at);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return tb - ta;
    }
    return b.calibration_id.localeCompare(a.calibration_id);
  });
  return sorted[0] ?? null;
}

/**
 * Filters receipts to the exact study_id and both sealed digests BEFORE picking the newest
 * by recorded_at descending — mirrors server/actions/broker.ts:2033-2040.
 */
export function selectLatestMatchingCalibrationReceipt(
  study: Pick<StudySpecRevision, 'study_id' | 'value_card_digest' | 'study_lock_digest'>,
  calibrations: ReadonlyArray<StudyCalibrationReceipt>
): StudyCalibrationReceipt | null {
  const cardDigest = (study.value_card_digest ?? '').trim().toLowerCase();
  const lockDigest = (study.study_lock_digest ?? '').trim().toLowerCase();
  if (!cardDigest || !lockDigest) return null;
  const matching = calibrations.filter(
    (r) =>
      r.study_id === study.study_id &&
      (r.value_card_digest ?? '').trim().toLowerCase() === cardDigest &&
      (r.study_lock_digest ?? '').trim().toLowerCase() === lockDigest
  );
  return selectLatestCalibrationReceipt(matching);
}

/**
 * Pure deterministic Step 9 launch gate:
 * - Blocks Step 9 when the study is archived or not sealed (`study_lock_digest` / `value_card_digest` missing),
 *   when no Step 8 calibration receipt exists, when the receipt's digests don't match the sealed study
 *   (`stale`), or when `overall_trust_status === 'fail'`.
 * - Allows Step 9 with a warning when `overall_trust_status === 'warn'`, and cleanly on `'pass'`.
 */
export function evaluateStep9Gate(
  study: Pick<StudySpecRevision, 'status' | 'value_card_digest' | 'study_lock_digest'>,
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
  if (!latestReceipt) {
    return {
      allowed: false,
      withWarning: false,
      reason: 'no_calibration',
      trustBannerStatus: 'empty',
      message: 'Run Step 8 Trust Check (cap-known-answer + single-window calibration) before Step 9 launch.',
    };
  }
  if (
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
  if (latestReceipt.overall_trust_status === 'fail') {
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
