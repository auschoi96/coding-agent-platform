import { describe, expect, it } from 'vitest';
import { calibrationIssue, selectLatestCalibrationReceipt } from '@app/shared/study-calibration';

describe('latest calibration for a sealed study', () => {
  const pass = {
    calibration_id: 'z',
    recorded_at: '2026-12-13T12:00:00.123456Z',
    overall_trust_status: 'pass',
    suite_digest: 'a'.repeat(64),
  };
  const failed = {
    ...pass,
    calibration_id: 'a',
    recorded_at: '2026-12-13 12:00:00.123457',
    overall_trust_status: 'fail',
  };

  it('preserves SQL microseconds and never looks past the newest failure', () => {
    for (const rows of [
      [pass, failed],
      [failed, pass],
    ]) {
      expect(selectLatestCalibrationReceipt(Object.freeze(rows))).toBe(failed);
    }
    expect(calibrationIssue(failed)).toBe('trust');
  });

  it('rejects a tie only at the latest instant, independently of receipt IDs', () => {
    const tie = { ...pass, calibration_id: 'a', recorded_at: '2026-12-13T13:00:00.123456+01:00' };
    expect(selectLatestCalibrationReceipt([pass, tie])).toBeNull();
    expect(selectLatestCalibrationReceipt([pass, tie, failed])).toBe(failed);
    expect(selectLatestCalibrationReceipt([failed, pass, tie])).toBe(failed);
  });

  it('refuses empty or unorderable histories', () => {
    expect(selectLatestCalibrationReceipt([])).toBeNull();
    for (const recorded_at of ['', '   ', 'invalid']) {
      expect(selectLatestCalibrationReceipt([{ ...pass, recorded_at }, pass])).toBeNull();
    }
  });

  it('requires the same status and suite digest as readout', () => {
    expect(calibrationIssue(pass)).toBeNull();
    expect(calibrationIssue({ ...pass, overall_trust_status: 'warn' })).toBeNull();
    expect(calibrationIssue({ ...pass, overall_trust_status: 'PASS' })).toBe('trust');
    expect(calibrationIssue({ ...pass, suite_digest: 'A'.repeat(64) })).toBe('suite_digest');
  });
});
