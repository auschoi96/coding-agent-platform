import type { StudyCalibrationReceipt, StudySpecRevision } from './study-types';
import { protectedQuestions } from './study-types';

/** A real grader check is enough for a descriptive pilot. Missing consistency data
 * stays null and cannot be mistaken for a completed comparison of controls. */
export function isPilotReceipt(receipt: StudyCalibrationReceipt, suite: string): boolean {
  const run = receipt.known_answer_job_run_id;
  const upper = receipt.known_answer_fp_upper_bound;
  return (
    typeof run === 'number' &&
    Number.isSafeInteger(run) &&
    run > 0 &&
    receipt.calibration_id === 'pilot-' + run &&
    receipt.overall_trust_status === 'warn' &&
    /^[a-f0-9]{64}$/.test(suite) &&
    receipt.suite_digest === suite &&
    receipt.known_answer_reference_pass === 1 &&
    receipt.known_answer_nop_pass === 0 &&
    typeof upper === 'number' &&
    Number.isFinite(upper) &&
    upper >= 0 &&
    upper <= 0.25 &&
    receipt.aa_verdict === null &&
    receipt.known_bad_verdict === null &&
    receipt.known_good_verdict === null &&
    receipt.gate_cal_run_id === null
  );
}

export const PILOT_LIMIT =
  'First readout only. The graders were checked. There was no separate consistency run. ' +
  'These results describe the tested cases and cannot establish a general gain or authorize promotion.';

/** Equality is checked on the complete, bounded wire representation in both directions. */
export function pilotJobParameter(studyId: string, revision: number, card: string, lock: string, suite: string) {
  return JSON.stringify({
    study_id: studyId,
    study_revision: revision,
    study_lock_digest: lock,
    value_card_digest: card,
    study_suite_digest: suite,
  });
}

export function pilotReceiptFromRow(fields: readonly (string | null)[], id: string, suite: string): string | undefined {
  const [run, upper, reference, empty, gate, aa, bad, good] = fields;
  if (
    fields.length !== 8 ||
    !run ||
    !/^[1-9][0-9]{0,15}$/.test(run) ||
    !Number.isSafeInteger(Number(run)) ||
    id !== 'pilot-' + run ||
    !/^[a-f0-9]{64}$/.test(suite) ||
    !upper?.trim() ||
    !reference?.trim() ||
    !empty?.trim() ||
    !Number.isFinite(Number(upper)) ||
    Number(upper) < 0 ||
    Number(upper) > 0.25 ||
    Number(reference) !== 1 ||
    Number(empty) !== 0 ||
    [gate, aa, bad, good].some((value) => value !== null && value !== '')
  )
    return;
  return run;
}

export function pilotEligible(
  card: StudySpecRevision['value_card'],
  plan: StudySpecRevision['arms_plan'],
  matrix: StudySpecRevision['claims_matrix']
): boolean {
  const attempts = card?.planned_attempts;
  return !!(
    plan &&
    (attempts === 1 || attempts === 2) &&
    plan.attempts === attempts &&
    card?.claims?.length &&
    card.claims.every((c) => c.estimand === 'fixed_suite') &&
    matrix?.rows?.length &&
    matrix.suite_name?.startsWith('envs/') &&
    Array.isArray(plan.arms) &&
    (protectedQuestions(matrix)
      ? plan.arms.length === 1 && !!plan.arms[0].reader_pair && plan.arms[0].name === 'modeled-data'
      : !plan.arms.some(
          (a) =>
            a.reader_pair ||
            a.name === 'current' ||
            a.name === 'aa-null' ||
            a.name === 'known-bad' ||
            a.name === 'known-good-oracle-hint'
        ))
  );
}

// SQL TIMESTAMP is UTC with microsecond precision. Date.parse alone collapses distinct receipts in the same millisecond.
function recordedMicros(value: string): number {
  const parts =
    typeof value === 'string' &&
    /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)?$/.exec(value.trim());
  if (!parts) return NaN;
  const [, date, time, fraction = '', zone = 'Z'] = parts;
  return Date.parse(`${date}T${time}${zone}`) * 1000 + Number(fraction.padEnd(6, '0'));
}

// The broker filters by study and both digests in SQL. The client receives the full history.
// Select before checking trust or suite validity so an older pass cannot hide a newer failure.
export function selectLatestCalibrationReceipt<T extends { recorded_at: string }>(receipts: readonly T[]): T | null {
  if (!receipts?.length) return null;
  let latest: T | null = null;
  let newest = -Infinity;
  for (const receipt of receipts) {
    const time = recordedMicros(receipt.recorded_at);
    if (!Number.isSafeInteger(time)) return null;
    if (time > newest) {
      newest = time;
      latest = receipt;
    } else if (time === newest) {
      latest = null;
    }
  }
  return latest;
}

type StudyIdentity = Pick<StudySpecRevision, 'study_id' | 'value_card_digest' | 'study_lock_digest'>;

// Preserve why there is no usable receipt for display, without exposing a stale row as current evidence.
export function resolveStudyCalibration(
  study: StudyIdentity | null,
  receipts: readonly StudyCalibrationReceipt[] | null | undefined
): { state: 'current'; latest: StudyCalibrationReceipt } | { state: 'empty' | 'stale' | 'ambiguous'; latest: null } {
  if (!study?.study_id || !study.value_card_digest?.trim() || !study.study_lock_digest?.trim() || !receipts)
    return { state: 'empty', latest: null };
  const matching = receipts.filter(
    (receipt) =>
      receipt.study_id === study.study_id &&
      receipt.value_card_digest === study.value_card_digest &&
      receipt.study_lock_digest === study.study_lock_digest
  );
  if (!matching.length) {
    const hasHistory = receipts.some((receipt) => receipt.study_id === study.study_id);
    return { state: hasHistory ? 'stale' : 'empty', latest: null };
  }
  const latest = selectLatestCalibrationReceipt(matching);
  return latest ? { state: 'current', latest } : { state: 'ambiguous', latest: null };
}

export function selectLatestMatchingCalibrationReceipt(
  study: StudyIdentity | null,
  receipts: readonly StudyCalibrationReceipt[] | null | undefined
): StudyCalibrationReceipt | null {
  return resolveStudyCalibration(study, receipts).latest;
}

export function calibrationIssue(receipt: {
  overall_trust_status: string;
  suite_digest: string;
}): 'trust' | 'suite_digest' | null {
  if (receipt.overall_trust_status !== 'pass' && receipt.overall_trust_status !== 'warn') return 'trust';
  return typeof receipt.suite_digest === 'string' && /^[a-f0-9]{64}$/.test(receipt.suite_digest)
    ? null
    : 'suite_digest';
}
