// Kit §9.4 Checks (`metric.*`) per arm matrix model (`Checks.png` + Austin R3 08:59Z).
// - Small-sample cut-off: < 10 trials -> "few trials" + hollow dot.
// - Sorted by |diff| descending on valid comparisons; alphabetical descriptive order on Incomplete.
// - Zero-diff checks (|diff| < 0.005) fold into one footer line in the default "Differ" view.
// - Difference column is ABSENT (not empty) when comparison is Incomplete or single-arm.

import type { GateMetricCiRow } from '@/lib/metric-cis';
import type { ArmMetricLike } from '@/lib/evals-study';

export const SMALL_SAMPLE_TRIAL_CUTOFF = 10;
export const ZERO_DIFF_EPSILON = 0.005;

export interface ChecksMatrixArmInput {
  runId: string;
  label: string;
  isReference: boolean;
  metrics: readonly ArmMetricLike[];
  /** True when untrusted MCP replay suppresses even descriptive check means for this arm. */
  descriptiveSuppressed?: boolean;
  /** True when comparison claims for this arm must be withheld (e.g., Incomplete candidate in a 3-arm study). */
  comparisonWithheld?: boolean;
}

export interface ChecksMatrixRow {
  metricName: string;
  /** Minimum trial count across present arms for this check. */
  trials: number;
  fewTrials: boolean;
  /** Mean score per arm (matching `arms` order), or null if absent for that arm. */
  armScores: Array<{
    runId: string;
    score: number | null;
    trialCount: number | null;
  }>;
  /** Selected candidate mean minus reference mean, or null when withheld / unpaired. */
  diff: number | null;
  /** Optional paired 95% CI from `eval_gate_metric_cis` (only when `ci_status === 'ok'`). */
  ciLow: number | null;
  ciHigh: number | null;
  /** Optional Spec 1 v3 note when isolated confirmed behaviour-hack trial(s) were excluded from metric.* averages. */
  hackExclusionNote: string | null;
  hasDifference: boolean;
}

export interface ChecksMatrixModel {
  arms: ChecksMatrixArmInput[];
  referenceArm: ChecksMatrixArmInput | null;
  candidateArms: ChecksMatrixArmInput[];
  selectedCandidateRunId: string | null;
  /** True when Difference column must be completely absent (Incomplete comparison or <2 arms). */
  hideDifferenceColumn: boolean;
  allRows: ChecksMatrixRow[];
  differingRows: ChecksMatrixRow[];
  zeroDiffCount: number;
}

export function formatCheckMean(score: number | null | undefined): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '—';
  return score.toFixed(2);
}

export function formatCheckDiff(diff: number | null | undefined): string {
  if (typeof diff !== 'number' || !Number.isFinite(diff)) return '—';
  if (Math.abs(diff) < ZERO_DIFF_EPSILON) return '0.00';
  return diff > 0 ? `+${diff.toFixed(2)}` : `−${Math.abs(diff).toFixed(2)}`;
}

