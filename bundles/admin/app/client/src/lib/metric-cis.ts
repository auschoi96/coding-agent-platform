import { count, escapeInvisibleChars, n, type Tone } from '@/lib/format';
import { MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM } from '../../../shared/claim-eligibility';

export const METRIC_CI_MULTIPLICITY_NOTE = 'per metric, not adjusted for multiple metrics';
export const CONTINUOUS_KIND_BADGE_TOOLTIP = "doesn't gate the pass/fail reward";
export const IN_CONTAINER_PROVENANCE_NOTE = 'measured inside the task container, not tamper-proof';

export const KNOWN_METRIC_CI_STATUSES = new Set([
  'ok',
  'zero_variance_tie',
  'single_task',
  'no_baseline',
  'suppressed',
  'mixed_declaration',
  'unsupported_range',
  'out_of_range',
] as const);

export type KnownMetricCiStatus =
  | 'ok'
  | 'zero_variance_tie'
  | 'single_task'
  | 'no_baseline'
  | 'suppressed'
  | 'mixed_declaration'
  | 'unsupported_range'
  | 'out_of_range';

export type MetricCiStatus = KnownMetricCiStatus | 'unknown';

export const KNOWN_METRIC_KINDS = new Set(['gating', 'side', 'continuous'] as const);
export type KnownMetricKind = 'gating' | 'side' | 'continuous';

export interface GateMetricCiRow {
  run_id: string;
  gated_at: string;
  metric_name: string;
  kind: string | null;
  direction: string | null;
  range_min: number | null;
  range_max: number | null;
  unit: string | null;
  metric_spec_sha256: string | null;
  suite_digest: string | null;
  arm_mean: number | null;
  baseline_mean: number | null;
  delta: number | null;
  ci_low: number | null;
  ci_high: number | null;
  se: number | null;
  mde: number | null;
  n_tasks: number;
  cand_tasks: number | null;
  cand_trials: number | null;
  baseline_trials: number | null;
  k_min: number | null;
  ci_status: string;
  reason: string | null;
  arm?: string | null;
  comparison?: string | null;
  post_gate_hack?: boolean | null;
  baseline_post_gate_hack?: boolean | null;
  /** Optional provenance (e.g. 'in-container' once A1a/A3a adds the column; not yet on the 26-col table). */
  provenance?: string | null;
  /** Spec 1 v3: optional note when isolated confirmed behaviour-hack trial(s) were excluded from metric.* averages. */
  hack_exclusion_note?: string | null;
  /** Per-run eligible and observed trials. Absent on measurements before metric coverage. */
  coverage_json?: string | null;
}

export interface FormattedMetricCi {
  status: MetricCiStatus;
  kindBadge: string | null;
  kindBadgeTooltip: string | null;
  provenanceNote: string | null;
  hackExclusionNote: string | null;
  directionHint: string | null;
  beforeAfterText: string | null;
  effectText: string;
  sampleText: string;
  multiplicityNote: string;
  tone: Tone;
}

/**
 * Fail closed on any unrecognized `ci_status`: treat unknown values as not-ok and never display
 * numeric effects or intervals for them.
 */
export function normalizeMetricCiStatus(raw: string | null | undefined): MetricCiStatus {
  const s = (raw ?? '').trim();
  if (KNOWN_METRIC_CI_STATUSES.has(s as KnownMetricCiStatus)) {
    return s as KnownMetricCiStatus;
  }
  return 'unknown';
}

export function isUnitPercentMetric(
  rangeMin: number | null | undefined,
  rangeMax: number | null | undefined,
  unit: string | null | undefined
): boolean {
  const lo = n(rangeMin);
  const hi = n(rangeMax);
  const cleanUnit = (unit ?? '').trim();
  if (cleanUnit.length > 0) return false;
  if (lo === null || hi === null) return true;
  return Math.abs(lo - 0) <= 1e-9 && Math.abs(hi - 1) <= 1e-9;
}

function formatRawNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 10) return value.toFixed(2);
  return value.toFixed(2);
}

export function formatMetricValue(
  value: number | null | undefined,
  rangeMin: number | null | undefined,
  rangeMax: number | null | undefined,
  unit: string | null | undefined
): string | null {
  const v = n(value);
  if (v === null) return null;
  if (isUnitPercentMetric(rangeMin, rangeMax, unit)) {
    return `${(v * 100).toFixed(1)}%`;
  }
  const cleanUnit = escapeInvisibleChars((unit ?? '').trim());
  const suffix = cleanUnit ? ` ${cleanUnit}` : '';
  return `${formatRawNumber(v)}${suffix}`;
}

