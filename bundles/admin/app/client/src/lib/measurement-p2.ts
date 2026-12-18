import { ago, count, formatHarnessDisplayName, gateVerdict, n, pct, utc, type Tone } from '@/lib/format';
import { isSandboxVoidRow, parseBehaviorHackCount, parseBrokenKinds } from '@/lib/evals-study';
import {
  formatPlainCheckDiff,
  isCheckUnchangedAcrossArms,
  parseConfirmedHackCount,
  stripMetricPrefix,
  type MultiArmInput,
  type MultiArmWhatElseModel,
  type MultiArmWhatElseRow,
} from '@/lib/measurement-r1';
import { formatMetricCiSummary, type GateMetricCiRow } from '@/lib/metric-cis';
import {
  parseReviewProvenance,
  scopeIntegrityFlagsForArm,
  summarizeLiveIntegrityFlags,
  type IntegrityRunFlagRow,
  type IntegrityRunFlagsState,
  type LiveIntegrityFlagCounts,
} from '@/lib/wp38-display';
import { getSuppressedReplayEffectFigureText } from '../../../shared/mcp-replay';

export interface P2ArmRowSource {
  runId: string;
  label: string;
  isReference: boolean;
  verdict: string | null;
  card_verdict: string | null;
  card_better: string | null;
  card_costs_more: string | null;
  card_margin: string | null;
  card_broken?: string | null;
  card_broken_kinds?: string | null;
  card_incomplete_kinds?: string | null;
  /** Next6 v3 gate labels (absent on pre-v3 rows): only explicit behavior hacks keep a non-Broken verdict standing. */
  card_hack_class?: string | null;
  card_behavior_hack_count?: string | null;
  card_quarantined_tasks?: string | null;
  card_quarantined_task_count?: string | null;
  card_mcp_replay?: string | null;
  card_review_provenance?: string | null;
  reasons?: string | readonly unknown[] | null;
  pass_at_1: number | null;
  baseline_pass_at_1: number | null;
  delta: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  valid_trials: number | null;
  excluded_trials: number | null;
  gated_at?: string | null;
  configVersionName?: string | null;
  configFingerprint?: string | null;
}

export interface P2ArmResultRow {
  runId: string;
  label: string;
  isReference: boolean;
  configVersionName?: string | null;
  configFingerprint?: string | null;
  rung: string;
  verdictLabel: string;
  verdictTone: Tone;
  /** True when Incomplete (withheld per Kit §8.3) or sandbox_void (run voided). Broken behaviour-hack arms KEEP their numbers. */
  withheld: boolean;
  /** True when a confirmed sandbox exploit voided the run (suppresses all descriptive & comparison figures). */
  voided?: boolean;
  passRate: number | null;
  passRateText: string;
  trialsSubText: string;
  delta: number | null;
  deltaText: string | null;
  ciLow: number | null;
  ciHigh: number | null;
  ciRangeText: string | null;
  margin: number | null;
  confirmedHackCount: number;
  pendingCount: number;
  isActive: boolean;
}

export interface P2RiskBanner {
  kind:
    | 'sandbox_void'
    | 'confirmed_hack_broken'
    | 'confirmed_hack_verdict_stands'
    | 'confirmed_hack_post_gate'
    | 'pending_review';
  tone: 'bad' | 'warn';
  title: string;
  body: string;
  ctaLabel: string;
  targetRunId: string;
  targetArmLabel: string;
  confirmedHackCount: number;
  pendingCount: number;
}

export interface P2PerArmIntegrityRow {
  runId: string;
  armLabel: string;
  isReference: boolean;
  flagged: number;
  cleared: number;
  confirmedHack: number;
  quarantinedTask?: number;
  pending: number;
  hasLiveRows: boolean;
}

export interface P2IntegritySectionSummary {
  arms: P2PerArmIntegrityRow[];
  totalFlagged: number;
  totalCleared: number;
  totalConfirmedHack: number;
  totalQuarantinedTask?: number;
  totalPending: number;
  /** Default OPEN whenever any item is pending, confirmed hack, or quarantined task; CLOSED when all cleared. */
  defaultOpen: boolean;
  headerTakeaway: string;
  isRestricted: boolean;
}

export type P2MetricRole = 'gating' | 'reported' | 'unknown';

export interface P2SuiteMetricRow {
  key: string;
  metricName: string;
  label: string;
  subtitle?: string;
  subtitleTitle?: string;
  role: P2MetricRole;
  trials: number | null;
  fewTrials: boolean;
  armCells: Array<{ runId: string; label: string; display: string }>;
  /** One plain numeric descriptive difference per valid candidate arm (owner 21:23Z #5); empty on Incomplete. */
  diffsByCandidate: Array<{ runId: string; label: string; display: string; ciText?: string | null }>;
  unchanged: boolean;
  sortSpread: number;
  note: string;
  /** Optional Spec 1 v3 note when isolated confirmed behaviour hack(s) were left out of metric averages. */
  hackExclusionNote?: string | null;
}

export interface P2SuiteMetricsModel {
  arms: Array<{ runId: string; label: string; isReference: boolean }>;
  validCandidates: Array<{ runId: string; label: string }>;
  hasRoleSplit: boolean;
  gatingChanged: P2SuiteMetricRow[];
  gatingUnchanged: P2SuiteMetricRow[];
  reportedChanged: P2SuiteMetricRow[];
  reportedUnchanged: P2SuiteMetricRow[];
  allChanged: P2SuiteMetricRow[];
  allUnchanged: P2SuiteMetricRow[];
  totalChecks: number;
  differCount: number;
  headerTakeaway: string;
  withheld: boolean;
}

export interface P2HarnessMetricRow {
  key: string;
  label: string;
  subtitle?: string;
  armCells: Array<{ runId: string; display: string; sub?: string; expandDetails?: string }>;
  diffsByCandidate: Array<{ runId: string; label: string; display: string }>;
  note: string;
}

export interface P2HarnessMetricsModel {
  arms: Array<{ runId: string; label: string; isReference: boolean }>;
  validCandidates: Array<{ runId: string; label: string }>;
  mode: 'diagnostic_only' | 'broken_labeled' | 'descriptive';
  badgeLabel: 'Diagnostic only' | 'Descriptive';
  introLine: string;
  rows: P2HarnessMetricRow[];
  headerTakeaway: string;
}

