import type { StudyCalibrationReceipt, StudySpecRevision } from './study-types';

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
