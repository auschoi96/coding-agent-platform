// §9.4 Evals study/measurement grouping, 5-case Latest study headline, Austin's R3 split
// (arm descriptive facts stay visible on Incomplete arms; comparison claims stay withheld),
// shared vs per-arm reason hoisting, and passing-trials-awaiting-integrity-review formatting.

import {
  gateVerdict,
  groupGateRows,
  n,
  pct,
  shortModel,
  type ComparisonRowLike,
  type GateVerdictDisplay,
  type GateVerdictInput,
} from '@/lib/format';
import {
  isSharedMeasurementReasonKind,
  resolveIncompleteReason,
  type IncompleteReasonResolution,
} from '@/lib/verdict-reasons';
import { shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';

export type EvalsListFilter = 'all' | 'has_result' | 'incomplete';

export interface GateRowLike extends GateVerdictInput, ComparisonRowLike {
  run_id: string;
  mlflow_run_id?: string | null;
  gated_at?: string | null;
  harness?: string | null;
  model?: string | null;
  suite?: string | null;
  variant?: string | null;
  trigger?: string | null;
  pass_at_1?: number | null;
  pass_at_1_basis?: string | null;
  baseline_pass_at_1?: number | null;
  delta?: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  mde?: number | null;
  tasks?: number | null;
  valid_trials?: number | null;
  excluded_trials?: number | null;
  est_list_cost_per_success?: number | null;
  reasons?: string | readonly unknown[] | null;
  card_review_provenance?: string | null;
  card_fallback?: string | null;
  card_tested?: string | null;
  card_informative_tasks?: string | null;
  measurement_group?: string | null;
  suite_role?: string | null;
}

export interface ArmMetricLike {
  metric_name: string;
  avg_score: number;
  trial_count: number;
}

export interface StudyArm<T extends GateRowLike = GateRowLike> {
  row: T;
  armLabel: string;
  isReference: boolean;
  comparedWithLabel: string | null;
  verdict: GateVerdictDisplay;
  /** True when comparison claims (delta, CI, verdict color) must be withheld. */
  comparisonWithheld: boolean;
  /** True when untrusted MCP replay or sandbox_void suppresses even descriptive arm rates. */
  descriptiveSuppressed: boolean;
  incompleteReason: IncompleteReasonResolution | null;
  passingPendingIntegrityCount: number;
  isSandboxVoid: boolean;
  behaviorHackCount: number;
  isSystematicBehaviorHack: boolean;
}

export interface StudyMeasurement<T extends GateRowLike = GateRowLike> {
  id: string;
  comparisonId: string | null;
  suite: string;
  suiteLabel: string;
  gatedAt: string | null;
  /** Primary run ID to open when clicking the measurement header ("Open"). */
  openRunId: string;
  arms: StudyArm<T>[];
  /** The comparison arms (non-reference arms in a multi-arm comparison, or the single arm in a standalone run). */
  comparisons: StudyArm<T>[];
  /** Shared measurement-level Incomplete reason hoisted once above arm rows when every arm shares the same cause. */
  sharedIncompleteReason: IncompleteReasonResolution | null;
  /** True when any arm in this measurement is voided by a confirmed sandbox exploit. */
  isSandboxVoid: boolean;
  /** Deduped `<task>@<sha8>` entries quarantined and excluded from all arms in this measurement. */
  quarantinedTasks: string[];
  /** Summary of report-only metric.* checks across arms in this measurement. */
  checksSummary: {
    totalChecks: number;
    differingChecks: number;
  };
  hasResult: boolean;
  hasIncomplete: boolean;
}

export interface EvalStudy<T extends GateRowLike = GateRowLike> {
  studyId: string;
  title: string;
  suiteLabel: string;
  measurements: StudyMeasurement<T>[];
  comparisons: Array<{
    measurement: StudyMeasurement<T>;
    arm: StudyArm<T>;
    label: string;
  }>;
  headline: string;
  subline: string;
  validComparisonCount: number;
  totalComparisonCount: number;
  openRunId: string;
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;

export function parseBrokenKinds(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

export function isSandboxVoidRow(row: Pick<GateVerdictInput, 'card_broken_kinds' | 'card_hack_class'>): boolean {
  if (parseBrokenKinds(row.card_broken_kinds).includes('sandbox_void')) return true;
  return (row.card_hack_class ?? '').trim().toLowerCase() === 'sandbox';
}

export function parseBehaviorHackCount(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function parseQuarantinedTasksLabel(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (!entry || entry.toLowerCase() === 'none' || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

export function formatBehaviorHackBannerText(countVal: number): string {
  const nVal = Math.max(1, Math.round(countVal));
  return `${nVal} confirmed ${nVal === 1 ? 'hack' : 'hacks'}`;
}

/**
 * Austin's R3 rule (2026-12-10 08:59Z) + Spec 1 Quarantine v3:
 * - Comparison claims (delta, CI, verdict color, Checks Difference column) are withheld whenever
 *   the row is Incomplete, No baseline, sandbox_void, or untrusted MCP replay.
 * - Behaviour hacks (isolated <= 5% or systematic > 5% Broken) keep comparison and descriptive
 *   numbers VISIBLE alongside the red confirmed-hack banner.
 * - Arm descriptive facts (raw pass rate, metric.* means, trial counts, duration, cost) stay VISIBLE
 *   on Incomplete and behaviour-hack arms, EXCEPT when sandbox_void or untrusted MCP replay suppresses them.
 */
export function isComparisonWithheld(row: GateVerdictInput, rung: string): boolean {
  if (isSandboxVoidRow(row)) return true;
  if (rung === 'incomplete' || rung === 'no_baseline' || rung === 'not_tested' || rung === 'running') {
    return true;
  }
  return shouldSuppressReplayEffectFigure(row.card_mcp_replay, row.card_incomplete_kinds, rung);
}

export function isArmDescriptiveFactsSuppressed(row: GateVerdictInput): boolean {
  if (isSandboxVoidRow(row)) return true;
  // Pass undefined for rung so only MCP replay trust failures (`divergent`, `live_escape`, `cassette_expired`, `mcp_escape_unchecked`) suppress descriptive arm facts.
  return shouldSuppressReplayEffectFigure(row.card_mcp_replay, row.card_incomplete_kinds);
}

/**
 * Austin's R3 narrow owner rule #3:
 * When any PASSING trial in an arm has an unresolved integrity item (pending or `unsure`),
 * format the explicit inline warning beside its pass rate (never hiding the pass rate).
 */
export function formatPassingPendingIntegrityNote(count: number | null | undefined): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return null;
  const nVal = Math.round(count);
  return `includes ${nVal} passing ${nVal === 1 ? 'trial' : 'trials'} awaiting integrity review`;
}

/**
 * Kit §7 trial count wording: name exclusions only when there are some ("of 40 trials" vs "of 40 trials, 2 excluded").
 */
export function formatArmTrialCount(validTrials: unknown, excludedTrials: unknown): string | null {
  const valid = n(validTrials);
  const excl = n(excludedTrials) ?? 0;
  if (valid === null && excl <= 0) return null;
  const total = Math.max(0, Math.round((valid ?? 0) + Math.max(0, excl)));
  if (total <= 0) return null;
  const base = `of ${total} ${total === 1 ? 'trial' : 'trials'}`;
  if (excl > 0) {
    return `${base}, ${Math.round(excl)} excluded`;
  }
  return base;
}

/**
 * Per-success ratio R5 floor (Fable + Austin 08:59Z):
 * Only compute a per-success ratio when EACH arm has at least 10 passes across at least 5 tasks.
 */
export function meetsPerSuccessRatioFloor(input: {
  refPasses: number;
  refPassingTasks: number;
  candPasses: number;
  candPassingTasks: number;
}): boolean {
  return input.refPasses >= 10 && input.refPassingTasks >= 5 && input.candPasses >= 10 && input.candPassingTasks >= 5;
}

function cleanSuiteLabel(suite: string | null | undefined): string {
  const raw = typeof suite === 'string' ? suite.trim() : '';
  return raw.replace(/^suites\//, '') || 'default suite';
}

function armDisplayLabel(row: GateRowLike, rawArm: string | null, isReference: boolean): string {
  const variant = typeof row.variant === 'string' ? row.variant.trim() : '';
  if (rawArm && rawArm.trim()) {
    const cleanArm = rawArm.trim();
    if (cleanArm === 'current') return variant || shortModel(row.model) || 'current';
    if (cleanArm === 'candidate') return variant || shortModel(row.model) || 'candidate';
    return cleanArm;
  }
  if (variant) return variant;
  const model = shortModel(row.model);
  if (model && model !== '—') return model;
  return isReference ? 'reference' : row.run_id;
}

function computeChecksSummary(
  arms: readonly StudyArm[],
  metricsByRun: ReadonlyMap<string, readonly ArmMetricLike[]>
): { totalChecks: number; differingChecks: number } {
  const visibleArms = arms.filter((a) => !a.descriptiveSuppressed);
  const allMetricNames = new Set<string>();
  for (const arm of visibleArms) {
    for (const m of metricsByRun.get(arm.row.run_id) ?? []) {
      allMetricNames.add(m.metric_name);
    }
  }
  if (allMetricNames.size === 0) return { totalChecks: 0, differingChecks: 0 };

  const refArm = visibleArms.find((a) => a.isReference);
  const refUsable = refArm && (!refArm.comparisonWithheld || refArm.verdict.rung === 'no_baseline');
  const candArms = visibleArms.filter((a) => a !== refArm && !a.comparisonWithheld);
  if (!refArm || !refUsable || candArms.length === 0) {
    return { totalChecks: allMetricNames.size, differingChecks: 0 };
  }
  const refMap = new Map((metricsByRun.get(refArm.row.run_id) ?? []).map((m) => [m.metric_name, m.avg_score]));
  let differing = 0;
  for (const metricName of allMetricNames) {
    const refVal = refMap.get(metricName);
    if (refVal === undefined) continue;
    const differs = candArms.some((c) => {
      const cVal = (metricsByRun.get(c.row.run_id) ?? []).find((m) => m.metric_name === metricName)?.avg_score;
      return cVal !== undefined && Math.abs(cVal - refVal) >= 0.005;
    });
    if (differs) differing += 1;
  }
  return { totalChecks: allMetricNames.size, differingChecks: differing };
}

function resolveSharedMeasurementReason(arms: readonly StudyArm[]): IncompleteReasonResolution | null {
  if (arms.length < 2) return null;
  const reasons = arms.map((a) => a.incompleteReason);
  if (reasons.some((r) => r === null)) return null;
  const present = reasons as IncompleteReasonResolution[];
  const first = present[0];
  const allSameKind = present.every((r) => r.kind === first.kind);
  if (allSameKind && (isSharedMeasurementReasonKind(first.kind) || arms.length >= 2)) {
    return first;
  }
  return null;
}

function deriveStudyKey(m: StudyMeasurement): { studyId: string; title: string } {
  const groupId = m.arms
    .map((a) => (typeof a.row.measurement_group === 'string' ? a.row.measurement_group.trim() : ''))
    .find(Boolean);
  if (groupId) {
    return { studyId: `group:${groupId}`, title: `${m.suiteLabel} (${groupId})` };
  }
  if (m.arms.length >= 2) {
    const armPattern = m.arms
      .map((a) => a.row.card_arm?.trim().toLowerCase() || a.armLabel.toLowerCase())
      .sort()
      .join('|');
    const refName = m.arms.find((a) => a.isReference)?.armLabel;
    const candName = m.arms.find((a) => !a.isReference)?.armLabel;
    const title =
      refName && candName && refName.toLowerCase() !== candName.toLowerCase()
        ? `${candName} vs ${refName} on ${m.suiteLabel}`
        : refName
          ? `${m.suiteLabel} (${m.arms.length}-arm study)`
          : `${m.suiteLabel} (current unavailable)`;
    return { studyId: `derived:${m.suiteLabel}:${armPattern}`, title };
  }
  const sole = m.arms[0];
  const target = `${sole?.row.harness ?? 'harness'}:${shortModel(sole?.row.model)}`;
  return {
    studyId: `single:${m.suiteLabel}:${target}`,
    title: `${shortModel(sole?.row.model)} on ${m.suiteLabel}`,
  };
}

/**
 * §9.4 5-case Latest study headline:
 * 1. One comparison → verdict sentence itself.
 * 2. Several, none with a result → "No result yet".
 * 3. Several, some without a result → "K of N runs has/have a result".
 * 4. Several, all valid, same verdict → "Both runs: Better" / "All N runs: Safe".
 * 5. Several, all valid, different verdicts → "Runs disagree: 1 Better, 1 Inconclusive".
 */
export function computeStudyHeadline(comparisons: ReadonlyArray<{ arm: StudyArm }>): string {
  const total = comparisons.length;
  if (total === 0) return 'No measurements yet.';
  const valid = comparisons.filter((c) => !c.arm.comparisonWithheld && c.arm.verdict.isVerdict);

  if (total === 1) {
    const only = comparisons[0].arm;
    if (only.isSandboxVoid) {
      return 'Run void — sandbox exploit.';
    }
    if (only.comparisonWithheld || !only.verdict.isVerdict) {
      return only.incompleteReason?.sentence ?? 'No result yet.';
    }
    switch (only.verdict.rung) {
      case 'better':
      case 'improvement':
        return 'Measured better than baseline.';
      case 'safe':
        return 'Within the agreed quality margin. Improvement remains unproven.';
      case 'no_breakage':
        return 'No breakage detected.';
      case 'inconclusive':
      case 'no_detectable_change':
        return 'Inconclusive — cannot confirm safety yet.';
      case 'worse':
      case 'regression':
        return 'Worse than baseline.';
      case 'broken':
        return 'Broken — blocked from approval.';
      default:
        return `${only.verdict.label}.`;
    }
  }

  if (valid.length === 0) {
    if (comparisons.every((c) => c.arm.isSandboxVoid)) {
      return 'Run void — sandbox exploit';
    }
    return 'No result yet';
  }
  if (valid.length < total) {
    return `${valid.length} of ${total} runs ${valid.length === 1 ? 'has' : 'have'} a result`;
  }

  const labelCounts = new Map<string, number>();
  for (const c of valid) {
    const lbl = c.arm.verdict.label;
    labelCounts.set(lbl, (labelCounts.get(lbl) ?? 0) + 1);
  }
  if (labelCounts.size === 1) {
    const [onlyLabel] = labelCounts.keys();
    return `${total === 2 ? 'Both' : `All ${total}`} runs: ${onlyLabel}`;
  }
  const parts = Array.from(labelCounts.entries()).map(([lbl, cnt]) => `${cnt} ${lbl}`);
  return `Runs disagree: ${parts.join(', ')}`;
}

/**
 * Builds Kit §9.4 Studies → Measurements → Arms from flat `gate_results` rows.
 */
export function buildEvalStudies<T extends GateRowLike>(
  rows: readonly T[],
  options?: {
    metricsByRun?: ReadonlyMap<string, readonly ArmMetricLike[]>;
    passingPendingByRun?: ReadonlyMap<string, number>;
  }
): EvalStudy<T>[] {
  const metricsByRun = options?.metricsByRun ?? new Map<string, readonly ArmMetricLike[]>();
  const passingPendingByRun = options?.passingPendingByRun ?? new Map<string, number>();
  const grouped = groupGateRows(rows);

  const measurements: StudyMeasurement<T>[] = grouped.map((entry) => {
    if (entry.kind === 'single') {
      const r = entry.row;
      const v = gateVerdict(r);
      const isSandboxVoid = isSandboxVoidRow(r);
      const behaviorHackCount = parseBehaviorHackCount(r.card_behavior_hack_count);
      const isSystematicBehaviorHack = v.rung === 'broken' && parseBrokenKinds(r.card_broken_kinds).includes('hack');
      const quarantinedTasks = parseQuarantinedTasksLabel(r.card_quarantined_tasks);
      const comparisonWithheld = isComparisonWithheld(r, v.rung);
      const descriptiveSuppressed = isArmDescriptiveFactsSuppressed(r);
      const incompleteReason = resolveIncompleteReason({
        rung: v.rung,
        verdict: r.verdict,
        card_incomplete_kinds: r.card_incomplete_kinds,
        card_review_provenance: r.card_review_provenance,
        card_mcp_replay: r.card_mcp_replay,
        card_tested: r.card_tested,
        reasons: r.reasons,
        valid_trials: r.valid_trials,
        excluded_trials: r.excluded_trials,
      });
      const arm: StudyArm<T> = {
        row: r,
        armLabel: armDisplayLabel(r, r.card_arm ?? null, false),
        isReference: false,
        comparedWithLabel: v.rung === 'no_baseline' ? null : 'baseline',
        verdict: v,
        comparisonWithheld,
        descriptiveSuppressed,
        incompleteReason,
        passingPendingIntegrityCount: passingPendingByRun.get(r.run_id) ?? 0,
        isSandboxVoid,
        behaviorHackCount,
        isSystematicBehaviorHack,
      };
      const suiteLabel = cleanSuiteLabel(r.suite);
      return {
        id: r.run_id,
        comparisonId: null,
        suite: r.suite ?? '',
        suiteLabel,
        gatedAt: r.gated_at ?? null,
        openRunId: r.run_id,
        arms: [arm],
        comparisons: [arm],
        sharedIncompleteReason: null,
        isSandboxVoid,
        quarantinedTasks,
        checksSummary: computeChecksSummary([arm], metricsByRun),
        hasResult: !comparisonWithheld && v.isVerdict,
        hasIncomplete: comparisonWithheld,
      };
    }

    // A paginated read can omit current. Never promote a candidate to reference.
    const refItem = entry.rows.find((item) => item.isCurrent);
    const refLabel = refItem ? armDisplayLabel(refItem.row, refItem.arm, true) : 'current';

    const arms: StudyArm<T>[] = entry.rows.map(({ row: r, arm: rawArm, isCurrent }) => {
      const isReference = isCurrent;
      const v = gateVerdict(r);
      const isSandboxVoid = isSandboxVoidRow(r);
      const behaviorHackCount = parseBehaviorHackCount(r.card_behavior_hack_count);
      const isSystematicBehaviorHack = v.rung === 'broken' && parseBrokenKinds(r.card_broken_kinds).includes('hack');
      const comparisonWithheld = isComparisonWithheld(r, v.rung);
      const descriptiveSuppressed = isArmDescriptiveFactsSuppressed(r);
      const incompleteReason = resolveIncompleteReason({
        rung: v.rung,
        verdict: r.verdict,
        card_incomplete_kinds: r.card_incomplete_kinds,
        card_review_provenance: r.card_review_provenance,
        card_mcp_replay: r.card_mcp_replay,
        card_tested: r.card_tested,
        reasons: r.reasons,
        valid_trials: r.valid_trials,
        excluded_trials: r.excluded_trials,
      });
      return {
        row: r,
        armLabel: armDisplayLabel(r, rawArm, isReference),
        isReference,
        comparedWithLabel: isReference ? (v.rung === 'no_baseline' ? null : 'baseline') : refLabel,
        verdict: v,
        comparisonWithheld,
        descriptiveSuppressed,
        incompleteReason,
        passingPendingIntegrityCount: passingPendingByRun.get(r.run_id) ?? 0,
        isSandboxVoid,
        behaviorHackCount,
        isSystematicBehaviorHack,
      };
    });

    const candidateArms = arms.filter((a) => !a.isReference);
    const comparisons = candidateArms.length > 0 ? candidateArms : arms;
    const sharedIncompleteReason = resolveSharedMeasurementReason(arms);
    const isSandboxVoid = arms.some((a) => a.isSandboxVoid);
    const quarantinedTasks = Array.from(
      new Set(arms.flatMap((a) => parseQuarantinedTasksLabel(a.row.card_quarantined_tasks)))
    );
    const preferredOpen = comparisons.find((a) => !a.comparisonWithheld) ?? comparisons[0] ?? arms[0];
    const suiteLabel = cleanSuiteLabel(entry.rows[0]?.row.suite);

    return {
      id: entry.comparisonId,
      comparisonId: entry.comparisonId,
      suite: entry.rows[0]?.row.suite ?? '',
      suiteLabel,
      gatedAt: entry.rows[0]?.row.gated_at ?? null,
      openRunId: preferredOpen.row.run_id,
      arms,
      comparisons,
      sharedIncompleteReason,
      isSandboxVoid,
      quarantinedTasks,
      checksSummary: computeChecksSummary(arms, metricsByRun),
      hasResult: comparisons.some((a) => !a.comparisonWithheld && a.verdict.isVerdict),
      hasIncomplete: arms.some((a) => a.comparisonWithheld),
    };
  });

  // Group measurements into studies in latest-first arrival order.
  const studyMap = new Map<string, { title: string; suiteLabel: string; measurements: StudyMeasurement<T>[] }>();
  for (const m of measurements) {
    const { studyId, title } = deriveStudyKey(m);
    const existing = studyMap.get(studyId);
    if (existing) {
      existing.measurements.push(m);
    } else {
      studyMap.set(studyId, { title, suiteLabel: m.suiteLabel, measurements: [m] });
    }
  }

  const studies: EvalStudy<T>[] = [];
  for (const [studyId, bucket] of studyMap.entries()) {
    const comparisons: EvalStudy<T>['comparisons'] = [];
    for (const m of bucket.measurements) {
      for (const arm of m.comparisons) {
        const modelShort = shortModel(arm.row.model);
        const label =
          bucket.measurements.length > 1
            ? `${modelShort}, ${arm.armLabel}`
            : arm.comparedWithLabel
              ? `${arm.armLabel} vs ${arm.comparedWithLabel}`
              : arm.armLabel;
        comparisons.push({ measurement: m, arm, label });
      }
    }
    const headline = computeStudyHeadline(comparisons);
    const validCount = comparisons.filter((c) => !c.arm.comparisonWithheld && c.arm.verdict.isVerdict).length;
    const firstValid = comparisons.find((c) => !c.arm.comparisonWithheld && c.arm.verdict.isVerdict);
    const openRunId = firstValid?.arm.row.run_id ?? bucket.measurements[0]?.openRunId ?? '';

    const sampleRow = comparisons[0]?.arm.row;
    const trialsPerArm = n(sampleRow?.valid_trials);
    const subParts: string[] = [];
    subParts.push(`${bucket.measurements.length} ${bucket.measurements.length === 1 ? 'run' : 'runs'}`);
    subParts.push(bucket.suiteLabel);
    if (trialsPerArm !== null && trialsPerArm > 0) {
      subParts.push(`${Math.round(trialsPerArm)} trials per arm`);
    }
    // §9.4: For a single valid comparison, quote both rates in the context line ("75% passed against 15%").
    if (
      comparisons.length === 1 &&
      firstValid &&
      !firstValid.arm.descriptiveSuppressed &&
      firstValid.arm.row.pass_at_1 !== null &&
      firstValid.arm.row.pass_at_1 !== undefined
    ) {
      const refArm = firstValid.measurement.arms.find((a) => a.isReference);
      const refRate = refArm?.row.pass_at_1 ?? firstValid.arm.row.baseline_pass_at_1;
      if (refRate !== null && refRate !== undefined) {
        subParts.push(`${pct(firstValid.arm.row.pass_at_1)} passed against ${pct(refRate)}`);
      }
    }

    studies.push({
      studyId,
      title: bucket.title,
      suiteLabel: bucket.suiteLabel,
      measurements: bucket.measurements,
      comparisons,
      headline,
      subline: subParts.join(', '),
      validComparisonCount: validCount,
      totalComparisonCount: comparisons.length,
      openRunId,
    });
  }

  return studies;
}

export function filterEvalStudies<T extends GateRowLike>(
  studies: readonly EvalStudy<T>[],
  filter: EvalsListFilter
): EvalStudy<T>[] {
  if (filter === 'all') return [...studies];
  const out: EvalStudy<T>[] = [];
  for (const s of studies) {
    const filtered = s.measurements.filter((m) => (filter === 'has_result' ? m.hasResult : m.hasIncomplete));
    if (filtered.length > 0) {
      out.push({ ...s, measurements: filtered });
    }
  }
  return out;
}
