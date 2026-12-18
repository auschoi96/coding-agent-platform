/**
 * Shared-task Compare data model for next7 Evals (Head A).
 *
 * Enforces:
 * - Strict `suite_digest` equality across 2-4 selected measurements (refuses mismatch or missing digest).
 * - Shared tasks require the same name and full checksum on every scoreable arm.
 *   Exclusions explain quarantine, incompatible versions and missing trials.
 * - Austin decision #1: shows `"gated: +60 on 10 tasks"` beside any lift differing from the gated lift.
 * - Withheld (`Incomplete`) measurements hide graded pass rates/cost while preserving `agentP50Sec`.
 * - Across-runs table uses unpaired Welch 95% intervals labelled `"Different runs"`, with NO verdict or Approve,
 *   and automatically emits a drift-check row when two baselines share a `config_fingerprint`.
 */

import { diffConfigSnapshots, formatConfigDiffLabel, type ConfigSnapshot } from './evals-config-version';
import { MAX_COMPARE_MEASUREMENTS, MIN_COMPARE_MEASUREMENTS } from './evals-measurements';

export interface EvalCompareTaskRow {
  measurement_id: string;
  run_id: string;
  suite: string;
  suite_digest: string | null;
  task_name: string;
  task_checksum: string | null;
  is_reference: boolean;
  is_sandbox_void: boolean;
  is_withheld: boolean;
  is_quarantined: boolean;
  card_quarantined_tasks: string | null;
  score_status: string;
  pass_count: number;
  trial_count: number;
  agent_p50_sec: number | null;
}

export interface CompareArmInput {
  runId: string;
  isReference: boolean;
  armLabel: string;
  isWithheld: boolean;
  isSandboxVoid: boolean;
  configFingerprint: string | null;
  configVersionName: string | null;
  configSnapshot?: Partial<ConfigSnapshot> | null;
  gatedPassAt1: number | null;
  gatedBaselinePassAt1: number | null;
  gatedDelta: number | null;
  gatedTasks: number | null;
  estListCostPerSuccess: number | null;
}

export interface CompareMeasurementInput {
  measurementId: string;
  suite: string;
  suiteDigest: string | null;
  latestGatedAt: string;
  isSandboxVoid: boolean;
  isWithheld: boolean;
  arms: readonly CompareArmInput[];
}

export interface CompareExcludedTask {
  kind: 'quarantined' | 'missing_trials' | 'incompatible';
  taskName: string;
  taskChecksumShort: string | null;
  measurementIds: string[];
  message: string;
}

export interface CompareTaskCell {
  passCount: number;
  trialCount: number;
  passRate: number | null;
  isWithheld: boolean;
  isSandboxVoid: boolean;
  isQuarantined: boolean;
}

export interface CompareTaskMatrixRow {
  taskName: string;
  taskChecksum: string | null;
  cells: Record<string, CompareTaskCell>;
}

export interface CompareArmResult {
  measurementId: string;
  runId: string;
  isReference: boolean;
  armLabel: string;
  configFingerprint: string | null;
  configVersionName: string | null;
  isWithheld: boolean;
  isSandboxVoid: boolean;
  sharedPassRate: number | null;
  sharedTaskCount: number;
  sharedDeltaFromRef: number | null;
  sharedCiLow: number | null;
  sharedCiHigh: number | null;
  gatedDelta: number | null;
  gatedTasks: number | null;
  gatedLiftNote: string | null;
  agentP50Sec: number | null;
  estListCostPerSuccess: number | null;
}

export interface CompareAcrossRunRow {
  id: string;
  leftMeasurementId: string;
  leftRunId: string;
  leftLabel: string;
  leftConfigFingerprint: string | null;
  rightMeasurementId: string;
  rightRunId: string;
  rightLabel: string;
  rightConfigFingerprint: string | null;
  intervalLabel: 'Different runs';
  isDriftCheck: boolean;
  whatDiffers: string;
  deltaPoints: number | null;
  ciLowPoints: number | null;
  ciHighPoints: number | null;
  sharedTasks: number;
}

export interface CompareDigestGroup {
  suiteDigest: string | null;
  suite: string;
  measurementIds: string[];
}