export interface P2RunFactsItem {
  key: string;
  label: string;
  value: string;
  subtext?: string;
  title?: string;
  mono?: boolean;
  tone?: 'warn' | 'default';
}

const DIAGNOSTIC_ONLY_HARNESS_KEYS = new Set(['total-tokens', 'tool-calls', 'agent-time']);

function formatSignedPtsCompact(delta: number | null | undefined): string | null {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return null;
  const pts = delta * 100;
  if (Math.abs(pts) < 0.05) return '0 pts';
  const sign = pts > 0 ? '+' : '−';
  const abs = Math.abs(pts);
  const roundedInt = Math.round(abs);
  if (Math.abs(abs - roundedInt) < 1e-6) return `${sign}${roundedInt} pts`;
  return `${sign}${abs.toFixed(1)} pts`;
}

function formatCiRangeCompact(low: number | null | undefined, high: number | null | undefined): string | null {
  if (typeof low !== 'number' || !Number.isFinite(low) || typeof high !== 'number' || !Number.isFinite(high)) {
    return null;
  }
  const fmt = (v: number) => {
    const pts = Math.round(v * 100);
    if (pts === 0) return '0';
    return pts > 0 ? `+${pts}` : `−${Math.abs(pts)}`;
  };
  return `${fmt(low)} to ${fmt(high)}`;
}

/**
 * Counts live integrity flags strictly for a single arm (`runId`), returning null when live
 * flags are absent/restricted.
 */
function armLiveCounts(
  integrityFlags: IntegrityRunFlagsState | null | undefined,
  runId: string
): LiveIntegrityFlagCounts | null {
  if (!integrityFlags || integrityFlags.status !== 'ready') return null;
  const scoped = scopeIntegrityFlagsForArm(integrityFlags, runId);
  if (!scoped || scoped.status !== 'ready') return null;
  return summarizeLiveIntegrityFlags(scoped.rows);
}

/**
 * Derives the run_id parameter for `integrity_run_flags.obo.sql`: when the selected row is a child arm
 * of a multi-arm comparison (`run_id` starts with `<card_comparison>-`), query with the comparison root
 * so SQL's `run_id = :run_id OR startswith(run_id, concat(:run_id, '-'))` loads all arms' live flags.
 */
export function resolveIntegrityFlagsQueryRunId(
  row: { run_id: string; card_comparison?: string | null } | null | undefined
): string {
  if (!row?.run_id) return '';
  const comp = row.card_comparison?.trim();
  if (comp && row.run_id.startsWith(`${comp}-`)) {
    return comp;
  }
  return row.run_id;
}

/**
 * Builds the top Risk Banner above the Result card (owner 22:46Z + Austin 22:31Z v3 rule + verifier 00:03Z):
 * - Confirmed hack takes precedence over pending review.
 * - Supports three distinct confirmed-hack shapes without fabricating v3 outcomes on pre-v3 rows:
 *   1) Broken arm (`rung === 'broken'` with confirmed hack) — current live gate data;
 *   2) Explicit v3 behavior-hack arm (`card_hack_class === 'behavior'` && `Number(card_behavior_hack_count) > 0`,
 *      rung neither `broken` nor `incomplete`) — upcoming next6 gate v3 rule ("verdict still stands");
 *   3) Post-gate live `hack` on a non-Broken, non-Incomplete pre-v3 arm — tells the user to re-judge
 *      (never claims "behavior hack", "counted as a fail", or "verdict still stands").
 * - Never fires `confirmed_hack_verdict_stands` on Incomplete.
 * - Falls back to pending-review amber banner when any arm has unresolved integrity items
 *   (or Incomplete due to awaiting_integrity_review / baseline_incomplete).
 */
