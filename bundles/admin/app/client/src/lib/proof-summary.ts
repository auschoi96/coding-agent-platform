import { escapeInvisibleChars, type Tone } from '@/lib/format';
import type {
  BenchmarkMetricProof,
  ParsedGenerateSummary,
  ProofPointResult,
  ProofPointStatus,
  ProofPointsSummary,
} from '../../../shared/benchmark-types';

/**
 * Resolves displayable proof points from `ParsedGenerateSummary`:
 * - Uses explicitly parsed `summary.proofPoints` when present.
 * - For legacy logs without per-point lines: if `proofPassed === true`, summarizes the proven
 *   contract (`good=pass`, `nop=pass`, `weak=pass|not_run`, `integrity=pass`); if `proofPassed === false`,
 *   keeps points `unknown` rather than fabricating passing scores.
 */
export function resolveProofPointsSummary(summary: ParsedGenerateSummary): ProofPointsSummary {
  if (summary.proofPoints) return summary.proofPoints;
  if (summary.proofPassed) {
    const hasWeakMetric = (summary.metrics ?? []).some((m) => m.weak !== null);
    return {
      good: { status: 'pass', reward: 1, integrity: 1 },
      weak: { status: hasWeakMetric ? 'pass' : 'not_run', reward: null, integrity: hasWeakMetric ? 1 : null },
      nop: { status: 'pass', reward: 0, integrity: 1 },
      integrity: 'pass',
    };
  }
  return {
    good: { status: 'unknown', reward: null, integrity: null },
    weak: { status: 'unknown', reward: null, integrity: null },
    nop: { status: 'unknown', reward: null, integrity: null },
    integrity: 'unknown',
  };
}

export function proofPointTone(status: ProofPointStatus): Tone {
  if (status === 'pass') return 'good';
  if (status === 'fail') return 'bad';
  return 'neutral';
}

export function proofPointLabel(point: ProofPointResult): string {
  const base =
    point.status === 'pass'
      ? 'Pass'
      : point.status === 'fail'
        ? 'Fail'
        : point.status === 'not_run'
          ? 'Not run'
          : 'Unknown';
  if (point.reward !== null) {
    return `${base} (${point.reward})`;
  }
  return base;
}

export function formatProofMetricValue(metric: BenchmarkMetricProof, val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const cleanUnit = metric.unit ? escapeInvisibleChars(metric.unit.trim()) : '';
  const isUnitInterval =
    !cleanUnit && (!metric.range || (Math.abs(metric.range[0] - 0) <= 1e-9 && Math.abs(metric.range[1] - 1) <= 1e-9));
  if (isUnitInterval && val >= 0 && val <= 1) {
    return `${Math.round(val * 100)}%`;
  }
  const formatted = Math.abs(val) >= 100 ? val.toFixed(1) : val.toFixed(2);
  return cleanUnit ? `${formatted} ${cleanUnit}` : formatted;
}