export type CompareModel =
  | {
      status: 'insufficient_selection';
      selectedCount: number;
      minRequired: typeof MIN_COMPARE_MEASUREMENTS;
      maxAllowed: typeof MAX_COMPARE_MEASUREMENTS;
      message: string;
    }
  | {
      status: 'refused';
      reason: 'suite_digest_mismatch' | 'missing_suite_digest';
      message: string;
      distinctDigests: CompareDigestGroup[];
      largestMatchingGroup: {
        suiteDigest: string;
        suite: string;
        measurementIds: string[];
      } | null;
    }
  | {
      status: 'ready';
      suite: string;
      suiteDigest: string;
      selectedMeasurementIds: string[];
      sharedTaskNames: string[];
      excludedTasks: CompareExcludedTask[];
      taskMatrix: CompareTaskMatrixRow[];
      armResults: CompareArmResult[];
      acrossRuns: CompareAcrossRunRow[];
      hasDriftCheck: boolean;
    };

/** Two-sided 95% Student-t critical values for df = 1..30 (normal 1.96 above 30). */
const T_CRIT_95: readonly number[] = [
  Number.NaN, // index 0 unused
  12.706,
  4.303,
  3.182,
  2.776,
  2.571,
  2.447,
  2.365,
  2.306,
  2.262,
  2.228,
  2.201,
  2.179,
  2.16,
  2.145,
  2.131,
  2.12,
  2.11,
  2.101,
  2.093,
  2.086,
  2.08,
  2.074,
  2.069,
  2.064,
  2.06,
  2.056,
  2.052,
  2.048,
  2.045,
  2.042,
];

function tCritical95(df: number): number {
  if (!Number.isFinite(df) || df < 1) return Number.NaN;
  const rounded = Math.round(df);
  if (rounded <= 30) return T_CRIT_95[Math.max(1, rounded)];
  return 1.96;
}

function mean(values: readonly number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function sampleVariance(values: readonly number[], avg: number): number {
  if (values.length < 2) return 0;
  let sumSq = 0;
  for (const v of values) {
    const d = v - avg;
    sumSq += d * d;
  }
  return sumSq / (values.length - 1);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Paired 95% t-interval for within-run candidate vs reference per-task differences. */
export function computePairedInterval(diffs: readonly number[]): {
  mean: number | null;
  ciLow: number | null;
  ciHigh: number | null;
} {
  if (diffs.length === 0) return { mean: null, ciLow: null, ciHigh: null };
  const avg = mean(diffs);
  if (diffs.length < 2) return { mean: avg, ciLow: null, ciHigh: null };
  // Identical differences give a point estimate but no estimate of uncertainty.
  if (Math.max(...diffs) - Math.min(...diffs) < 1e-9) return { mean: avg, ciLow: null, ciHigh: null };
  const variance = sampleVariance(diffs, avg);
  const se = Math.sqrt(variance / diffs.length);
  const margin = tCritical95(diffs.length - 1) * se;
  return {
    mean: avg,
    ciLow: Math.max(-1, avg - margin),
    ciHigh: Math.min(1, avg + margin),
  };
}

/** Unpaired Welch 95% interval (in percentage points) for across-runs comparisons ("Different runs"). */
export function computeUnpairedIntervalPoints(
  leftRates: readonly number[],
  rightRates: readonly number[]
): {
  deltaPoints: number | null;
  ciLowPoints: number | null;
  ciHighPoints: number | null;
} {
  const n1 = leftRates.length;
  const n2 = rightRates.length;
  if (n1 === 0 || n2 === 0) return { deltaPoints: null, ciLowPoints: null, ciHighPoints: null };
  const m1 = mean(leftRates);
  const m2 = mean(rightRates);
  const deltaPoints = (m2 - m1) * 100;
  if (n1 < 2 || n2 < 2) {
    return { deltaPoints, ciLowPoints: null, ciHighPoints: null };
  }
  const v1 = sampleVariance(leftRates, m1);
  const v2 = sampleVariance(rightRates, m2);
  const s1 = v1 / n1;
  const s2 = v2 / n2;
  const se = Math.sqrt(s1 + s2);
  if (se === 0 || (leftRates.every((x) => x === leftRates[0]) && rightRates.every((x) => x === rightRates[0]))) {
    return { deltaPoints, ciLowPoints: null, ciHighPoints: null };
  }
  const denom = (s1 * s1) / (n1 - 1) + (s2 * s2) / (n2 - 1);
  const df = denom > 0 ? ((s1 + s2) * (s1 + s2)) / denom : Math.min(n1, n2) - 1;
  const marginPoints = tCritical95(df) * se * 100;
  return {
    deltaPoints,
    ciLowPoints: Math.max(-100, deltaPoints - marginPoints),
    ciHighPoints: Math.min(100, deltaPoints + marginPoints),
  };
}

/**
 * Formats Austin decision #1's note beside any lift differing from the gated lift:
 * e.g. `formatGatedLiftNote(0.6, 10)` -> `"gated: +60 on 10 tasks"`.
 */
export function formatGatedLiftNote(gatedDelta: number, gatedTasks: number | null): string {
  const ptsRaw = gatedDelta * 100;
  const rounded = Math.round(ptsRaw * 10) / 10;
  const ptsStr = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  const signed = rounded >= 0 ? `+${ptsStr}` : ptsStr;
  if (gatedTasks === null) return `gated: ${signed} pts · paired task count unavailable`;
  const taskWord = gatedTasks === 1 ? 'task' : 'tasks';
  return `gated: ${signed} on ${gatedTasks} ${taskWord}`;
}

function parseQuarantinedTaskChecksums(raw: string | null | undefined): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const clean = part.trim();
    if (!clean || clean.toLowerCase() === 'none') continue;
    const atIdx = clean.indexOf('@');
    if (atIdx > 0) {
      const name = clean.slice(0, atIdx).trim();
      const sha = clean.slice(atIdx + 1).trim();
      if (name) out.set(name, sha ? sha.slice(0, 8) : null);
    } else {
      out.set(clean, null);
    }
  }
  return out;
}