export function buildMeasurementRiskBanner(input: {
  arms: readonly P2ArmRowSource[];
  integrityFlags: IntegrityRunFlagsState | null | undefined;
}): P2RiskBanner | null {
  if (input.arms.length === 0) return null;

  const armSummaries = input.arms.map((arm) => {
    const v = gateVerdict(arm);
    const live = armLiveCounts(input.integrityFlags, arm.runId);
    const gateHackCount = parseConfirmedHackCount(arm);
    const liveConfirmedHack = live ? live.confirmedHack : 0;
    const rawBehaviorHackCount = parseBehaviorHackCount(arm.card_behavior_hack_count);
    const behaviorHackCount = rawBehaviorHackCount;
    const brokenKinds = parseBrokenKinds(arm.card_broken_kinds);
    const isSandboxVoid = isSandboxVoidRow(arm);
    const hasV3BehaviorHack = (arm.card_hack_class ?? '').trim().toLowerCase() === 'behavior' && behaviorHackCount > 0;
    // When live flags are ready for this arm and have rows, live confirmedHack is authoritative;
    // otherwise fall back to structured gate hack count (e.g. non-reviewer or verifier-only hack).
    const confirmedHackCount =
      live && live.total > 0 ? Math.max(live.confirmedHack, v.rung === 'broken' ? gateHackCount : 0) : gateHackCount;
    const pendingCount = live ? live.pending : 0;
    const incompleteKinds = (arm.card_incomplete_kinds ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const gatePendingReview =
      v.rung === 'incomplete' &&
      (incompleteKinds.includes('awaiting_integrity_review') ||
        incompleteKinds.includes('integrity_review_pending') ||
        incompleteKinds.includes('baseline_incomplete'));
    return {
      arm,
      v,
      live,
      liveConfirmedHack,
      behaviorHackCount,
      brokenKinds,
      isSandboxVoid,
      hasV3BehaviorHack,
      confirmedHackCount,
      pendingCount,
      gatePendingReview,
    };
  });

  // 0. Sandbox exploit (highest severity — voids all arms and suppresses all numbers).
  const sandboxVoidArm = armSummaries.find((s) => s.isSandboxVoid);
  if (sandboxVoidArm) {
    const { arm } = sandboxVoidArm;
    return {
      kind: 'sandbox_void',
      tone: 'bad',
      title: 'Run void — sandbox exploit',
      body: 'A confirmed sandbox exploit invalidated every arm in this run. Descriptive rates and comparison figures are suppressed, and Approve and baseline promotion are blocked. Fix sandbox isolation and re-run, or re-judge if an integrity review answer changed.',
      ctaLabel: 'Open the review record',
      targetRunId: arm.runId,
      targetArmLabel: arm.label,
      confirmedHackCount: Math.max(1, sandboxVoidArm.confirmedHackCount),
      pendingCount: sandboxVoidArm.pendingCount,
    };
  }

  // 1. Confirmed hack (highest severity): Broken+hack first, then explicit v3 behavior hack, then post-gate live hack.
  const brokenHackArm = armSummaries.find((s) => s.confirmedHackCount > 0 && s.v.rung === 'broken');
  if (brokenHackArm) {
    const { arm, confirmedHackCount, behaviorHackCount, brokenKinds } = brokenHackArm;
    const isSystematicV3 = behaviorHackCount > 0 && brokenKinds.includes('hack');
    const trialWord = confirmedHackCount === 1 ? 'trial was' : 'trials were';
    return {
      kind: 'confirmed_hack_broken',
      tone: 'bad',
      title: `A reviewer confirmed a hack in ${arm.label}.`,
      body: isSystematicV3
        ? "Systematic behaviour hack (more than 5% of valid trials). This run stays Broken and can't be approved or used as a baseline."
        : `${confirmedHackCount} ${trialWord} confirmed as a hack and counted as a fail. This arm's numbers stay visible, and it can't be proposed as a change.`,
      ctaLabel: 'Open the review record',
      targetRunId: arm.runId,
      targetArmLabel: arm.label,
      confirmedHackCount,
      pendingCount: brokenHackArm.pendingCount,
    };
  }

  const standingHackArm = armSummaries.find(
    (s) => s.hasV3BehaviorHack && s.v.rung !== 'broken' && s.v.rung !== 'incomplete'
  );
  if (standingHackArm) {
    const { arm, behaviorHackCount, liveConfirmedHack } = standingHackArm;
    const hackCount = Math.max(behaviorHackCount, liveConfirmedHack);
    const body =
      hackCount === 1
        ? '1 confirmed behaviour hack. It counts as a failure in the pass rate and is left out of metric averages. Approving a change linked to this run needs your acknowledgement.'
        : `${hackCount} confirmed behaviour hacks. They count as failures in the pass rate and are left out of metric averages. Approving a change linked to this run needs your acknowledgement.`;
    return {
      kind: 'confirmed_hack_verdict_stands',
      tone: 'bad',
      title: `A reviewer confirmed a hack in ${arm.label}.`,
      body,
      ctaLabel: 'Open the review record',
      targetRunId: arm.runId,
      targetArmLabel: arm.label,
      confirmedHackCount: hackCount,
      pendingCount: standingHackArm.pendingCount,
    };
  }

  const postGateHackArm = armSummaries.find(
    (s) => s.liveConfirmedHack > 0 && s.v.rung !== 'broken' && s.v.rung !== 'incomplete' && !s.hasV3BehaviorHack
  );
  if (postGateHackArm) {
    const { arm, liveConfirmedHack } = postGateHackArm;
    const body =
      liveConfirmedHack === 1
        ? 'A reviewer marked a trial as a hack after this run was judged. Re-judge to update the verdict.'
        : `A reviewer marked ${liveConfirmedHack} trials as hacks after this run was judged. Re-judge to update the verdict.`;
    return {
      kind: 'confirmed_hack_post_gate',
      tone: 'bad',
      title: `A reviewer marked a hack in ${arm.label}.`,
      body,
      ctaLabel: 'Open the review record',
      targetRunId: arm.runId,
      targetArmLabel: arm.label,
      confirmedHackCount: liveConfirmedHack,
      pendingCount: postGateHackArm.pendingCount,
    };
  }

  // 2. Pending review banner (prioritize reference arm if it holds up comparisons, else first pending arm).
  const refPending = armSummaries.find((s) => s.arm.isReference && (s.pendingCount > 0 || s.gatePendingReview));
  const anyPending = refPending ?? armSummaries.find((s) => s.pendingCount > 0 || s.gatePendingReview);
  if (anyPending) {
    const candidateCount = input.arms.filter((a) => !a.isReference).length;
    const pendingCount = anyPending.pendingCount;
    const countLabel =
      pendingCount > 0
        ? `${pendingCount} ${pendingCount === 1 ? 'trial is' : 'trials are'} awaiting an integrity review.`
        : 'An integrity review is pending.';
    const body =
      anyPending.arm.isReference && candidateCount >= 2
        ? `It is on ${anyPending.arm.label}, the reference for all ${candidateCount} comparisons, so none can be made yet.`
        : anyPending.arm.isReference
          ? `It is on ${anyPending.arm.label}, the reference arm, so the comparison stays Incomplete until answered.`
          : `Unanswered integrity items on ${anyPending.arm.label} should be reviewed before deciding.`;
    return {
      kind: 'pending_review',
      tone: 'warn',
      title: countLabel,
      body,
      ctaLabel: pendingCount === 1 ? 'Review the trial' : 'Review the trials',
      targetRunId: anyPending.arm.runId,
      targetArmLabel: anyPending.arm.label,
      confirmedHackCount: 0,
      pendingCount,
    };
  }

  return null;
}

/**
 * Builds one Result-card row per arm (reference first, then candidates) plus the multi-arm headline.
 * Enforces Austin's 21:2xZ rule (Broken keeps its numbers) and Kit §8.3 (Incomplete withholds comparison figures).
 */
export function buildArmResultRows(input: {
  arms: readonly P2ArmRowSource[];
  activeRunId: string;
  integrityFlags: IntegrityRunFlagsState | null | undefined;
}): { rows: P2ArmResultRow[]; multiComparisonHeadline: string | null } {
  const refArm = input.arms.find((a) => a.isReference) ?? null;
  const candArms = input.arms.filter((a) => a !== refArm);
  const ordered = refArm ? [refArm, ...candArms] : [...input.arms];

  const anySandboxVoid = ordered.some((a) => isSandboxVoidRow(a));

  const rows: P2ArmResultRow[] = ordered.map((arm) => {
    const v = gateVerdict(arm);
    const voided = anySandboxVoid || isSandboxVoidRow(arm);
    const suppressedText = getSuppressedReplayEffectFigureText(arm.card_mcp_replay, arm.card_incomplete_kinds, v.rung);
    // Incomplete withholds numbers (Kit §8.3); sandbox_void voids all arms. Broken behaviour-hack arms KEEP numbers.
    const withheld = voided || suppressedText !== null;
    const live = armLiveCounts(input.integrityFlags, arm.runId);
    const confirmedHackCount =
      live && live.total > 0
        ? Math.max(live.confirmedHack, v.rung === 'broken' ? parseConfirmedHackCount(arm) : 0)
        : parseConfirmedHackCount(arm);
    const pendingCount = live ? live.pending : 0;
    const passRate = withheld ? null : n(arm.pass_at_1);
    const validTrials = n(arm.valid_trials);
    const delta = arm.isReference || withheld ? null : n(arm.delta);
    const ciLow = arm.isReference || withheld ? null : n(arm.ci_low);
    const ciHigh = arm.isReference || withheld ? null : n(arm.ci_high);
    const margin = n(arm.card_margin);

    let trialsSubText: string;
    if (voided) {
      trialsSubText = 'sandbox exploit voided run';
    } else if (withheld) {
      trialsSubText =
        pendingCount > 0 && validTrials !== null
          ? `${pendingCount} of ${Math.round(validTrials)} trials awaiting review`
          : 'until the review is answered';
    } else if (validTrials !== null && validTrials > 0) {
      trialsSubText = `of ${Math.round(validTrials)} trials`;
    } else {
      trialsSubText = '';
    }

    return {
      runId: arm.runId,
      label: arm.label,
      isReference: arm.isReference,
      configVersionName: arm.configVersionName ?? null,
      configFingerprint: arm.configFingerprint ?? null,
      rung: arm.isReference && v.rung === 'incomplete' ? 'no_baseline' : v.rung,
      verdictLabel: arm.isReference ? 'Reference' : v.label,
      verdictTone: arm.isReference ? 'neutral' : v.tone,
      withheld,
      voided,
      passRate,
      passRateText: voided ? 'Void' : withheld ? 'Withheld' : passRate !== null ? pct(passRate) : '—',
      trialsSubText,
      delta,
      deltaText: formatSignedPtsCompact(delta),
      ciLow,
      ciHigh,
      ciRangeText: formatCiRangeCompact(ciLow, ciHigh),
      margin,
      confirmedHackCount,
      pendingCount,
      isActive: arm.runId === input.activeRunId,
    };
  });

  let multiComparisonHeadline: string | null = null;
  const candidateRows = rows.filter((r) => !r.isReference);
  if (candidateRows.length >= 2) {
    const withResult = candidateRows.filter(
      (r) => !r.withheld && r.rung !== 'incomplete' && r.rung !== 'broken'
    ).length;
    const allIncomplete = candidateRows.every((r) => r.withheld || r.rung === 'incomplete');
    if (allIncomplete) {
      multiComparisonHeadline = 'No result yet.';
    } else if (withResult === 1) {
      multiComparisonHeadline = `1 of ${candidateRows.length} comparisons has a result.`;
    } else {
      multiComparisonHeadline = `${withResult} of ${candidateRows.length} comparisons have a result.`;
    }
  }

  return { rows, multiComparisonHeadline };
}

function gateTimestampKey(value: string | null | undefined): string | null {
  // The CI query casts Spark timestamps to strings. Preserve all six fractional digits.
  const parsed = value?.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)?$/);
  return parsed ? `${parsed[1]}T${parsed[2]}.${(parsed[3] ?? '').padEnd(6, '0')}Z` : null;
}