export function formatMetricDelta(
  delta: number | null | undefined,
  rangeMin: number | null | undefined,
  rangeMax: number | null | undefined,
  unit: string | null | undefined
): string | null {
  const d = n(delta);
  if (d === null) return null;
  const sign = d > 0 ? '+' : d < 0 ? '−' : '';
  if (isUnitPercentMetric(rangeMin, rangeMax, unit)) {
    return `${sign}${(Math.abs(d) * 100).toFixed(1)} pp`;
  }
  const cleanUnit = escapeInvisibleChars((unit ?? '').trim());
  const suffix = cleanUnit ? ` ${cleanUnit}` : '';
  return `${sign}${formatRawNumber(Math.abs(d))}${suffix}`;
}

export function formatMetricInterval(
  ciLow: number | null | undefined,
  ciHigh: number | null | undefined,
  rangeMin: number | null | undefined,
  rangeMax: number | null | undefined,
  unit: string | null | undefined
): string | null {
  const lo = n(ciLow);
  const hi = n(ciHigh);
  if (lo === null || hi === null) return null;
  const signed = (v: number, asPct: boolean) => {
    const sign = v > 0 ? '+' : v < 0 ? '−' : '';
    return asPct ? `${sign}${(Math.abs(v) * 100).toFixed(1)}` : `${sign}${formatRawNumber(Math.abs(v))}`;
  };
  if (isUnitPercentMetric(rangeMin, rangeMax, unit)) {
    return `[${signed(lo, true)}, ${signed(hi, true)} pp]`;
  }
  const cleanUnit = escapeInvisibleChars((unit ?? '').trim());
  const suffix = cleanUnit ? ` ${cleanUnit}` : '';
  return `[${signed(lo, false)}, ${signed(hi, false)}${suffix}]`;
}

export function isKnownMetricKind(kind: string | null | undefined): boolean {
  const k = (kind ?? '').trim();
  if (!k) return true;
  return KNOWN_METRIC_KINDS.has(k as KnownMetricKind);
}

export function metricKindBadge(kind: string | null | undefined): string | null {
  const k = (kind ?? '').trim();
  if (!k) return null;
  if (k === 'gating') return 'Gating component';
  if (k === 'side') return 'Report-only';
  if (k === 'continuous') return 'Continuous';
  return 'Unknown kind';
}

export function metricKindBadgeTooltip(kind: string | null | undefined): string | null {
  return (kind ?? '').trim() === 'continuous' ? CONTINUOUS_KIND_BADGE_TOOLTIP : null;
}

export function metricProvenanceNote(provenance: string | null | undefined): string | null {
  return (provenance ?? '').trim() === 'in-container' ? IN_CONTAINER_PROVENANCE_NOTE : null;
}

export function metricToneClass(tone: Tone): string {
  if (tone === 'good') return 'text-success';
  if (tone === 'bad') return 'text-destructive';
  if (tone === 'warn') return 'text-warning-foreground';
  return 'text-muted-foreground';
}