export function buildChecksMatrixModel(input: {
  arms: readonly ChecksMatrixArmInput[];
  selectedCandidateRunId?: string | null;
  comparisonWithheld: boolean;
  metricCis?: readonly GateMetricCiRow[];
}): ChecksMatrixModel {
  // Never expose descriptive check means for arms suppressed by untrusted MCP replay.
  const visibleArms = input.arms.filter((a) => !a.descriptiveSuppressed);
  // Order arms reference-first while keeping launch order among candidates.
  const refArm = visibleArms.find((a) => a.isReference) ?? visibleArms[0] ?? null;
  const candidateArms = visibleArms.filter((a) => a !== refArm);
  const orderedArms = refArm ? [refArm, ...candidateArms] : [...visibleArms];

  const selectedCandidate =
    candidateArms.find((a) => a.runId === input.selectedCandidateRunId) ?? candidateArms[0] ?? null;
  const hideDifferenceColumn =
    input.comparisonWithheld ||
    !refArm ||
    !selectedCandidate ||
    Boolean(refArm.comparisonWithheld) ||
    Boolean(selectedCandidate.comparisonWithheld);

  const metricNameSet = new Set<string>();
  const armMetricMaps = orderedArms.map((arm) => {
    const m = new Map<string, ArmMetricLike>();
    for (const row of arm.metrics) {
      metricNameSet.add(row.metric_name);
      m.set(row.metric_name, row);
    }
    return m;
  });

  const ciByMetric = new Map<string, GateMetricCiRow>();
  const hackNoteByMetric = new Map<string, string>();
  if (input.metricCis) {
    const targetRunIds = new Set<string>(
      selectedCandidate ? [selectedCandidate.runId] : orderedArms.map((a) => a.runId)
    );
    for (const row of input.metricCis) {
      if (!targetRunIds.has(row.run_id)) continue;
      const note = typeof row.hack_exclusion_note === 'string' ? row.hack_exclusion_note.trim() : '';
      if (note && !hackNoteByMetric.has(row.metric_name)) {
        hackNoteByMetric.set(row.metric_name, note);
      }
      if (
        !hideDifferenceColumn &&
        selectedCandidate &&
        row.run_id === selectedCandidate.runId &&
        row.ci_status === 'ok' &&
        typeof row.ci_low === 'number' &&
        typeof row.ci_high === 'number' &&
        Number.isFinite(row.ci_low) &&
        Number.isFinite(row.ci_high)
      ) {
        ciByMetric.set(row.metric_name, row);
      }
    }
  }

  const refMap = refArm ? armMetricMaps[0] : null;
  const candIdx = selectedCandidate ? orderedArms.indexOf(selectedCandidate) : -1;
  const candMap = candIdx >= 0 ? armMetricMaps[candIdx] : null;

  const allRows: ChecksMatrixRow[] = Array.from(metricNameSet).map((metricName) => {
    const armScores = orderedArms.map((arm, idx) => {
      const hit = armMetricMaps[idx].get(metricName);
      return {
        runId: arm.runId,
        score: hit && Number.isFinite(hit.avg_score) ? hit.avg_score : null,
        trialCount: hit && Number.isFinite(hit.trial_count) ? hit.trial_count : null,
      };
    });
    const trialCounts = armScores.map((s) => s.trialCount).filter((c): c is number => c !== null && c >= 0);
    const trials = trialCounts.length > 0 ? Math.min(...trialCounts) : 0;
    const fewTrials = trials > 0 && trials < SMALL_SAMPLE_TRIAL_CUTOFF;

    let diff: number | null = null;
    let ciLow: number | null = null;
    let ciHigh: number | null = null;
    if (!hideDifferenceColumn && refMap && candMap) {
      const rm = refMap.get(metricName);
      const cm = candMap.get(metricName);
      if (rm && cm && Number.isFinite(rm.avg_score) && Number.isFinite(cm.avg_score)) {
        diff = cm.avg_score - rm.avg_score;
      }
      const ci = ciByMetric.get(metricName);
      if (ci && typeof ci.ci_low === 'number' && typeof ci.ci_high === 'number') {
        ciLow = ci.ci_low;
        ciHigh = ci.ci_high;
      }
    }
    const hasDifference = diff !== null && Math.abs(diff) >= ZERO_DIFF_EPSILON;
    return {
      metricName,
      trials,
      fewTrials,
      armScores,
      diff,
      ciLow,
      ciHigh,
      hackExclusionNote: hackNoteByMetric.get(metricName) ?? null,
      hasDifference,
    };
  });

  if (hideDifferenceColumn) {
    // On Incomplete or single-arm views, never rank/sort by between-arm difference.
    allRows.sort((a, b) => a.metricName.localeCompare(b.metricName));
  } else {
    allRows.sort((a, b) => {
      const da = a.diff !== null ? Math.abs(a.diff) : -1;
      const db = b.diff !== null ? Math.abs(b.diff) : -1;
      if (Math.abs(db - da) > 1e-9) return db - da;
      return a.metricName.localeCompare(b.metricName);
    });
  }

  const differingRows = hideDifferenceColumn ? allRows : allRows.filter((r) => r.hasDifference);
  const zeroDiffCount = hideDifferenceColumn ? 0 : allRows.length - differingRows.length;

  return {
    arms: orderedArms,
    referenceArm: refArm,
    candidateArms,
    selectedCandidateRunId: selectedCandidate?.runId ?? null,
    hideDifferenceColumn,
    allRows,
    differingRows,
    zeroDiffCount,
  };
}