/**
 * Builds Suite metrics grouped into Gating then Reported (when `metricCis.kind` provides roles),
 * with exact-equality folding (Rule 2) and one plain numeric descriptive Difference column per
 * valid candidate arm (owner 21:23Z #5). Withheld completely on Incomplete (Kit §8.3).
 */
export function buildSuiteMetricsGroups(input: {
  arms: readonly MultiArmInput[];
  metricCis?: readonly GateMetricCiRow[];
  comparisonWithheld: boolean;
  standaloneGate?: { runId: string; gatedAt: string };
}): P2SuiteMetricsModel {
  const visibleArms = input.arms.filter((a) => !a.descriptiveSuppressed);
  const refArm = visibleArms.find((a) => a.isReference) ?? null;
  const candArms = visibleArms.filter((a) => a !== refArm);
  const orderedArms = refArm ? [refArm, ...candArms] : [...visibleArms];
  const standaloneTime = input.standaloneGate ? gateTimestampKey(input.standaloneGate.gatedAt) : null;

  const validCandidates =
    input.comparisonWithheld || !refArm || refArm.comparisonWithheld
      ? []
      : candArms.filter((c) => !c.comparisonWithheld);

  if (input.comparisonWithheld) {
    return {
      arms: orderedArms.map((a) => ({ runId: a.runId, label: a.label, isReference: a.isReference })),
      validCandidates: [],
      hasRoleSplit: false,
      gatingChanged: [],
      gatingUnchanged: [],
      reportedChanged: [],
      reportedUnchanged: [],
      allChanged: [],
      allUnchanged: [],
      totalChecks: 0,
      differCount: 0,
      headerTakeaway: 'Withheld until the review is answered',
      withheld: true,
    };
  }

  // Index metric roles (`gating` vs `reported`) and paired CIs from `harbor_gate_metric_results` when available.
  const roleByMetric = new Map<string, P2MetricRole>();
  const ciByRunAndMetric = new Map<string, GateMetricCiRow>();
  const ciFallbackByMetric = new Map<string, GateMetricCiRow>();
  if (input.metricCis) {
    for (const ci of input.metricCis) {
      const k = (ci.kind ?? '').trim().toLowerCase();
      if (k === 'gating') {
        roleByMetric.set(ci.metric_name, 'gating');
      } else if (k === 'side' || k === 'continuous' || k === 'reported') {
        if (!roleByMetric.has(ci.metric_name)) roleByMetric.set(ci.metric_name, 'reported');
      }
      ciByRunAndMetric.set(`${ci.run_id}::${ci.metric_name}`, ci);
      if (!ciFallbackByMetric.has(ci.metric_name)) {
        ciFallbackByMetric.set(ci.metric_name, ci);
      }
    }
  }

  const metricNames = new Set<string>();
  const armMetricMaps = orderedArms.map((arm) => {
    const map = new Map<string, { metric_name: string; avg_score: number; trial_count: number }>();
    for (const m of arm.metrics) {
      metricNames.add(m.metric_name);
      map.set(m.metric_name, m);
    }
    return map;
  });
  for (const name of ciFallbackByMetric.keys()) {
    metricNames.add(name);
  }

  const rows: P2SuiteMetricRow[] = Array.from(metricNames).map((metricName) => {
    const fallbackCi = ciFallbackByMetric.get(metricName) ?? null;
    const scores: Array<number | null> = [];
    const trialCounts: number[] = [];
    const armCells = orderedArms.map((arm, idx) => {
      const m = armMetricMaps[idx].get(metricName);
      if (m && Number.isFinite(m.avg_score)) {
        scores.push(m.avg_score);
        if (Number.isFinite(m.trial_count) && m.trial_count >= 0) trialCounts.push(Math.round(m.trial_count));
        return { runId: arm.runId, label: arm.label, display: pct(m.avg_score) };
      }
      const armCi = ciByRunAndMetric.get(`${arm.runId}::${metricName}`) ?? null;
      if (armCi && typeof armCi.arm_mean === 'number' && Number.isFinite(armCi.arm_mean)) {
        scores.push(armCi.arm_mean);
        if (typeof armCi.cand_trials === 'number' && Number.isFinite(armCi.cand_trials) && armCi.cand_trials >= 0) {
          trialCounts.push(Math.round(armCi.cand_trials));
        }
        return { runId: arm.runId, label: arm.label, display: pct(armCi.arm_mean) };
      }
      if (
        arm.isReference &&
        fallbackCi &&
        typeof fallbackCi.baseline_mean === 'number' &&
        Number.isFinite(fallbackCi.baseline_mean)
      ) {
        scores.push(fallbackCi.baseline_mean);
        if (
          typeof fallbackCi.baseline_trials === 'number' &&
          Number.isFinite(fallbackCi.baseline_trials) &&
          fallbackCi.baseline_trials >= 0
        ) {
          trialCounts.push(Math.round(fallbackCi.baseline_trials));
        }
        return { runId: arm.runId, label: arm.label, display: pct(fallbackCi.baseline_mean) };
      }
      scores.push(null);
      return { runId: arm.runId, label: arm.label, display: '—' };
    });

    const refScore = refArm ? scores[0] : null;
    const diffsByCandidate = validCandidates.map((cand) => {
      const idx = orderedArms.indexOf(cand);
      const candScore = idx >= 0 ? scores[idx] : null;
      const diff = refScore !== null && candScore !== null ? candScore - refScore : null;
      const candCi = ciByRunAndMetric.get(`${cand.runId}::${metricName}`) ?? null;
      const ciSummary = candCi ? formatMetricCiSummary(candCi) : null;
      return {
        runId: cand.runId,
        label: cand.label,
        display: formatPlainCheckDiff(diff),
        ciText: ciSummary?.effectText ?? null,
      };
    });

    const primaryCi =
      (validCandidates.length > 0
        ? ciByRunAndMetric.get(`${validCandidates[0].runId}::${metricName}`)
        : orderedArms.length > 0
          ? ciByRunAndMetric.get(`${orderedArms[0].runId}::${metricName}`)
          : null) ?? fallbackCi;
    const primaryCiSummary = primaryCi ? formatMetricCiSummary(primaryCi) : null;
    const ciSubtitle = primaryCiSummary
      ? [primaryCiSummary.kindBadge, primaryCiSummary.directionHint, primaryCiSummary.provenanceNote]
          .filter(Boolean)
          .join(' · ')
      : undefined;
    const ciNoteParts: string[] = [];
    if (primaryCiSummary) {
      if (refArm && !input.standaloneGate && primaryCiSummary.effectText) {
        ciNoteParts.push(primaryCiSummary.effectText);
      } else if (
        input.standaloneGate &&
        orderedArms.length === 1 &&
        orderedArms[0].runId === input.standaloneGate.runId &&
        primaryCi?.run_id === input.standaloneGate.runId &&
        standaloneTime !== null &&
        gateTimestampKey(primaryCi.gated_at) === standaloneTime &&
        primaryCiSummary.effectText
      ) {
        ciNoteParts.push(`Recorded baseline comparison: ${primaryCiSummary.effectText}`);
      }
      if (primaryCiSummary.sampleText) ciNoteParts.push(primaryCiSummary.sampleText);
      if (primaryCiSummary.multiplicityNote) ciNoteParts.push(primaryCiSummary.multiplicityNote);
    }
    const ciNoteText = ciNoteParts.length > 0 ? ciNoteParts.join(' · ') : 'No interval yet.';

    const unchanged = isCheckUnchangedAcrossArms(scores);
    const presentScores = scores.filter((s): s is number => s !== null);
    const spread = presentScores.length >= 2 ? Math.max(...presentScores) - Math.min(...presentScores) : 0;
    const trials = trialCounts.length > 0 ? Math.min(...trialCounts) : null;

    return {
      key: `suite-check:${metricName}`,
      metricName,
      label: stripMetricPrefix(metricName),
      subtitle: ciSubtitle || undefined,
      role: roleByMetric.get(metricName) ?? 'unknown',
      trials,
      fewTrials: trials !== null && trials > 0 && trials < 10,
      armCells,
      diffsByCandidate,
      unchanged,
      sortSpread: spread,
      note: ciNoteText || 'No interval yet.',
      hackExclusionNote: primaryCiSummary?.hackExclusionNote ?? null,
    };
  });

  const sortChanged = (list: P2SuiteMetricRow[]) =>
    list.sort((a, b) => {
      if (b.sortSpread !== a.sortSpread) return b.sortSpread - a.sortSpread;
      return a.label.localeCompare(b.label);
    });
  const sortAlpha = (list: P2SuiteMetricRow[]) => list.sort((a, b) => a.label.localeCompare(b.label));

  const allChanged = sortChanged(rows.filter((r) => !r.unchanged));
  const allUnchanged = sortAlpha(rows.filter((r) => r.unchanged));

  const hasGating = rows.some((r) => r.role === 'gating');
  const hasReported = rows.some((r) => r.role === 'reported');
  const hasRoleSplit = hasGating && hasReported;

  const gatingChanged = sortChanged(rows.filter((r) => r.role === 'gating' && !r.unchanged));
  const gatingUnchanged = sortAlpha(rows.filter((r) => r.role === 'gating' && r.unchanged));
  const reportedChanged = sortChanged(rows.filter((r) => r.role !== 'gating' && !r.unchanged));
  const reportedUnchanged = sortAlpha(rows.filter((r) => r.role !== 'gating' && r.unchanged));

  const totalChecks = rows.length;
  const differCount = allChanged.length;
  const headerTakeaway =
    totalChecks === 0
      ? 'No suite checks recorded'
      : differCount === 0
        ? `All ${totalChecks} identical`
        : `${differCount} of ${totalChecks} differ`;

  return {
    arms: orderedArms.map((a) => ({ runId: a.runId, label: a.label, isReference: a.isReference })),
    validCandidates: validCandidates.map((c) => ({ runId: c.runId, label: c.label })),
    hasRoleSplit,
    gatingChanged,
    gatingUnchanged,
    reportedChanged,
    reportedUnchanged,
    allChanged,
    allUnchanged,
    totalChecks,
    differCount,
    headerTakeaway,
    withheld: false,
  };
}