export function formatMetricCiSummary(row: GateMetricCiRow): FormattedMetricCi {
  const status = normalizeMetricCiStatus(row.ci_status);
  const kindBadge = metricKindBadge(row.kind);
  const kindBadgeTooltip = metricKindBadgeTooltip(row.kind);
  const provenanceNote = metricProvenanceNote(row.provenance);
  const rawHackNote = typeof row.hack_exclusion_note === 'string' ? row.hack_exclusion_note.trim() : '';
  const hackExclusionNote = rawHackNote ? escapeInvisibleChars(rawHackNote) : null;
  const isLowerBetter = (row.direction ?? '').trim() === 'lower_is_better';
  const directionHint = isLowerBetter ? '↓ lower is better' : null;
  const nTasks = n(row.n_tasks) ?? 0;
  const candTasks = n(row.cand_tasks) ?? 0;
  const candTrials = n(row.cand_trials) ?? 0;
  const kMin = n(row.k_min);
  const taskCountForSample = nTasks > 0 ? nTasks : candTasks;
  const sampleParts = [`n=${count(taskCountForSample)} ${taskCountForSample === 1 ? 'task' : 'tasks'}`];
  if (kMin !== null && kMin > 0) sampleParts.push(`k≥${count(kMin)}`);
  if (candTrials > 0) sampleParts.push(`${count(candTrials)} trials`);
  const sampleText = sampleParts.join(' · ');

  // Fail closed when a post-gate integrity scan/review flagged any trial in the run (or a baseline run) as a hack.
  const isFlagTrue = (val: unknown) => val === true || (typeof val === 'string' && val.trim().toLowerCase() === 'true');
  if (isFlagTrue(row.post_gate_hack)) {
    return {
      status: 'suppressed',
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText: null,
      effectText: 'Suppressed (integrity verdict changed after gating)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'warn',
    };
  }
  if (isFlagTrue(row.baseline_post_gate_hack)) {
    return {
      status: 'suppressed',
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText: null,
      effectText: 'Suppressed (integrity verdict of a baseline run changed after gating)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'warn',
    };
  }

  // Fail closed on any unrecognized non-empty metric kind.
  if (!isKnownMetricKind(row.kind)) {
    return {
      status: 'unknown',
      kindBadge: 'Unknown kind',
      kindBadgeTooltip: null,
      provenanceNote,
      hackExclusionNote,
      directionHint: null,
      beforeAfterText: null,
      effectText: 'Unavailable (unrecognized metric kind)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'warn',
    };
  }

  const armStr = formatMetricValue(row.arm_mean, row.range_min, row.range_max, row.unit);
  const baseStr = formatMetricValue(row.baseline_mean, row.range_min, row.range_max, row.unit);
  const deltaStr = formatMetricDelta(row.delta, row.range_min, row.range_max, row.unit);
  const ciStr = formatMetricInterval(row.ci_low, row.ci_high, row.range_min, row.range_max, row.unit);

  if (status === 'ok') {
    const ciLo = n(row.ci_low);
    const ciHi = n(row.ci_high);
    if (deltaStr === null || ciStr === null || ciLo === null || ciHi === null) {
      return {
        status: 'unknown',
        kindBadge,
        kindBadgeTooltip,
        provenanceNote,
        hackExclusionNote,
        directionHint,
        beforeAfterText: null,
        effectText: 'Unavailable (incomplete CI fields)',
        sampleText,
        multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
        tone: 'neutral',
      };
    }
    // Keep tone neutral below the shared claim-eligibility bar (MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM = 5)
    // because small-n t-intervals under-cover. Note: compares n_tasks rather than informative tasks because
    // the 26-column harbor_gate_metric_results schema does not store per-metric informativeness.
    let tone: Tone = 'neutral';
    if (nTasks >= MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM) {
      if (isLowerBetter) {
        if (ciHi < 0) tone = 'good';
        else if (ciLo > 0) tone = 'bad';
      } else {
        if (ciLo > 0) tone = 'good';
        else if (ciHi < 0) tone = 'bad';
      }
    }
    const beforeAfterText = baseStr && armStr ? `${baseStr} → ${armStr}` : armStr;
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText,
      effectText: `${deltaStr} ${ciStr}`,
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone,
    };
  }

  if (status === 'zero_variance_tie') {
    const beforeAfterText = baseStr && armStr ? `${baseStr} → ${armStr}` : armStr;
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText,
      effectText: deltaStr ? `${deltaStr} — no cross-task variance (no CI)` : 'No cross-task variance (no CI)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'neutral',
    };
  }

  if (status === 'single_task') {
    const beforeAfterText = baseStr && armStr ? `${baseStr} → ${armStr}` : armStr;
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText,
      effectText: deltaStr
        ? `${deltaStr} (single-task delta, no cross-task CI)`
        : 'Single-task delta (no cross-task CI)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'neutral',
    };
  }

  if (status === 'no_baseline') {
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText: armStr,
      effectText: 'No baseline yet (report-only)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'neutral',
    };
  }

  if (status === 'suppressed') {
    const why = escapeInvisibleChars((row.reason ?? 'gate suppressed').trim());
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText: null,
      effectText: `Suppressed (${why})`,
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'warn',
    };
  }

  if (status === 'mixed_declaration') {
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint: null,
      beforeAfterText: null,
      effectText: 'Mixed metric declarations across tasks (no CI)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'warn',
    };
  }

  if (status === 'unsupported_range') {
    const lo = n(row.range_min);
    const hi = n(row.range_max);
    const cleanUnit = escapeInvisibleChars((row.unit ?? '').trim());
    const unitSuffix = cleanUnit ? ` ${cleanUnit}` : '';
    const rangeLabel = lo !== null && hi !== null ? `[${lo}, ${hi}]${unitSuffix}` : 'declared range';
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText: null,
      effectText: `Range ${rangeLabel} — CI unsupported`,
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'neutral',
    };
  }

  if (status === 'out_of_range') {
    return {
      status,
      kindBadge,
      kindBadgeTooltip,
      provenanceNote,
      hackExclusionNote,
      directionHint,
      beforeAfterText: null,
      effectText: 'Out-of-range value observed (no CI)',
      sampleText,
      multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
      tone: 'warn',
    };
  }

  // Fail closed on any unknown ci_status.
  return {
    status: 'unknown',
    kindBadge,
    kindBadgeTooltip,
    provenanceNote,
    hackExclusionNote,
    directionHint,
    beforeAfterText: null,
    effectText: 'Unavailable (unrecognized CI status)',
    sampleText,
    multiplicityNote: METRIC_CI_MULTIPLICITY_NOTE,
    tone: 'warn',
  };
}