function formatAcrossRunWhatDiffers(left: CompareArmInput, right: CompareArmInput): string {
  if (left.configFingerprint && right.configFingerprint && left.configFingerprint === right.configFingerprint) {
    return 'Nothing';
  }
  if (left.configSnapshot && right.configSnapshot) {
    const diffs = diffConfigSnapshots(right.configSnapshot, left.configSnapshot);
    if (diffs.length === 0) return 'No differences in recorded fields';
    return diffs.map((f) => formatConfigDiffLabel(f)).join(', ');
  }
  if (left.configVersionName && right.configVersionName && left.configVersionName !== right.configVersionName) {
    return `${left.configVersionName} vs ${right.configVersionName}`;
  }
  return left.configFingerprint && right.configFingerprint
    ? 'Configuration differs'
    : 'Configuration details unavailable';
}

function indexMeasurements(measurements: readonly CompareMeasurementInput[], taskRows: readonly EvalCompareTaskRow[]) {
  const selectedIds = new Set(measurements.map((meas) => meas.measurementId));
  const rowsByRun = new Map<string, EvalCompareTaskRow[]>();
  for (const row of taskRows) {
    if (!selectedIds.has(row.measurement_id)) continue;
    const rows = rowsByRun.get(row.run_id);
    if (rows) rows.push(row);
    else rowsByRun.set(row.run_id, [row]);
  }

  return measurements.map((meas) => {
    const digests = new Set<string>();
    const arms = meas.arms.map((arm) => {
      const rows = rowsByRun.get(arm.runId) ?? [];
      const byTask = new Map<string, EvalCompareTaskRow | null>();
      for (const row of rows) {
        // The query returns one aggregate per task. A second row makes both counts ambiguous.
        byTask.set(row.task_name, byTask.has(row.task_name) ? null : row);
        const digest = row.suite_digest?.trim();
        if (digest && matchesSelection(row, meas, arm)) digests.add(digest);
      }
      return {
        ...arm,
        rows,
        byTask,
        // The task query can have a newer gate decision than the measurement list.
        isWithheld: arm.isWithheld || rows.some((row) => row.is_withheld === true),
        isSandboxVoid: arm.isSandboxVoid || rows.some((row) => row.is_sandbox_void === true),
      };
    });
    const suiteDigest = meas.suiteDigest?.trim() || (digests.size === 1 ? [...digests][0] : null);
    return { ...meas, suiteDigest, arms };
  });
}

function matchesSelection(row: EvalCompareTaskRow, meas: CompareMeasurementInput, arm: CompareArmInput): boolean {
  return row.measurement_id === meas.measurementId && row.suite === meas.suite && row.is_reference === arm.isReference;
}