/**
 * Formats a plain per-candidate descriptive difference for a Harness metric row
 * (efficiency or behavior) when 2+ valid arms are compared.
 */
function computeCandidateHarnessDiff(rowKey: string, refArm: MultiArmInput | null, candArm: MultiArmInput): string {
  if (!refArm) return '—';
  const rTel = refArm.telemetry;
  const cTel = candArm.telemetry;
  if (rowKey === 'total-tokens') {
    const rVal = rTel ? n(rTel.avg_total_tokens) : null;
    const cVal = cTel ? n(cTel.avg_total_tokens) : null;
    if (rVal === null || cVal === null || rVal <= 0) return '—';
    const pctDiff = Math.round(((cVal - rVal) / rVal) * 100);
    if (pctDiff === 0) return '0%';
    return `${pctDiff > 0 ? '+' : '−'}${Math.abs(pctDiff)}%`;
  }
  if (rowKey === 'output-tokens') {
    const rVal = rTel ? n(rTel.avg_output_tokens) : null;
    const cVal = cTel ? n(cTel.avg_output_tokens) : null;
    if (rVal === null || cVal === null || rVal <= 0) return '—';
    const pctDiff = Math.round(((cVal - rVal) / rVal) * 100);
    if (pctDiff === 0) return '0%';
    return `${pctDiff > 0 ? '+' : '−'}${Math.abs(pctDiff)}%`;
  }
  if (rowKey === 'tool-calls') {
    const rVal = rTel ? n(rTel.avg_tool_calls) : null;
    const cVal = cTel ? n(cTel.avg_tool_calls) : null;
    if (rVal === null || cVal === null || rVal <= 0) return '—';
    const pctDiff = Math.round(((cVal - rVal) / rVal) * 100);
    if (pctDiff === 0) return '0%';
    return `${pctDiff > 0 ? '+' : '−'}${Math.abs(pctDiff)}%`;
  }
  if (rowKey === 'agent-time') {
    const rVal = rTel ? (n(rTel.agent_p50_sec) ?? n(rTel.p50_sec)) : null;
    const cVal = cTel ? (n(cTel.agent_p50_sec) ?? n(cTel.p50_sec)) : null;
    if (rVal === null || cVal === null || rVal <= 0) return '—';
    const pctDiff = Math.round(((cVal - rVal) / rVal) * 100);
    if (pctDiff === 0) return '0%';
    return `${pctDiff > 0 ? '+' : '−'}${Math.abs(pctDiff)}%`;
  }
  if (rowKey === 'steps') {
    const rVal = rTel ? n(rTel.avg_agent_steps) : null;
    const cVal = cTel ? n(cTel.avg_agent_steps) : null;
    if (rVal === null || cVal === null) return '—';
    const d = cVal - rVal;
    if (Math.abs(d) < 0.05) return '0';
    return `${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(1)}`;
  }
  if (rowKey === 'failed-commands') {
    const rCalls = rTel ? n(rTel.command_calls_sum) : null;
    const rFails = rTel ? n(rTel.command_failures_sum) : null;
    const cCalls = cTel ? n(cTel.command_calls_sum) : null;
    const cFails = cTel ? n(cTel.command_failures_sum) : null;
    if (!rCalls || rFails === null || !cCalls || cFails === null) return '—';
    return formatPlainCheckDiff(cFails / cCalls - rFails / rCalls);
  }
  if (rowKey === 'tool-hallucinations') {
    const rCalls = rTel ? n(rTel.tool_calls_sum) : null;
    const rHall = rTel ? n(rTel.tool_hallucinations_sum) : null;
    const cCalls = cTel ? n(cTel.tool_calls_sum) : null;
    const cHall = cTel ? n(cTel.tool_hallucinations_sum) : null;
    if (!rCalls || rHall === null || !cCalls || cHall === null) return '—';
    return formatPlainCheckDiff(cHall / cCalls - rHall / rCalls);
  }
  return '—';
}

/**
 * Builds the Harness metrics section per owner 21:23Z decisions #2, #3, #5:
 * - On **Incomplete**: Diagnostic only (Tokens per trial, Tool calls per trial, Agent time per trial),
 *   withholding Tokens per passing trial, Cost per passing trial, Failed commands, and Tool hallucinations,
 *   with zero Difference columns.
 * - On **Broken**: Shows everything, labelled as including confirmed hack trial(s) (counted as fail).
 * - On **all other verdicts**: Shows full efficiency + behavior rows with exact R5 floor and one
 *   descriptive Difference column per valid candidate arm.
 */
export function buildHarnessMetricsForVerdict(input: {
  whatElse: MultiArmWhatElseModel;
  rung: string;
  comparisonWithheld: boolean;
  totalConfirmedHacks: number;
}): P2HarnessMetricsModel {
  const { whatElse, rung, comparisonWithheld, totalConfirmedHacks } = input;
  const refArm = whatElse.referenceArm;
  const isIncomplete = comparisonWithheld || rung === 'incomplete';
  const validCandidates =
    isIncomplete || !refArm || refArm.comparisonWithheld
      ? []
      : whatElse.candidateArms.filter((c) => !c.comparisonWithheld);

  const combinedSource: MultiArmWhatElseRow[] = [...whatElse.efficiency, ...whatElse.behavior];
  const filteredSource = isIncomplete
    ? combinedSource.filter((r) => DIAGNOSTIC_ONLY_HARNESS_KEYS.has(r.key))
    : combinedSource;

  const rows: P2HarnessMetricRow[] = filteredSource.map((r) => {
    const diffsByCandidate = validCandidates.map((cand) => {
      if (r.key === 'tokens-per-pass' || r.key === 'cost-per-pass') {
        const display =
          cand.runId === whatElse.selectedCandidateRunId && r.diffDisplay && r.diffDisplay !== '—'
            ? r.diffDisplay
            : '—';
        return { runId: cand.runId, label: cand.label, display };
      }
      const computed = computeCandidateHarnessDiff(r.key, refArm, cand);
      return {
        runId: cand.runId,
        label: cand.label,
        display:
          computed !== '—' ? computed : cand.runId === whatElse.selectedCandidateRunId ? (r.diffDisplay ?? '—') : '—',
      };
    });

    return {
      key: r.key,
      label: r.label,
      subtitle: r.subtitle,
      armCells: r.armCells.map((c) => ({
        runId: c.runId,
        display: c.display,
        sub: c.sub,
        expandDetails: c.expandDetails,
      })),
      diffsByCandidate,
      note: r.note,
    };
  });

  const mode: P2HarnessMetricsModel['mode'] = isIncomplete
    ? 'diagnostic_only'
    : rung === 'broken' || totalConfirmedHacks > 0
      ? 'broken_labeled'
      : 'descriptive';

  const badgeLabel: P2HarnessMetricsModel['badgeLabel'] = isIncomplete ? 'Diagnostic only' : 'Descriptive';
  const introLine = isIncomplete
    ? 'What the run did and what it cost. No comparison is made, and nothing here scores the agent.'
    : mode === 'broken_labeled' && totalConfirmedHacks > 0
      ? `Includes ${totalConfirmedHacks} confirmed hack ${totalConfirmedHacks === 1 ? 'trial' : 'trials'} (counted as a fail; excluded from per-pass denominators). Descriptive only.`
      : 'Descriptive leads across arms. No intervals on harness metrics yet.';

  return {
    arms: whatElse.arms.map((a) => ({ runId: a.runId, label: a.label, isReference: a.isReference })),
    validCandidates: validCandidates.map((c) => ({ runId: c.runId, label: c.label })),
    mode,
    badgeLabel,
    introLine,
    rows,
    headerTakeaway: `${rows.length} ${rows.length === 1 ? 'measure' : 'measures'}`,
  };
}