function validCounts(row: EvalCompareTaskRow): boolean {
  return (
    Number.isSafeInteger(row.trial_count) &&
    row.trial_count > 0 &&
    Number.isSafeInteger(row.pass_count) &&
    row.pass_count >= 0 &&
    row.pass_count <= row.trial_count
  );
}

/** Builds the full Compare view data model for 2-4 selected measurements. */
export function buildCompareModel(opts: {
  measurements: readonly CompareMeasurementInput[];
  taskRows: readonly EvalCompareTaskRow[];
}): CompareModel {
  const measurements = opts.measurements.slice(0, MAX_COMPARE_MEASUREMENTS);
  if (measurements.length < MIN_COMPARE_MEASUREMENTS) {
    return {
      status: 'insufficient_selection',
      selectedCount: measurements.length,
      minRequired: MIN_COMPARE_MEASUREMENTS,
      maxAllowed: MAX_COMPARE_MEASUREMENTS,
      message: `Select ${MIN_COMPARE_MEASUREMENTS} to ${MAX_COMPARE_MEASUREMENTS} measurements to compare.`,
    };
  }

  const selected = indexMeasurements(measurements, opts.taskRows);
  const digestGroups = new Map<string, CompareDigestGroup>();
  let hasMissingDigest = false;
  for (const meas of selected) {
    const resolvedDigest = meas.suiteDigest;
    if (!resolvedDigest) hasMissingDigest = true;
    const key = resolvedDigest ?? '__missing__';
    const existing = digestGroups.get(key);
    if (existing) {
      existing.measurementIds.push(meas.measurementId);
    } else {
      digestGroups.set(key, {
        suiteDigest: resolvedDigest,
        suite: meas.suite,
        measurementIds: [meas.measurementId],
      });
    }
  }

  const distinctDigests = [...digestGroups.values()];
  const largestValidGroup =
    distinctDigests
      .filter((g): g is CompareDigestGroup & { suiteDigest: string } => Boolean(g.suiteDigest))
      .filter((g) => g.measurementIds.length >= MIN_COMPARE_MEASUREMENTS)
      .sort((a, b) => b.measurementIds.length - a.measurementIds.length)[0] ?? null;

  if (hasMissingDigest) {
    return {
      status: 'refused',
      reason: 'missing_suite_digest',
      message:
        'Compare refused: one or more selected measurements has no recorded suite digest, so tasks cannot be verified as matching.',
      distinctDigests,
      largestMatchingGroup: largestValidGroup,
    };
  }

  if (distinctDigests.length > 1) {
    return {
      status: 'refused',
      reason: 'suite_digest_mismatch',
      message: 'Compare refused: selected measurements ran on different suite versions (suite digests do not match).',
      distinctDigests,
      largestMatchingGroup: largestValidGroup,
    };
  }

  const agreedDigest = distinctDigests[0].suiteDigest!;
  const agreedSuite = distinctDigests[0].suite;
  const selectedIds = selected.map((m) => m.measurementId);
  const allArms = selected.flatMap((meas) => meas.arms.map((arm) => ({ meas, arm })));
  const allTaskNames = new Set<string>();
  const taskChecksums = new Map<string, string>();
  const quarantinedByTask = new Map<string, { sha8: string | null; measurementIds: Set<string> }>();

  for (const row of allArms.flatMap(({ arm }) => arm.rows)) {
    allTaskNames.add(row.task_name);

    const parsedQuarantine = parseQuarantinedTaskChecksums(row.card_quarantined_tasks);
    if (row.is_quarantined === true || row.score_status === 'quarantined' || parsedQuarantine.has(row.task_name)) {
      const sha8 = parsedQuarantine.get(row.task_name) ?? (row.task_checksum ? row.task_checksum.slice(0, 8) : null);
      const entry = quarantinedByTask.get(row.task_name);
      if (entry) {
        entry.measurementIds.add(row.measurement_id);
        if (!entry.sha8 && sha8) entry.sha8 = sha8;
      } else {
        quarantinedByTask.set(row.task_name, {
          sha8,
          measurementIds: new Set([row.measurement_id]),
        });
      }
    }
  }

  // Scoreable arms are arms that are neither withheld (Incomplete) nor sandbox_void.
  const scoreableArms = allArms.filter(
    ({ meas, arm }) => !meas.isWithheld && !meas.isSandboxVoid && !arm.isWithheld && !arm.isSandboxVoid
  );

  const sortedTasks = [...allTaskNames].sort();
  const sharedTaskNames: string[] = [];
  const excludedTasks: CompareExcludedTask[] = [];

  for (const taskName of sortedTasks) {
    const q = quarantinedByTask.get(taskName);
    if (q) {
      const measList = [...q.measurementIds].sort();
      const label = q.sha8 ? `${taskName}@${q.sha8}` : taskName;
      excludedTasks.push({
        kind: 'quarantined',
        taskName,
        taskChecksumShort: q.sha8,
        measurementIds: measList,
        message: `Quarantined (${label}) in ${measList.join(', ')}`,
      });
      continue;
    }

    if (!scoreableArms.length) continue;
    const noTrials = 'No valid trials';
    const issues = new Map<string, Set<string>>();
    const report = (reason: string, id: string) => {
      const ids = issues.get(reason) ?? new Set<string>();
      ids.add(id);
      issues.set(reason, ids);
    };
    const checksums = new Set<string>();
    const checkedIds = new Set<string>();
    for (const { meas, arm } of scoreableArms) {
      const row = arm.byTask.get(taskName);
      const checksum = row?.task_checksum?.trim();
      if (row === undefined) {
        report(noTrials, meas.measurementId);
      } else if (row === null) {
        report('Multiple results for the same task and run', meas.measurementId);
      } else if (!matchesSelection(row, meas, arm)) {
        report('The result does not match the selected run', meas.measurementId);
      } else if (row.suite_digest?.trim() !== agreedDigest) {
        report('Missing or conflicting benchmark version', meas.measurementId);
      } else if (!checksum) {
        report('Missing or conflicting task checksum', meas.measurementId);
      } else if (row.score_status === 'canary') {
        report('Integrity check excluded from scoring', meas.measurementId);
      } else if (row.score_status === 'legacy_unverified') {
        report('Older run lacks enough evidence to verify task scores', meas.measurementId);
      } else if (row.score_status !== 'verified') {
        report('Could not reconcile attempts with the recorded result', meas.measurementId);
      } else {
        checksums.add(checksum);
        checkedIds.add(meas.measurementId);
        if (!validCounts(row)) report(noTrials, meas.measurementId);
      }
    }

    if (checksums.size > 1) issues.set('Task checksums differ', checkedIds);
    const [checksum] = checksums;
    if (issues.size) {
      const missingOnly = issues.size === 1 && issues.has(noTrials);
      excludedTasks.push({
        kind: missingOnly ? 'missing_trials' : 'incompatible',
        taskName,
        taskChecksumShort: missingOnly ? (checksum?.slice(0, 8) ?? null) : null,
        measurementIds: [...new Set([...issues.values()].flatMap((ids) => [...ids]))].sort(),
        message: [...issues].map(([reason, ids]) => `${reason} in ${[...ids].sort().join(', ')}`).join('. '),
      });
      continue;
    }

    taskChecksums.set(taskName, checksum);
    sharedTaskNames.push(taskName);
  }

  // Build per-task matrix for shared tasks.
  const taskMatrix: CompareTaskMatrixRow[] = sharedTaskNames.map((taskName) => {
    const cells: Record<string, CompareTaskCell> = {};
    for (const { meas, arm } of allArms) {
      const row = arm.byTask.get(taskName);
      const isWithheld = meas.isWithheld || arm.isWithheld;
      const isSandboxVoid = meas.isSandboxVoid || arm.isSandboxVoid;
      const isQuarantined = row?.is_quarantined === true;
      const passCount = isWithheld || isSandboxVoid ? 0 : (row?.pass_count ?? 0);
      const trialCount = isWithheld || isSandboxVoid ? 0 : (row?.trial_count ?? 0);
      cells[arm.runId] = {
        passCount,
        trialCount,
        passRate: !isWithheld && !isSandboxVoid && trialCount > 0 ? passCount / trialCount : null,
        isWithheld,
        isSandboxVoid,
        isQuarantined,
      };
    }
    return {
      taskName,
      taskChecksum: taskChecksums.get(taskName) ?? null,
      cells,
    };
  });

  // Helper: extract shared-task rate vector for a runId.
  const sharedRatesForRun = (runId: string): number[] | null => {
    if (sharedTaskNames.length === 0) return null;
    const rates: number[] = [];
    for (const row of taskMatrix) {
      const rate = row.cells[runId]?.passRate;
      if (rate === null || rate === undefined) return null;
      rates.push(rate);
    }
    return rates;
  };

  // Compute within-run arm results.
  const armResults: CompareArmResult[] = [];
  for (const meas of selected) {
    const refArm = meas.arms.find((a) => a.isReference) ?? null;
    const refRates =
      refArm && !meas.isWithheld && !meas.isSandboxVoid && !refArm.isWithheld && !refArm.isSandboxVoid
        ? sharedRatesForRun(refArm.runId)
        : null;

    for (const arm of meas.arms) {
      const isWithheld = meas.isWithheld || arm.isWithheld;
      const isSandboxVoid = meas.isSandboxVoid || arm.isSandboxVoid;
      const agentSecs = arm.rows
        .filter((row) => matchesSelection(row, meas, arm) && row.suite_digest?.trim() === agreedDigest)
        .map((r) => r.agent_p50_sec)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const agentP50Sec = median(agentSecs);

      if (isWithheld || isSandboxVoid) {
        armResults.push({
          measurementId: meas.measurementId,
          runId: arm.runId,
          isReference: arm.isReference,
          armLabel: arm.armLabel,
          configFingerprint: arm.configFingerprint,
          configVersionName: arm.configVersionName,
          isWithheld,
          isSandboxVoid,
          sharedPassRate: null,
          sharedTaskCount: sharedTaskNames.length,
          sharedDeltaFromRef: null,
          sharedCiLow: null,
          sharedCiHigh: null,
          gatedDelta: null,
          gatedTasks: arm.gatedTasks,
          gatedLiftNote: null,
          agentP50Sec,
          estListCostPerSuccess: null,
        });
        continue;
      }

      const rates = sharedRatesForRun(arm.runId);
      const sharedPassRate = rates && rates.length > 0 ? mean(rates) : null;
      let sharedDeltaFromRef: number | null = null;
      let sharedCiLow: number | null = null;
      let sharedCiHigh: number | null = null;
      let gatedLiftNote: string | null = null;

      if (!arm.isReference && rates && refRates && rates.length === refRates.length) {
        const diffs = rates.map((r, i) => r - refRates[i]);
        const paired = computePairedInterval(diffs);
        sharedDeltaFromRef = paired.mean;
        sharedCiLow = paired.ciLow;
        sharedCiHigh = paired.ciHigh;

        if (
          sharedDeltaFromRef !== null &&
          arm.gatedDelta !== null &&
          (Math.abs(sharedDeltaFromRef - arm.gatedDelta) > 1e-6 ||
            (arm.gatedTasks !== null && sharedTaskNames.length !== arm.gatedTasks))
        ) {
          gatedLiftNote = formatGatedLiftNote(arm.gatedDelta, arm.gatedTasks);
        }
      }

      armResults.push({
        measurementId: meas.measurementId,
        runId: arm.runId,
        isReference: arm.isReference,
        armLabel: arm.armLabel,
        configFingerprint: arm.configFingerprint,
        configVersionName: arm.configVersionName,
        isWithheld: false,
        isSandboxVoid: false,
        sharedPassRate,
        sharedTaskCount: sharedTaskNames.length,
        sharedDeltaFromRef,
        sharedCiLow,
        sharedCiHigh,
        gatedDelta: arm.gatedDelta,
        gatedTasks: arm.gatedTasks,
        gatedLiftNote,
        agentP50Sec,
        estListCostPerSuccess: arm.estListCostPerSuccess,
      });
    }
  }

  // Across-runs table: automatic drift check when two baselines share a config_fingerprint,
  // plus pairwise across-run comparisons labelled "Different runs" with NO verdict or Approve.
  const acrossRuns: CompareAcrossRunRow[] = [];
  const emittedPairs = new Set<string>();

  const scoreableRefs = selected
    .map((meas) => {
      const ref = meas.arms.find((a) => a.isReference) ?? null;
      if (!ref || meas.isWithheld || meas.isSandboxVoid || ref.isWithheld || ref.isSandboxVoid) return null;
      return { meas, arm: ref };
    })
    .filter((x) => x !== null);

  for (let i = 0; i < scoreableRefs.length; i++) {
    for (let j = i + 1; j < scoreableRefs.length; j++) {
      const left = scoreableRefs[i];
      const right = scoreableRefs[j];
      if (
        left.arm.configFingerprint &&
        right.arm.configFingerprint &&
        left.arm.configFingerprint === right.arm.configFingerprint
      ) {
        const leftRates = sharedRatesForRun(left.arm.runId);
        const rightRates = sharedRatesForRun(right.arm.runId);
        if (!leftRates || !rightRates) continue;
        const stats = computeUnpairedIntervalPoints(leftRates, rightRates);
        const pairKey = `${left.arm.runId}::${right.arm.runId}`;
        emittedPairs.add(pairKey);
        acrossRuns.push({
          id: `drift:${left.meas.measurementId}:${right.meas.measurementId}`,
          leftMeasurementId: left.meas.measurementId,
          leftRunId: left.arm.runId,
          leftLabel: left.arm.configVersionName ?? left.arm.armLabel,
          leftConfigFingerprint: left.arm.configFingerprint,
          rightMeasurementId: right.meas.measurementId,
          rightRunId: right.arm.runId,
          rightLabel: right.arm.configVersionName ?? right.arm.armLabel,
          rightConfigFingerprint: right.arm.configFingerprint,
          intervalLabel: 'Different runs',
          isDriftCheck: true,
          whatDiffers: 'Nothing',
          deltaPoints: stats.deltaPoints,
          ciLowPoints: stats.ciLowPoints,
          ciHighPoints: stats.ciHighPoints,
          sharedTasks: sharedTaskNames.length,
        });
      }
    }
  }

  const scoreablePrimaries = selected
    .map((meas) => {
      const primary = meas.arms.find((a) => !a.isReference) ?? meas.arms[0] ?? null;
      if (!primary || meas.isWithheld || meas.isSandboxVoid || primary.isWithheld || primary.isSandboxVoid) {
        return null;
      }
      return { meas, arm: primary };
    })
    .filter((x) => x !== null);

  for (let i = 0; i < scoreablePrimaries.length; i++) {
    for (let j = i + 1; j < scoreablePrimaries.length; j++) {
      const left = scoreablePrimaries[i];
      const right = scoreablePrimaries[j];
      const pairKey = `${left.arm.runId}::${right.arm.runId}`;
      if (emittedPairs.has(pairKey)) continue;
      const leftRates = sharedRatesForRun(left.arm.runId);
      const rightRates = sharedRatesForRun(right.arm.runId);
      if (!leftRates || !rightRates) continue;
      const stats = computeUnpairedIntervalPoints(leftRates, rightRates);
      const sameBaselineVersion =
        left.arm.isReference &&
        right.arm.isReference &&
        Boolean(left.arm.configFingerprint) &&
        left.arm.configFingerprint === right.arm.configFingerprint;
      emittedPairs.add(pairKey);
      acrossRuns.push({
        id: `across:${left.meas.measurementId}:${right.meas.measurementId}`,
        leftMeasurementId: left.meas.measurementId,
        leftRunId: left.arm.runId,
        leftLabel: left.arm.configVersionName ?? left.arm.armLabel,
        leftConfigFingerprint: left.arm.configFingerprint,
        rightMeasurementId: right.meas.measurementId,
        rightRunId: right.arm.runId,
        rightLabel: right.arm.configVersionName ?? right.arm.armLabel,
        rightConfigFingerprint: right.arm.configFingerprint,
        intervalLabel: 'Different runs',
        isDriftCheck: sameBaselineVersion,
        whatDiffers: sameBaselineVersion ? 'Nothing' : formatAcrossRunWhatDiffers(left.arm, right.arm),
        deltaPoints: stats.deltaPoints,
        ciLowPoints: stats.ciLowPoints,
        ciHighPoints: stats.ciHighPoints,
        sharedTasks: sharedTaskNames.length,
      });
    }
  }

  return {
    status: 'ready',
    suite: agreedSuite,
    suiteDigest: agreedDigest,
    selectedMeasurementIds: selectedIds,
    sharedTaskNames,
    excludedTasks,
    taskMatrix,
    armResults,
    acrossRuns,
    hasDriftCheck: acrossRuns.some((r) => r.isDriftCheck),
  };
}