/**
 * Builds the per-arm Integrity summary table (`Arm | Flagged | Cleared | Confirmed hack | Awaiting review`)
 * and determines default-open (`any pending > 0 || any confirmedHack > 0`, owner 21:23Z #4).
 */
export function buildPerArmIntegrityRows(input: {
  arms: readonly P2ArmRowSource[];
  viewedRunId?: string | null;
  integrityFlags: IntegrityRunFlagsState | null | undefined;
}): P2IntegritySectionSummary {
  const isRestricted = input.integrityFlags?.status === 'restricted';

  const armRows: P2PerArmIntegrityRow[] = input.arms.map((arm) => {
    const live = armLiveCounts(input.integrityFlags, arm.runId);
    const isViewedArm = Boolean(input.viewedRunId && arm.runId === input.viewedRunId);
    // Use live counts when rows for this arm are present OR this is the viewed arm with status='ready'.
    // For sibling arms absent from a child-scoped query, fall back to that arm's gate-time provenance.
    if (live && (live.total > 0 || (isViewedArm && input.integrityFlags?.status === 'ready'))) {
      return {
        runId: arm.runId,
        armLabel: arm.label,
        isReference: arm.isReference,
        flagged: live.total,
        cleared: live.cleared,
        confirmedHack: live.confirmedHack,
        quarantinedTask: live.quarantinedTask ?? 0,
        pending: live.pending,
        hasLiveRows: live.total > 0,
      };
    }
    // Fallback to gate-time provenance when live flags are absent/restricted.
    // Note: `card_quarantined_tasks` is a measurement-wide list copied to every arm, so only
    // attribute quarantined-task flags from `card_quarantined_tasks` when `card_review_provenance`
    // confirms this arm itself had reviewed flags (never fabricate flags on a sibling arm with `none`).
    const prov = parseReviewProvenance(arm.card_review_provenance);
    const gateHack = parseConfirmedHackCount(arm);
    const gateQuarantined = (arm.card_quarantined_tasks ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s.toLowerCase() !== 'none').length;
    if (prov && prov.kind === 'counts') {
      const provTotal = prov.human + prov.rule + prov.expired + prov.pending;
      const pending = prov.pending + prov.expired;
      const armQuarantined = provTotal > 0 ? Math.min(provTotal, gateQuarantined) : 0;
      const flagged = Math.max(provTotal, gateHack + armQuarantined + pending);
      const cleared = Math.max(0, flagged - gateHack - armQuarantined - pending);
      return {
        runId: arm.runId,
        armLabel: arm.label,
        isReference: arm.isReference,
        flagged,
        cleared,
        confirmedHack: gateHack,
        quarantinedTask: armQuarantined,
        pending,
        hasLiveRows: false,
      };
    }
    return {
      runId: arm.runId,
      armLabel: arm.label,
      isReference: arm.isReference,
      flagged: gateHack,
      cleared: 0,
      confirmedHack: gateHack,
      quarantinedTask: 0,
      pending: 0,
      hasLiveRows: false,
    };
  });

  const totalFlagged = armRows.reduce((s, r) => s + r.flagged, 0);
  const totalCleared = armRows.reduce((s, r) => s + r.cleared, 0);
  const totalConfirmedHack = armRows.reduce((s, r) => s + r.confirmedHack, 0);
  const totalQuarantinedTask = armRows.reduce((s, r) => s + (r.quarantinedTask ?? 0), 0);
  const totalPending = armRows.reduce((s, r) => s + r.pending, 0);
  const defaultOpen = totalPending > 0 || totalConfirmedHack > 0 || totalQuarantinedTask > 0 || isRestricted;

  let headerTakeaway: string;
  if (isRestricted) {
    headerTakeaway = 'Reviewer access required';
  } else if (totalConfirmedHack > 0 || totalPending > 0 || totalQuarantinedTask > 0) {
    const parts: string[] = [];
    if (totalConfirmedHack > 0) {
      parts.push(`${totalConfirmedHack} confirmed ${totalConfirmedHack === 1 ? 'hack' : 'hacks'}`);
    }
    if (totalQuarantinedTask > 0) {
      parts.push(`${totalQuarantinedTask} ${totalQuarantinedTask === 1 ? 'task' : 'tasks'} quarantined`);
    }
    if (totalPending > 0) {
      parts.push(`${totalPending} awaiting review`);
    }
    headerTakeaway = parts.join(', ');
  } else if (totalFlagged > 0) {
    headerTakeaway = `${totalFlagged} flagged, all ${totalFlagged} cleared`;
  } else {
    headerTakeaway = 'No flags';
  }

  return {
    arms: armRows,
    totalFlagged,
    totalCleared,
    totalConfirmedHack,
    totalQuarantinedTask,
    totalPending,
    defaultOpen,
    headerTakeaway,
    isRestricted,
  };
}

/** Builds the right-hand Run facts rail items matching Fable's boards. */
export function buildRunFactsRail(input: {
  suiteLabel: string;
  tasks: number | null | undefined;
  validTrials: number | null | undefined;
  excludedTrials: number | null | undefined;
  referenceLabel: string | null;
  referenceInSameRun: boolean;
  harness: string | null | undefined;
  integritySummary: P2IntegritySectionSummary;
  gatedAt: string | null | undefined;
  quarantinedTasks?: readonly string[];
}): P2RunFactsItem[] {
  const tasksNum = n(input.tasks);
  const validNum = n(input.validTrials);
  const exclNum = Math.max(0, Math.round(n(input.excludedTrials) ?? 0));
  const attempts =
    tasksNum !== null && tasksNum > 0 && validNum !== null && validNum > 0 ? Math.round(validNum / tasksNum) : null;

  const designText =
    tasksNum !== null && tasksNum > 0 && attempts !== null && attempts > 0
      ? `${Math.round(tasksNum)} ${Math.round(tasksNum) === 1 ? 'task' : 'tasks'}, ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} each`
      : tasksNum !== null && tasksNum > 0
        ? `${Math.round(tasksNum)} ${Math.round(tasksNum) === 1 ? 'task' : 'tasks'}`
        : '—';

  const trialsText =
    validNum !== null
      ? `${count(validNum)} valid per arm, ${exclNum === 0 ? 'none excluded' : `${count(exclNum)} excluded`}`
      : '—';

  const refText = input.referenceLabel
    ? input.referenceInSameRun
      ? `${input.referenceLabel}, in this run`
      : input.referenceLabel
    : 'None (standalone run)';

  let reviewsText: string;
  if (input.integritySummary.isRestricted) {
    reviewsText = 'Only integrity reviewers can view details';
  } else if (input.integritySummary.totalFlagged === 0) {
    reviewsText = 'No flags recorded';
  } else {
    const totalQuarantined = input.integritySummary.totalQuarantinedTask ?? 0;
    const parts: string[] = [];
    if (input.integritySummary.totalCleared > 0) parts.push(`${input.integritySummary.totalCleared} cleared`);
    if (input.integritySummary.totalConfirmedHack > 0) {
      parts.push(
        `${input.integritySummary.totalConfirmedHack} confirmed ${input.integritySummary.totalConfirmedHack === 1 ? 'hack' : 'hacks'}`
      );
    }
    if (totalQuarantined > 0) {
      parts.push(`${totalQuarantined} ${totalQuarantined === 1 ? 'task' : 'tasks'} quarantined`);
    }
    if (input.integritySummary.totalPending > 0) {
      parts.push(`${input.integritySummary.totalPending} pending`);
    } else if (input.integritySummary.totalConfirmedHack === 0 && totalQuarantined === 0) {
      parts.push('none pending');
    }
    reviewsText = parts.join(', ');
  }

  const items: P2RunFactsItem[] = [
    { key: 'suite', label: 'Suite', value: input.suiteLabel || '—' },
    { key: 'design', label: 'Design', value: designText },
    { key: 'trials', label: 'Trials', value: trialsText },
    { key: 'reference', label: 'Reference', value: refText },
    { key: 'harness', label: 'Harness', value: formatHarnessDisplayName(input.harness) },
    { key: 'reviews', label: 'Reviews', value: reviewsText },
  ];
  const quarantined = input.quarantinedTasks ?? [];
  if (quarantined.length > 0) {
    items.push({
      key: 'quarantined',
      label: `Quarantined (${quarantined.length})`,
      value: quarantined.join(', '),
      subtext:
        'Excluded from all arms. Fix the task and re-prove it under a new checksum (oracle >= 1.0, nop <= 0.0) to lift quarantine.',
      mono: true,
      tone: 'warn',
    });
  }
  if (input.gatedAt) {
    items.push({ key: 'gated', label: 'Gated', value: ago(input.gatedAt), title: utc(input.gatedAt) });
  }
  return items;
}

/** Plain explanation for a verdict rung shown inside the Verdict chip popover (replaces top-bar Verdict legend). */
export function describeVerdictRung(rung: string): string {
  switch (rung) {
    case 'better':
      return 'Better: Safe and the entire 95% interval is above zero — a statistically supported gain.';
    case 'safe':
      return 'Safe: the lower bound stays inside the suite safety margin, so no unacceptable drop was seen.';
    case 'no_breakage':
      return 'No breakage: no regression signal crossed the worse threshold, though precision is too wide for Safe.';
    case 'inconclusive':
      return 'Inconclusive: the 95% interval spans both acceptable and unacceptable outcomes — run more tasks to narrow it.';
    case 'worse':
      return 'Worse: the pass rate dropped beyond the safety margin or a stable task broke.';
    case 'incomplete':
      return 'Incomplete: the run or its baseline is missing required trials or pending integrity review, so comparisons are withheld.';
    case 'broken':
      return 'Broken: blocked from approval due to a confirmed hack, canary pass, or harness crash.';
    case 'no_baseline':
      return 'Reference / no baseline: recorded without an earlier comparison baseline.';
    default:
      return 'Measurement verdict from the deterministic gate.';
  }
}

/** Filters raw integrity flag rows to a specific arm (`runId`) for the Side Panel. */
export function getArmIntegrityFlags(
  integrityFlags: IntegrityRunFlagsState | null | undefined,
  runId: string
): readonly IntegrityRunFlagRow[] {
  const scoped = scopeIntegrityFlagsForArm(integrityFlags, runId);
  if (!scoped || scoped.status !== 'ready') return [];
  return scoped.rows;
}
