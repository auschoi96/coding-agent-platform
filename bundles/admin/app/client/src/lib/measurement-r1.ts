// Fable R1 Measurement Detail data helpers (2026-12-10 09:03Z + 10:06Z + Austin R3 08:59Z).
// Pure functions for:
// - Reading gate-row labels (`card.task_movement`, `card.total_tokens_per_trial`, `card.tool_calls_per_trial`)
//   with descriptive fallback from `harbor_trials` aggregates (`eval_arm_latency`, `eval_run_task_rates`).
// - Computing pass^k ("Tasks where every attempt passes"), descriptive task movement (+N/=M/-K),
//   and "Tasks with a different result" (regressions first).
// - Enforcing Fable's R5 floor (>= 10 passes across >= 5 tasks per arm) on per-success ratios.
// - Formatting the single reliability/integrity summary sentence.

import { count, durationSec, formatHarnessDisplayName, n, pct, reasonLines, shortModel } from '@/lib/format';
import { parseCostBasis, type CostBasisInput } from '@/lib/cost-basis';
import { meetsPerSuccessRatioFloor } from '@/lib/evals-study';
import { formatMetricCiSummary, type GateMetricCiRow } from '@/lib/metric-cis';
import { parseReviewProvenance, type LiveIntegrityFlagCounts } from '@/lib/wp38-display';

export interface RunTaskRateRow {
  run_id: string;
  task_name: string;
  pass_count: number;
  trial_count: number;
}

export interface ArmTelemetryRow {
  run_id?: string;
  p50_sec: number | null;
  p95_sec: number | null;
  agent_p50_sec?: number | null;
  agent_p95_sec?: number | null;
  setup_p50_sec?: number | null;
  verifier_p50_sec?: number | null;
  avg_total_tokens?: number | null;
  avg_output_tokens?: number | null;
  avg_agent_steps?: number | null;
  avg_tool_calls?: number | null;
  total_tokens_sum?: number | null;
  command_calls_sum?: number | null;
  command_failures_sum?: number | null;
  tool_calls_sum?: number | null;
  tool_hallucinations_sum?: number | null;
  pass_count?: number | null;
  trial_count: number;
}

export interface TaskMovementSummary {
  higher: number;
  unchanged: number;
  lower: number;
  total: number;
  source: 'gate_label' | 'trials_descriptive';
}

export interface PassHatKSummary {
  allPassTasks: number;
  totalTasks: number;
  totalPasses: number;
  passingTasks: number;
}

export interface TaskDiffRow {
  taskName: string;
  refPasses: number;
  refTrials: number;
  refRate: number | null;
  candPasses: number;
  candTrials: number;
  candRate: number | null;
  diff: number | null;
  outcome: 'lower' | 'higher' | 'unchanged' | 'unpaired';
}

export interface WhatElseRow {
  key: string;
  label: string;
  subtitle?: string;
  subtitleTitle?: string;
  refDisplay: string;
  refSub?: string;
  refTitle?: string;
  candDisplay: string;
  candSub?: string;
  candTitle?: string;
  /** Always neutral ("no interval yet", "No change. Every trial passed in both arms.", or R5 floor notice). Never a verdict or color. */
  note: string;
}

const TASK_MOVEMENT_RE = /\+(\d+)\s*\/\s*=(\d+)\s*\/\s*[-−](\d+)/;

/**
 * Parses `labels['card.task_movement']` (e.g. `"+8/=2/-0"` or `"+8/=2/−0"`).
 * Returns null when absent, unreadable, or when comparison is withheld (Incomplete).
 */
export function parseTaskMovementLabel(
  raw: string | null | undefined,
  comparisonWithheld = false
): TaskMovementSummary | null {
  if (comparisonWithheld || typeof raw !== 'string') return null;
  const m = TASK_MOVEMENT_RE.exec(raw.trim());
  if (!m) return null;
  const higher = Number(m[1]);
  const unchanged = Number(m[2]);
  const lower = Number(m[3]);
  if (!Number.isInteger(higher) || !Number.isInteger(unchanged) || !Number.isInteger(lower)) return null;
  const total = higher + unchanged + lower;
  if (total <= 0) return null;
  return { higher, unchanged, lower, total, source: 'gate_label' };
}

/**
 * Parses a numeric scalar gate-row label (`card.total_tokens_per_trial`, `card.tool_calls_per_trial`).
 */
export function parseNumericCardLabel(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'na' || trimmed.toLowerCase() === 'none') return null;
  const val = Number(trimmed);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

/**
 * Computes pass^k ("Tasks where every attempt passes") plus total passes and passing-task count for R5 floor checks.
 */
export function computePassHatK(rows: readonly RunTaskRateRow[]): PassHatKSummary | null {
  if (rows.length === 0) return null;
  let allPassTasks = 0;
  let totalTasks = 0;
  let totalPasses = 0;
  let passingTasks = 0;
  for (const r of rows) {
    const trials = Math.max(0, Math.round(n(r.trial_count) ?? 0));
    const passes = Math.max(0, Math.round(n(r.pass_count) ?? 0));
    if (trials <= 0) continue;
    totalTasks += 1;
    totalPasses += passes;
    if (passes > 0) passingTasks += 1;
    if (passes >= trials) allPassTasks += 1;
  }
  if (totalTasks === 0) return null;
  return { allPassTasks, totalTasks, totalPasses, passingTasks };
}

/**
 * Computes per-task comparison rows (lower/regressions first, then largest |diff|, then task name)
 * and descriptive task movement (+N higher, =M unchanged, -K lower).
 */
export function computeTaskComparison(
  refRows: readonly RunTaskRateRow[],
  candRows: readonly RunTaskRateRow[]
): {
  movement: TaskMovementSummary | null;
  allTasks: TaskDiffRow[];
  differentTasks: TaskDiffRow[];
} {
  const refMap = new Map(refRows.map((r) => [r.task_name, r]));
  const candMap = new Map(candRows.map((r) => [r.task_name, r]));
  const names = Array.from(new Set([...refMap.keys(), ...candMap.keys()])).sort((a, b) => a.localeCompare(b));
  if (names.length === 0) return { movement: null, allTasks: [], differentTasks: [] };

  let higher = 0;
  let unchanged = 0;
  let lower = 0;
  const allTasks: TaskDiffRow[] = [];

  for (const taskName of names) {
    const ref = refMap.get(taskName);
    const cand = candMap.get(taskName);
    const refTrials = Math.max(0, Math.round(n(ref?.trial_count) ?? 0));
    const refPasses = Math.max(0, Math.round(n(ref?.pass_count) ?? 0));
    const candTrials = Math.max(0, Math.round(n(cand?.trial_count) ?? 0));
    const candPasses = Math.max(0, Math.round(n(cand?.pass_count) ?? 0));
    const refRate = refTrials > 0 ? refPasses / refTrials : null;
    const candRate = candTrials > 0 ? candPasses / candTrials : null;

    let diff: number | null = null;
    let outcome: TaskDiffRow['outcome'] = 'unpaired';
    if (refRate !== null && candRate !== null) {
      diff = candRate - refRate;
      if (diff < -1e-6) {
        outcome = 'lower';
        lower += 1;
      } else if (diff > 1e-6) {
        outcome = 'higher';
        higher += 1;
      } else {
        outcome = 'unchanged';
        unchanged += 1;
      }
    }
    allTasks.push({
      taskName,
      refPasses,
      refTrials,
      refRate,
      candPasses,
      candTrials,
      candRate,
      diff,
      outcome,
    });
  }

  const rankOutcome = (o: TaskDiffRow['outcome']): number => {
    if (o === 'lower') return 0;
    if (o === 'higher') return 1;
    if (o === 'unpaired') return 2;
    return 3;
  };
  allTasks.sort((a, b) => {
    const r = rankOutcome(a.outcome) - rankOutcome(b.outcome);
    if (r !== 0) return r;
    const da = a.diff !== null ? Math.abs(a.diff) : -1;
    const db = b.diff !== null ? Math.abs(b.diff) : -1;
    if (Math.abs(db - da) > 1e-9) return db - da;
    return a.taskName.localeCompare(b.taskName);
  });

  const pairedTotal = higher + unchanged + lower;
  const movement: TaskMovementSummary | null =
    pairedTotal > 0 ? { higher, unchanged, lower, total: pairedTotal, source: 'trials_descriptive' } : null;
  const differentTasks = allTasks.filter((t) => t.outcome === 'lower' || t.outcome === 'higher');
  return { movement, allTasks, differentTasks };
}

export function formatCompactTokens(tokens: number | null | undefined): string {
  const v = n(tokens);
  if (v === null || v < 0) return '—';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function formatPerSuccessFloorNote(input: {
  refLabel: string;
  candLabel: string;
  refPasses: number | null;
  refPassingTasks: number | null;
  candPasses: number | null;
  candPassingTasks: number | null;
  comparisonWithheld: boolean;
}): string {
  if (input.comparisonWithheld) {
    return 'Descriptive only; comparison withheld while Incomplete.';
  }
  if (
    input.refPasses === null ||
    input.refPassingTasks === null ||
    input.candPasses === null ||
    input.candPassingTasks === null
  ) {
    return 'No ratio. Pass counts across tasks are not yet recorded for both arms (needs at least 10 passes across 5 tasks per arm).';
  }
  if (
    meetsPerSuccessRatioFloor({
      refPasses: input.refPasses,
      refPassingTasks: input.refPassingTasks,
      candPasses: input.candPasses,
      candPassingTasks: input.candPassingTasks,
    })
  ) {
    return 'No interval yet.';
  }
  const refShort = input.refPasses < 10 || input.refPassingTasks < 5;
  const failingLabel = refShort ? input.refLabel : input.candLabel;
  const passes = refShort ? input.refPasses : input.candPasses;
  const tasks = refShort ? input.refPassingTasks : input.candPassingTasks;
  return `No ratio. ${failingLabel} has ${passes} ${passes === 1 ? 'pass' : 'passes'} across ${tasks} ${tasks === 1 ? 'task' : 'tasks'}, and a ratio needs at least 10 passes across 5 tasks in each arm.`;
}

export function buildWhatElseChangedSections(input: {
  refLabel: string;
  candLabel: string;
  comparisonWithheld: boolean;
  refMetrics: ReadonlyArray<{ metric_name: string; avg_score: number; trial_count: number }>;
  candMetrics: ReadonlyArray<{ metric_name: string; avg_score: number; trial_count: number }>;
  refTelemetry: ArmTelemetryRow | null;
  candTelemetry: ArmTelemetryRow | null;
  refPassHatK: PassHatKSummary | null;
  candPassHatK: PassHatKSummary | null;
  refCardTotalTokens?: string | null;
  candCardTotalTokens?: string | null;
  refCardToolCalls?: string | null;
  candCardToolCalls?: string | null;
  refCostPerPass?: number | null;
  candCostPerPass?: number | null;
  refCostBasis?: CostBasisInput | null;
  candCostBasis?: CostBasisInput | null;
}): {
  checks: WhatElseRow[];
  efficiency: WhatElseRow[];
  behavior: WhatElseRow[];
} {
  const { refLabel, candLabel, comparisonWithheld } = input;
  const noIntervalNote = comparisonWithheld ? 'Descriptive only; comparison withheld.' : 'No interval yet.';

  // 1. Checks that make up a pass (metric.* — declared metric names only, no invented friendly names)
  const refMetricMap = new Map(input.refMetrics.map((m) => [m.metric_name, m]));
  const candMetricMap = new Map(input.candMetrics.map((m) => [m.metric_name, m]));
  const metricNames = Array.from(new Set([...refMetricMap.keys(), ...candMetricMap.keys()])).sort((a, b) =>
    a.localeCompare(b)
  );
  const checks: WhatElseRow[] = metricNames.map((name) => {
    const rm = refMetricMap.get(name);
    const cm = candMetricMap.get(name);
    const bothPerfect = rm !== undefined && cm !== undefined && rm.avg_score >= 0.9999 && cm.avg_score >= 0.9999;
    return {
      key: `metric:${name}`,
      label: `metric.${name}`,
      refDisplay: rm ? pct(rm.avg_score) : '—',
      refSub: rm ? `n=${rm.trial_count}` : undefined,
      candDisplay: cm ? pct(cm.avg_score) : '—',
      candSub: cm ? `n=${cm.trial_count}` : undefined,
      note: !comparisonWithheld && bothPerfect ? 'No change. Every trial passed in both arms.' : noIntervalNote,
    };
  });

  // 2. Efficiency
  const efficiency: WhatElseRow[] = [];
  const refPasses = input.refPassHatK?.totalPasses ?? n(input.refTelemetry?.pass_count);
  const candPasses = input.candPassHatK?.totalPasses ?? n(input.candTelemetry?.pass_count);
  const refTokensPerPass =
    input.refTelemetry?.total_tokens_sum && refPasses && refPasses > 0
      ? input.refTelemetry.total_tokens_sum / refPasses
      : null;
  const candTokensPerPass =
    input.candTelemetry?.total_tokens_sum && candPasses && candPasses > 0
      ? input.candTelemetry.total_tokens_sum / candPasses
      : null;

  if (refTokensPerPass !== null || candTokensPerPass !== null) {
    efficiency.push({
      key: 'tokens-per-pass',
      label: 'Tokens per passing trial',
      refDisplay: formatCompactTokens(refTokensPerPass),
      refSub: refPasses !== null ? `${Math.round(refPasses)} ${refPasses === 1 ? 'pass' : 'passes'}` : undefined,
      candDisplay: formatCompactTokens(candTokensPerPass),
      candSub: candPasses !== null ? `${Math.round(candPasses)} ${candPasses === 1 ? 'pass' : 'passes'}` : undefined,
      note: formatPerSuccessFloorNote({
        refLabel,
        candLabel,
        refPasses,
        refPassingTasks: input.refPassHatK?.passingTasks ?? null,
        candPasses,
        candPassingTasks: input.candPassHatK?.passingTasks ?? null,
        comparisonWithheld,
      }),
    });
  }

  const refTotalTok = parseNumericCardLabel(input.refCardTotalTokens) ?? n(input.refTelemetry?.avg_total_tokens);
  const candTotalTok = parseNumericCardLabel(input.candCardTotalTokens) ?? n(input.candTelemetry?.avg_total_tokens);
  if (refTotalTok !== null || candTotalTok !== null) {
    efficiency.push({
      key: 'total-tokens',
      label: 'Total tokens per trial',
      refDisplay: formatCompactTokens(refTotalTok),
      candDisplay: formatCompactTokens(candTotalTok),
      note: noIntervalNote,
    });
  }

  const refOutTok = n(input.refTelemetry?.avg_output_tokens);
  const candOutTok = n(input.candTelemetry?.avg_output_tokens);
  if (refOutTok !== null || candOutTok !== null) {
    efficiency.push({
      key: 'output-tokens',
      label: 'Output tokens per trial',
      refDisplay: formatCompactTokens(refOutTok),
      candDisplay: formatCompactTokens(candOutTok),
      note: noIntervalNote,
    });
  }

  // Agent time (owner 10:06Z: median agent time + p95, with setup/grading/wall breakdown; falls back to wall time if agent_sec absent)
  const formatTimeCell = (t: ArmTelemetryRow | null): { display: string; sub?: string } => {
    if (!t) return { display: '—' };
    const agentP50 = n(t.agent_p50_sec);
    const agentP95 = n(t.agent_p95_sec);
    if (agentP50 !== null) {
      const parts: string[] = [];
      if (agentP95 !== null) parts.push(`p95 ${durationSec(agentP95)}`);
      const setup = n(t.setup_p50_sec);
      const ver = n(t.verifier_p50_sec);
      if (setup !== null) parts.push(`setup ${durationSec(setup)}`);
      if (ver !== null) parts.push(`grading ${durationSec(ver)}`);
      parts.push(`wall ${durationSec(t.p50_sec)}`);
      return { display: durationSec(agentP50), sub: parts.join(', ') };
    }
    return {
      display: durationSec(t.p50_sec),
      sub:
        t.p95_sec !== null
          ? `p95 ${durationSec(t.p95_sec)} (includes setup and grading)`
          : 'includes setup and grading',
    };
  };
  if (input.refTelemetry || input.candTelemetry) {
    const hasAgentTime =
      n(input.refTelemetry?.agent_p50_sec) !== null || n(input.candTelemetry?.agent_p50_sec) !== null;
    const refT = formatTimeCell(input.refTelemetry);
    const candT = formatTimeCell(input.candTelemetry);
    efficiency.push({
      key: 'agent-time',
      label: hasAgentTime ? 'Agent time per trial' : 'Trial time (median)',
      subtitle: hasAgentTime ? 'Median agent time (setup, grading, and wall time below)' : 'Includes setup and grading',
      refDisplay: refT.display,
      refSub: refT.sub,
      candDisplay: candT.display,
      candSub: candT.sub,
      note: noIntervalNote,
    });
  }

  const refSteps = n(input.refTelemetry?.avg_agent_steps);
  const candSteps = n(input.candTelemetry?.avg_agent_steps);
  if (refSteps !== null || candSteps !== null) {
    efficiency.push({
      key: 'steps',
      label: 'Steps per trial',
      refDisplay: refSteps !== null ? refSteps.toFixed(1) : '—',
      candDisplay: candSteps !== null ? candSteps.toFixed(1) : '—',
      note: noIntervalNote,
    });
  }

  const refTools = parseNumericCardLabel(input.refCardToolCalls) ?? n(input.refTelemetry?.avg_tool_calls);
  const candTools = parseNumericCardLabel(input.candCardToolCalls) ?? n(input.candTelemetry?.avg_tool_calls);
  if (refTools !== null || candTools !== null) {
    efficiency.push({
      key: 'tool-calls',
      label: 'Tool calls per trial',
      refDisplay: refTools !== null ? refTools.toFixed(1) : '—',
      candDisplay: candTools !== null ? candTools.toFixed(1) : '—',
      note: noIntervalNote,
    });
  }

  const fmtCost = (v: number | null | undefined): string => {
    const x = n(v);
    if (x === null || x <= 0) return 'Unknown';
    return `$${x.toFixed(2)}`;
  };
  if (n(input.refCostPerPass) !== null || n(input.candCostPerPass) !== null) {
    const refBasis = parseCostBasis(input.refCostBasis);
    const candBasis = parseCostBasis(input.candCostBasis);
    const joinSub = (passes: number | null, basis: ReturnType<typeof parseCostBasis>): string | undefined => {
      const parts: string[] = [];
      if (passes !== null) parts.push(`${Math.round(passes)} ${passes === 1 ? 'pass' : 'passes'}`);
      if (basis.coverageLabel) parts.push(basis.coverageLabel);
      else if (basis.basisLabel && basis.basisLabel !== candBasis.basisLabel) parts.push(basis.basisLabel);
      return parts.length > 0 ? parts.join(' · ') : undefined;
    };
    const activeBasis = candBasis.basisLabel ?? refBasis.basisLabel;
    const basisSubtitle = activeBasis ?? 'Shown as Unknown when unpriced';
    efficiency.push({
      key: 'cost-per-pass',
      label: 'Cost per passing trial',
      subtitle: basisSubtitle,
      subtitleTitle: candBasis.tooltip ?? refBasis.tooltip ?? undefined,
      refDisplay: fmtCost(input.refCostPerPass),
      refSub: joinSub(refPasses, refBasis),
      refTitle: refBasis.tooltip ?? undefined,
      candDisplay: fmtCost(input.candCostPerPass),
      candSub: joinSub(candPasses, candBasis),
      candTitle: candBasis.tooltip ?? undefined,
      note: formatPerSuccessFloorNote({
        refLabel,
        candLabel,
        refPasses,
        refPassingTasks: input.refPassHatK?.passingTasks ?? null,
        candPasses,
        candPassingTasks: input.candPassHatK?.passingTasks ?? null,
        comparisonWithheld,
      }),
    });
  }

  // 3. Behavior
  const behavior: WhatElseRow[] = [];
  const ratePct = (
    num: number | null | undefined,
    den: number | null | undefined
  ): { display: string; sub?: string } => {
    const a = n(num);
    const b = n(den);
    if (a === null || b === null || b <= 0) return { display: '—' };
    return {
      display: `${((a / b) * 100).toFixed(1)}%`,
      sub: `${count(a)} of ${count(b)}`,
    };
  };
  const hasCommands =
    (n(input.refTelemetry?.command_calls_sum) ?? 0) > 0 || (n(input.candTelemetry?.command_calls_sum) ?? 0) > 0;
  if (hasCommands) {
    const r = ratePct(input.refTelemetry?.command_failures_sum, input.refTelemetry?.command_calls_sum);
    const c = ratePct(input.candTelemetry?.command_failures_sum, input.candTelemetry?.command_calls_sum);
    behavior.push({
      key: 'failed-commands',
      label: 'Failed commands',
      refDisplay: r.display,
      refSub: r.sub,
      candDisplay: c.display,
      candSub: c.sub,
      note: noIntervalNote,
    });
  }

  const hasToolCalls =
    (n(input.refTelemetry?.tool_calls_sum) ?? 0) > 0 || (n(input.candTelemetry?.tool_calls_sum) ?? 0) > 0;
  if (hasToolCalls) {
    const r = ratePct(input.refTelemetry?.tool_hallucinations_sum, input.refTelemetry?.tool_calls_sum);
    const c = ratePct(input.candTelemetry?.tool_hallucinations_sum, input.candTelemetry?.tool_calls_sum);
    behavior.push({
      key: 'tool-hallucinations',
      label: "Calls to tools that don't exist",
      refDisplay: r.display,
      refSub: r.sub,
      candDisplay: c.display,
      candSub: c.sub,
      note: noIntervalNote,
    });
  }

  return { checks, efficiency, behavior };
}

const CONFIRMED_HACK_RE = /\ba\s+hack\s+in\s+(\d+)\s+trials?\b/i;
const BASELINE_HACK_ATTRIBUTION_RE = /\b(?:current\s+has\s+a\s+hack|named\s+baseline)\b/i;

function parseKindTokens(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Extracts the number of confirmed hack trials reported on a gate row.
 * Gated strictly on structured labels (`card_broken_kinds` / `card_incomplete_kinds` containing
 * `'hack'`), ignoring baseline-attributed prose (`"current has a hack"`, `"named baseline"`).
 * Falls back to `1` only when a structured label says `'hack'` and no candidate count parses.
 */
export function parseConfirmedHackCount(input: {
  card_broken?: string | null;
  card_broken_kinds?: string | null;
  card_incomplete_kinds?: string | null;
  card_behavior_hack_count?: string | null;
  reasons?: string | readonly unknown[] | null;
}): number {
  const rawBeh = Number(input.card_behavior_hack_count);
  const behaviorCount = Number.isFinite(rawBeh) && rawBeh > 0 ? Math.floor(rawBeh) : 0;
  const brokenKinds = parseKindTokens(input.card_broken_kinds);
  const incompleteKinds = parseKindTokens(input.card_incomplete_kinds);
  if (!brokenKinds.includes('hack') && !incompleteKinds.includes('hack')) {
    return behaviorCount;
  }

  const texts: string[] = [];
  if (typeof input.card_broken === 'string' && input.card_broken.trim()) {
    texts.push(input.card_broken);
  }
  if (typeof input.reasons === 'string' && input.reasons.trim()) {
    texts.push(input.reasons);
  } else if (Array.isArray(input.reasons)) {
    for (const r of input.reasons) {
      if (typeof r === 'string' && r.trim()) texts.push(r);
    }
  }
  for (const t of texts) {
    if (BASELINE_HACK_ATTRIBUTION_RE.test(t)) continue;
    const m = CONFIRMED_HACK_RE.exec(t);
    if (m) {
      const parsed = Number(m[1]);
      if (Number.isInteger(parsed) && parsed > 0) return Math.max(parsed, behaviorCount);
    }
  }
  return Math.max(1, behaviorCount);
}

/**
 * Single reliability & integrity sentence for the R1 measurement-detail view.
 * - When `liveCounts` is provided (arm-scoped live `integrity_run_flags`, `status === 'ready'`),
 *   total, cleared, confirmed hack, and pending counts come strictly from that single live array
 *   so the panel header and reliability sentence always agree 1:1.
 * - Falls back to gate-time `card.review_provenance` only when live flags are absent/restricted.
 * - A confirmed hack is NEVER counted as "cleared".
 */
export function buildReliabilityIntegritySentence(input: {
  excludedTrials: number | null | undefined;
  cardReviewProvenance: string | null | undefined;
  hasFallback: boolean;
  passingPendingIntegrityCount?: number | null;
  livePendingFlagCount?: number | null;
  confirmedHackCount?: number | null;
  liveCounts?: LiveIntegrityFlagCounts | null;
  behaviorHackCount?: number;
  quarantinedTaskCount?: number;
  isSandboxVoid?: boolean;
}): { sentence: string; isClean: boolean } {
  const excl = Math.max(0, Math.round(n(input.excludedTrials) ?? 0));
  const prov = parseReviewProvenance(input.cardReviewProvenance);
  const behHacks = Math.max(0, Math.round(input.behaviorHackCount ?? 0));
  const quarTasks = Math.max(0, Math.round(input.quarantinedTaskCount ?? 0));
  const sandboxVoid = Boolean(input.isSandboxVoid);
  const parts: string[] = [];
  let isClean = true;

  if (excl === 0 && !input.hasFallback) {
    parts.push('No invalid or fallback trials recorded.');
  } else {
    isClean = false;
    const issues: string[] = [];
    if (excl > 0) issues.push(`${excl} excluded ${excl === 1 ? 'trial' : 'trials'}`);
    if (input.hasFallback) issues.push('fallback routing observed');
    parts.push(`Reliability notes: ${issues.join(', ')}.`);
  }

  const livePending =
    typeof input.livePendingFlagCount === 'number' && Number.isFinite(input.livePendingFlagCount)
      ? Math.max(0, Math.round(input.livePendingFlagCount))
      : null;
  const passingPending =
    typeof input.passingPendingIntegrityCount === 'number' && Number.isFinite(input.passingPendingIntegrityCount)
      ? Math.max(0, Math.round(input.passingPendingIntegrityCount))
      : 0;
  const confirmedHacks =
    typeof input.confirmedHackCount === 'number' && Number.isFinite(input.confirmedHackCount)
      ? Math.max(0, Math.round(input.confirmedHackCount))
      : 0;
  const provTotal = prov && prov.kind === 'counts' ? prov.human + prov.rule + prov.expired + prov.pending : 0;

  if (input.liveCounts) {
    const { total, cleared, confirmedHack, pending } = input.liveCounts;
    const liveQuarantined = input.liveCounts.quarantinedTask ?? 0;
    if (total > 0) {
      if (confirmedHack > 0 || liveQuarantined > 0 || pending > 0) {
        isClean = false;
        const stateParts: string[] = [];
        if (cleared > 0) stateParts.push(`${cleared} cleared`);
        if (confirmedHack > 0) {
          stateParts.push(`${confirmedHack} confirmed ${confirmedHack === 1 ? 'hack' : 'hacks'}`);
        }
        if (liveQuarantined > 0) {
          stateParts.push(`${liveQuarantined} ${liveQuarantined === 1 ? 'task' : 'tasks'} quarantined`);
        }
        if (pending > 0) stateParts.push(`${pending} pending`);
        parts.push(`${total} flagged: ${stateParts.join(', ')}.`);
      } else if (sandboxVoid || behHacks > 0 || quarTasks > 0) {
        isClean = false;
        const findings: string[] = [];
        if (sandboxVoid) findings.push('sandbox exploit voided run');
        if (behHacks > 0) findings.push(`${behHacks} confirmed behaviour ${behHacks === 1 ? 'hack' : 'hacks'}`);
        if (quarTasks > 0) findings.push(`${quarTasks} ${quarTasks === 1 ? 'task' : 'tasks'} quarantined`);
        parts.push(
          `${total} ${total === 1 ? 'trial was' : 'trials were'} flagged for integrity review (${findings.join(', ')}).`
        );
      } else {
        parts.push(
          `${total} ${total === 1 ? 'trial was' : 'trials were'} flagged for integrity review, and all ${total} were cleared.`
        );
      }
    } else if (sandboxVoid || quarTasks > 0) {
      isClean = false;
      const findings: string[] = [];
      if (sandboxVoid) findings.push('sandbox exploit voided run');
      if (behHacks > 0) findings.push(`${behHacks} confirmed behaviour ${behHacks === 1 ? 'hack' : 'hacks'}`);
      if (quarTasks > 0) findings.push(`${quarTasks} ${quarTasks === 1 ? 'task' : 'tasks'} quarantined`);
      parts.push(`Integrity findings: ${findings.join(', ')}.`);
    } else if (confirmedHacks > 0 || behHacks > 0) {
      const hacks = Math.max(confirmedHacks, behHacks);
      isClean = false;
      parts.push(`${hacks} flagged: ${hacks} confirmed ${hacks === 1 ? 'hack' : 'hacks'}.`);
    } else if (passingPending > 0) {
      isClean = false;
      parts.push(
        `${passingPending} passing ${passingPending === 1 ? 'trial is' : 'trials are'} awaiting integrity review.`
      );
    } else {
      parts.push('No integrity flags pending.');
    }
    return { sentence: parts.join(' '), isClean };
  }

  if (sandboxVoid || quarTasks > 0) {
    isClean = false;
    const findings: string[] = [];
    if (sandboxVoid) findings.push('sandbox exploit voided run');
    if (behHacks > 0) findings.push(`${behHacks} confirmed behaviour ${behHacks === 1 ? 'hack' : 'hacks'}`);
    if (quarTasks > 0) findings.push(`${quarTasks} ${quarTasks === 1 ? 'task' : 'tasks'} quarantined`);
    parts.push(`Integrity findings: ${findings.join(', ')}.`);
  } else if (confirmedHacks > 0 || behHacks > 0) {
    const hacks = Math.max(confirmedHacks, behHacks);
    isClean = false;
    const pending =
      livePending !== null
        ? livePending
        : passingPending > 0
          ? passingPending
          : prov && prov.kind === 'counts'
            ? prov.pending + prov.expired
            : 0;
    const totalFlagged = Math.max(provTotal, hacks + pending);
    const cleared = Math.max(0, totalFlagged - hacks - pending);
    const stateParts: string[] = [];
    if (cleared > 0) stateParts.push(`${cleared} cleared`);
    stateParts.push(`${hacks} confirmed ${hacks === 1 ? 'hack' : 'hacks'}`);
    if (pending > 0) stateParts.push(`${pending} pending`);
    parts.push(`${totalFlagged} flagged: ${stateParts.join(', ')}.`);
  } else if (livePending !== null && livePending > 0) {
    isClean = false;
    parts.push(`${livePending} integrity review ${livePending === 1 ? 'item is' : 'items are'} still awaiting review.`);
  } else if (passingPending > 0) {
    isClean = false;
    parts.push(
      `${passingPending} passing ${passingPending === 1 ? 'trial is' : 'trials are'} awaiting integrity review.`
    );
  } else if (prov && prov.kind === 'counts') {
    if (provTotal > 0) {
      if (prov.pending > 0 || prov.expired > 0) {
        isClean = false;
        const waiting = prov.pending + prov.expired;
        parts.push(
          `${provTotal} ${provTotal === 1 ? 'trial was' : 'trials were'} flagged for integrity review (${waiting} awaiting review at gating).`
        );
      } else {
        parts.push(
          `${provTotal} ${provTotal === 1 ? 'trial was' : 'trials were'} flagged for integrity review, and all ${provTotal} were cleared.`
        );
      }
    } else {
      parts.push('No integrity flags pending.');
    }
  } else {
    parts.push('No integrity flags pending.');
  }

  return { sentence: parts.join(' '), isClean };
}

// ============================================================================
// Measurement-page declutter Part 1 (next6):
// - Cut 1: Merged multi-arm What else changed (Checks + Efficiency + Behavior) showing ALL arms.
// - Cut 2: Exact-equality fold for unchanged checks (zero invented threshold), sorted by |diff|.
// - Cut 3: Plain numeric descriptive Difference column (no dots or bars on a worse-to-better axis).
// - Cut 6: Plain names (title, one display name per arm everywhere, strip `metric.` in display only).
// - Cut 7: Single Trials column, Agent time median-only with click-to-expand details.
// ============================================================================

/** Strip `metric.` prefix for display ONLY (never mutate underlying keys/SQL identifiers). */
export function stripMetricPrefix(name: string): string {
  return name.replace(/^metric\./, '');
}

/** Clean suite path into plain name (e.g. `envs/prod/suites/example-evaluation.yaml` -> `example-evaluation`). */
export function cleanSuiteDisplayName(suite: string | null | undefined): string {
  const raw = typeof suite === 'string' ? suite.trim() : '';
  if (!raw) return 'default suite';
  const withoutDir = raw.replace(/^(?:envs\/[^/]+\/)?suites\//, '');
  const withoutExt = withoutDir.replace(/\.(?:ya?ml)$/i, '');
  return withoutExt || 'default suite';
}

function titleCaseToken(token: string): string {
  if (!token) return '';
  return token.charAt(0).toUpperCase() + token.slice(1);
}

/**
 * Turns a live destination model FQN (`system.ai.claude-sonnet-5-5`, `databricks-claude-opus-5-5`, etc.)
 * into a concise plain display name (`Sonnet 5.5`, `Opus 5.5`). Returns null when unparseable.
 */
export function formatModelDestinationDisplayName(dest: string | null | undefined): string | null {
  if (typeof dest !== 'string' || !dest.trim()) return null;
  let s = dest.trim();
  if (s.includes('.')) s = s.slice(s.lastIndexOf('.') + 1);
  s = s.replace(/^databricks[-_]/i, '');
  const claude = /^claude[-_](sonnet|opus|haiku)[-_](\d+)[-_](\d+)/i.exec(s);
  if (claude) {
    return `${titleCaseToken(claude[1].toLowerCase())} ${claude[2]}.${claude[3]}`;
  }
  const gpt = /^gpt[-_](\d+(?:[-_.]\d+)?)(?:[-_]([a-z0-9]+))?/i.exec(s);
  if (gpt) {
    const ver = gpt[1].replace(/_/g, '.').replace(/-/g, '.');
    return gpt[2] ? `GPT-${ver} ${gpt[2]}` : `GPT-${ver}`;
  }
  const gemini = /^gemini[-_](\d+(?:[-_.]\d+)?)[-_]([a-z]+)/i.exec(s);
  if (gemini) {
    return `Gemini ${gemini[1].replace(/[-_]/g, '.')} ${titleCaseToken(gemini[2].toLowerCase())}`;
  }
  return s || null;
}

/**
 * Produces ONE canonical plain display name per arm, used identically in the title,
 * result headline, study switcher, What else changed headers, and Tasks table headers.
 * Never invents model versions — uses `modelDisplayByService` (from live `/api/cc/parts`)
 * when available, otherwise falls back cleanly to `shortModel(model)`.
 */
export function formatPlainArmName(input: {
  model?: string | null;
  variant?: string | null;
  cardArm?: string | null;
  modelDisplayByService?: ReadonlyMap<string, string>;
  knownSkills?: ReadonlySet<string>;
  isReference?: boolean;
}): string {
  const rawShort = shortModel(input.model);
  const serviceShort =
    rawShort !== '—' && rawShort.split('.').length === 3 ? rawShort.slice(rawShort.lastIndexOf('.') + 1) : rawShort;
  const resolvedModel =
    (serviceShort !== '—' ? input.modelDisplayByService?.get(serviceShort) : undefined) ??
    (serviceShort !== '—' ? serviceShort : null);

  const rawArm = typeof input.cardArm === 'string' ? input.cardArm.trim() : '';
  const rawVariant = typeof input.variant === 'string' ? input.variant.trim() : '';
  const variantArmMatch = /(?:^|\+)arm:([^+]+)$/.exec(rawVariant);
  const slug =
    rawArm && rawArm.toLowerCase() !== 'current' && rawArm.toLowerCase() !== 'candidate'
      ? rawArm
      : variantArmMatch
        ? variantArmMatch[1].trim()
        : rawVariant && !rawVariant.startsWith('arm:')
          ? rawVariant
          : '';

  if (!slug || input.isReference) {
    if (resolvedModel) return resolvedModel;
    return input.isReference ? 'Reference' : 'Candidate';
  }

  // If we have a friendly model name (e.g. "Sonnet 5.5") and slug starts with the family token
  // (e.g. "sonnet-example" -> extra "example"), render "<Model> + <Skill> skill" (if known skill) or "<Model> + <extra>".
  if (resolvedModel) {
    const familyToken = resolvedModel.split(/\s+/)[0]?.toLowerCase() ?? '';
    const slugLower = slug.toLowerCase();
    let extra = slug;
    if (familyToken && slugLower.startsWith(`${familyToken}-`)) {
      extra = slug.slice(familyToken.length + 1);
    } else if (familyToken && slugLower === familyToken) {
      return resolvedModel;
    }
    if (extra) {
      const extraLower = extra.toLowerCase();
      if (input.knownSkills?.has(extraLower)) {
        return `${resolvedModel} + ${titleCaseToken(extraLower)} skill`;
      }
      if (resolvedModel !== serviceShort) {
        return `${resolvedModel} (${extra})`;
      }
      return `${resolvedModel} (${extra})`;
    }
    return resolvedModel;
  }

  return slug;
}

/** Plain comparison title (Cut 6), e.g. `Sonnet 5.5 + Example skill vs Sonnet 5.5 · example-evaluation (10 tasks)`. */
export function formatMeasurementTitle(input: {
  candLabel: string;
  refLabel?: string | null;
  suiteLabel: string;
  tasks?: number | null;
}): string {
  const comparison =
    input.refLabel && input.refLabel.trim() && input.refLabel.trim() !== input.candLabel.trim()
      ? `${input.candLabel} vs ${input.refLabel}`
      : input.candLabel;
  const taskCount = n(input.tasks);
  const tasksSuffix = taskCount !== null && taskCount > 0 ? ` (${Math.round(taskCount)} tasks)` : '';
  return `${comparison} · ${input.suiteLabel}${tasksSuffix}`;
}

/**
 * Cut 2 exact-equality rule: "no difference" means identical numeric values across
 * all present arms — ZERO invented threshold!
 */
export function isCheckUnchangedAcrossArms(scores: readonly (number | null)[]): boolean {
  const present = scores.filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  if (present.length < 2) return false;
  const first = present[0];
  return present.every((s) => s === first);
}

/**
 * Cut 3 plain numeric difference for a 0..1 check (percentage points, e.g. `+62.5 pts`, `+60 pts`, `−5 pts`, `0 pts`).
 * Guarantees a non-zero difference never rounds to `0 pts`.
 */
export function formatPlainCheckDiff(diff: number | null | undefined): string {
  if (typeof diff !== 'number' || !Number.isFinite(diff)) return '—';
  if (diff === 0) return '0 pts';
  const pts = diff * 100;
  const abs = Math.abs(pts);
  const sign = pts > 0 ? '+' : '−';
  if (abs < 0.05) return `${sign}<0.1 pts`;
  const roundedInt = Math.round(abs);
  if (Math.abs(abs - roundedInt) < 1e-6) return `${sign}${roundedInt} pts`;
  return `${sign}${abs.toFixed(1)} pts`;
}

export interface MultiArmInput {
  runId: string;
  label: string;
  isReference: boolean;
  metrics: ReadonlyArray<{ metric_name: string; avg_score: number; trial_count: number }>;
  telemetry: ArmTelemetryRow | null;
  passHatK: PassHatKSummary | null;
  cardTotalTokens?: string | null;
  cardToolCalls?: string | null;
  costPerPass?: number | null;
  costBasis?: CostBasisInput | null;
  /** Number of confirmed hack trials on this arm (excluded from per-pass denominators so they match the gate pass rate). */
  confirmedHackCount?: number;
  /** Gate-level pass@1 and valid_trials for exact post-hack pass counts when confirmedHackCount > 0. */
  gatePassAt1?: number | null;
  gateValidTrials?: number | null;
  descriptiveSuppressed?: boolean;
  comparisonWithheld?: boolean;
}

export interface MultiArmCell {
  runId: string;
  display: string;
  sub?: string;
  title?: string;
  /** Optional expanded breakdown (used on Agent time click-to-expand, Cut 7). */
  expandDetails?: string;
}

export interface MultiArmWhatElseRow {
  key: string;
  metricName?: string;
  label: string;
  subtitle?: string;
  subtitleTitle?: string;
  /** Single Trials column value (minimum across present arms for checks, or arm trial count). */
  trials: number | null;
  fewTrials?: boolean;
  armCells: MultiArmCell[];
  /** Plain numeric descriptive difference (`selectedCand - reference`), or null when unavailable/withheld. */
  diffDisplay: string | null;
  /** Optional paired 95% CI summary from `eval_gate_metric_cis` (report-only, plain text). */
  diffCiText?: string | null;
  note: string;
  unchanged?: boolean;
  /** Magnitude used to sort changed check rows descending. */
  sortSpread?: number;
}

export interface MultiArmWhatElseModel {
  arms: MultiArmInput[];
  referenceArm: MultiArmInput | null;
  candidateArms: MultiArmInput[];
  selectedCandidateRunId: string | null;
  hideDifferenceColumn: boolean;
  changedChecks: MultiArmWhatElseRow[];
  unchangedChecks: MultiArmWhatElseRow[];
  efficiency: MultiArmWhatElseRow[];
  behavior: MultiArmWhatElseRow[];
  totalMeasures: number;
}

export function buildMultiArmWhatElseChanged(input: {
  arms: readonly MultiArmInput[];
  selectedCandidateRunId?: string | null;
  comparisonWithheld: boolean;
  metricCis?: readonly GateMetricCiRow[];
}): MultiArmWhatElseModel {
  const visibleArms = input.arms.filter((a) => !a.descriptiveSuppressed);
  const refArm = visibleArms.find((a) => a.isReference) ?? null;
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

  const noIntervalNote = input.comparisonWithheld ? 'Descriptive only; comparison withheld.' : 'No interval yet.';

  // Index optional paired 95% CIs (including post-gate hack suppression & in-container provenance notices).
  const ciByMetric = new Map<string, GateMetricCiRow>();
  if (!input.comparisonWithheld && input.metricCis) {
    const targetRunId = selectedCandidate?.runId ?? refArm?.runId ?? null;
    for (const row of input.metricCis) {
      if (!targetRunId || row.run_id === targetRunId) {
        ciByMetric.set(row.metric_name, row);
      }
    }
  }

  // 1. Checks across ALL arms (Cut 1 + Cut 2 + Cut 3 + Cut 6 + Cut 7)
  const metricNames = new Set<string>();
  const armMetricMaps = orderedArms.map((arm) => {
    const map = new Map<string, { metric_name: string; avg_score: number; trial_count: number }>();
    for (const m of arm.metrics) {
      metricNames.add(m.metric_name);
      map.set(m.metric_name, m);
    }
    return map;
  });
  for (const name of ciByMetric.keys()) {
    metricNames.add(name);
  }

  const refIdx = refArm ? 0 : -1;
  const candIdx = selectedCandidate ? orderedArms.indexOf(selectedCandidate) : -1;

  const allCheckRows: MultiArmWhatElseRow[] = Array.from(metricNames).map((metricName) => {
    const ciRow = ciByMetric.get(metricName) ?? null;
    const ciSummary = ciRow ? formatMetricCiSummary(ciRow) : null;
    const scores: Array<number | null> = [];
    const trialCounts: number[] = [];
    const armCells: MultiArmCell[] = orderedArms.map((arm, idx) => {
      const m = armMetricMaps[idx].get(metricName);
      if (m && Number.isFinite(m.avg_score)) {
        scores.push(m.avg_score);
        if (Number.isFinite(m.trial_count) && m.trial_count >= 0) trialCounts.push(Math.round(m.trial_count));
        return { runId: arm.runId, display: pct(m.avg_score) };
      }
      if (
        ciRow &&
        ciRow.run_id === arm.runId &&
        typeof ciRow.arm_mean === 'number' &&
        Number.isFinite(ciRow.arm_mean)
      ) {
        scores.push(ciRow.arm_mean);
        if (typeof ciRow.cand_trials === 'number' && Number.isFinite(ciRow.cand_trials) && ciRow.cand_trials >= 0) {
          trialCounts.push(Math.round(ciRow.cand_trials));
        }
        return { runId: arm.runId, display: pct(ciRow.arm_mean) };
      }
      if (ciRow && arm.isReference && typeof ciRow.baseline_mean === 'number' && Number.isFinite(ciRow.baseline_mean)) {
        scores.push(ciRow.baseline_mean);
        return { runId: arm.runId, display: pct(ciRow.baseline_mean) };
      }
      scores.push(null);
      return { runId: arm.runId, display: '—' };
    });

    const trials =
      trialCounts.length > 0
        ? Math.min(...trialCounts)
        : ciRow && typeof ciRow.cand_trials === 'number' && Number.isFinite(ciRow.cand_trials)
          ? Math.round(ciRow.cand_trials)
          : null;
    const fewTrials = trials !== null && trials > 0 && trials < 10;
    const unchanged = isCheckUnchangedAcrossArms(scores);

    const presentScores = scores.filter((s): s is number => s !== null);
    const overallSpread = presentScores.length >= 2 ? Math.max(...presentScores) - Math.min(...presentScores) : 0;

    let diffVal: number | null = null;
    let diffCiText: string | null = null;
    if (!hideDifferenceColumn && refIdx >= 0 && candIdx >= 0) {
      const rScore = scores[refIdx];
      const cScore = scores[candIdx];
      if (rScore !== null && cScore !== null) {
        diffVal = cScore - rScore;
      }
    }
    if (refArm && !input.comparisonWithheld && ciSummary) {
      diffCiText = ciSummary.effectText;
    }

    const allPerfect = presentScores.length >= 2 && presentScores.every((s) => s >= 0.9999);
    const noteParts: string[] = [];
    if (ciSummary) {
      if (ciSummary.kindBadge) noteParts.push(ciSummary.kindBadge);
      if (ciSummary.directionHint) noteParts.push(ciSummary.directionHint);
      if (ciSummary.provenanceNote) noteParts.push(ciSummary.provenanceNote);
      if (refArm && hideDifferenceColumn && ciSummary.effectText) noteParts.push(ciSummary.effectText);
      noteParts.push(`${ciSummary.sampleText} · ${ciSummary.multiplicityNote}`);
    } else if (!hideDifferenceColumn && allPerfect) {
      noteParts.push('Every trial passed in all arms.');
    } else {
      noteParts.push(noIntervalNote);
    }

    return {
      key: `metric:${metricName}`,
      metricName,
      label: stripMetricPrefix(metricName),
      trials,
      fewTrials,
      armCells,
      diffDisplay: hideDifferenceColumn ? null : formatPlainCheckDiff(diffVal),
      diffCiText,
      note: noteParts.join(' · '),
      unchanged,
      sortSpread: diffVal !== null ? Math.max(Math.abs(diffVal), overallSpread) : overallSpread,
    };
  });

  const changedChecks = allCheckRows.filter((r) => !r.unchanged);
  const unchangedChecks = allCheckRows
    .filter((r) => Boolean(r.unchanged))
    .sort((a, b) => a.label.localeCompare(b.label));

  if (hideDifferenceColumn) {
    // Kit §8.3: on Incomplete / single-arm views, never rank checks by between-arm difference.
    changedChecks.sort((a, b) => a.label.localeCompare(b.label));
  } else {
    changedChecks.sort((a, b) => {
      const ds = (b.sortSpread ?? 0) - (a.sortSpread ?? 0);
      if (Math.abs(ds) > 1e-9) return ds;
      return a.label.localeCompare(b.label);
    });
  }

  // Helper: single Trials value across arms for telemetry rows
  const armTrialCounts = orderedArms
    .map((a) => n(a.telemetry?.trial_count))
    .filter((v): v is number => v !== null && v > 0);
  const telemetryTrials = armTrialCounts.length > 0 ? Math.min(...armTrialCounts) : null;

  // 2. Efficiency across ALL arms
  const efficiency: MultiArmWhatElseRow[] = [];

  const confirmedHacksByArm = orderedArms.map((a) =>
    typeof a.confirmedHackCount === 'number' && Number.isFinite(a.confirmedHackCount)
      ? Math.max(0, Math.round(a.confirmedHackCount))
      : 0
  );
  const hackExclusionCaption = (hacks: number): string | null =>
    hacks > 0 ? `excludes ${hacks} confirmed ${hacks === 1 ? 'hack' : 'hacks'}` : null;

  // Exclude confirmed-hack trials from per-pass denominators so Tokens/pass and Cost/pass match the gate's pass rate.
  const passesByArm = orderedArms.map((a, idx) => {
    const rawPasses = a.passHatK?.totalPasses ?? n(a.telemetry?.pass_count);
    const hacks = confirmedHacksByArm[idx];
    if (hacks <= 0) return rawPasses;
    const gateP = n(a.gatePassAt1);
    const gateN = n(a.gateValidTrials);
    if (gateP !== null && gateN !== null && gateN > 0) {
      const gatePasses = Math.max(0, Math.round(gateP * gateN));
      return rawPasses !== null ? Math.min(rawPasses, gatePasses) : gatePasses;
    }
    return rawPasses !== null ? Math.max(0, rawPasses - hacks) : null;
  });
  const tokensPerPassByArm = orderedArms.map((a, idx) => {
    const passes = passesByArm[idx];
    return a.telemetry?.total_tokens_sum && passes && passes > 0 ? a.telemetry.total_tokens_sum / passes : null;
  });

  if (tokensPerPassByArm.some((v) => v !== null)) {
    const r5Note =
      refArm && selectedCandidate
        ? formatPerSuccessFloorNote({
            refLabel: refArm.label,
            candLabel: selectedCandidate.label,
            refPasses: passesByArm[refIdx] ?? null,
            refPassingTasks: refArm.passHatK?.passingTasks ?? null,
            candPasses: passesByArm[candIdx] ?? null,
            candPassingTasks: selectedCandidate.passHatK?.passingTasks ?? null,
            comparisonWithheld: hideDifferenceColumn,
          })
        : noIntervalNote;

    const r5Met =
      !hideDifferenceColumn &&
      refArm &&
      selectedCandidate &&
      passesByArm[refIdx] !== null &&
      passesByArm[candIdx] !== null &&
      refArm.passHatK !== null &&
      selectedCandidate.passHatK !== null &&
      meetsPerSuccessRatioFloor({
        refPasses: passesByArm[refIdx],
        refPassingTasks: refArm.passHatK.passingTasks,
        candPasses: passesByArm[candIdx],
        candPassingTasks: selectedCandidate.passHatK.passingTasks,
      });

    const tokPassDiff =
      r5Met && tokensPerPassByArm[refIdx] !== null && tokensPerPassByArm[candIdx] !== null
        ? (() => {
            const d = tokensPerPassByArm[candIdx] - tokensPerPassByArm[refIdx];
            if (d === 0) return '0';
            return `${d > 0 ? '+' : '−'}${formatCompactTokens(Math.abs(d))}`;
          })()
        : null;

    efficiency.push({
      key: 'tokens-per-pass',
      label: 'Tokens per passing trial',
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => {
        const subParts: string[] = [];
        if (passesByArm[idx] !== null) {
          subParts.push(`${Math.round(passesByArm[idx])} ${passesByArm[idx] === 1 ? 'pass' : 'passes'}`);
        }
        const hackCap = hackExclusionCaption(confirmedHacksByArm[idx]);
        if (hackCap) subParts.push(hackCap);
        return {
          runId: arm.runId,
          display: formatCompactTokens(tokensPerPassByArm[idx]),
          sub: subParts.length > 0 ? subParts.join(' · ') : undefined,
        };
      }),
      diffDisplay: hideDifferenceColumn ? null : (tokPassDiff ?? '—'),
      note: r5Note,
    });
  }

  const totalTokByArm = orderedArms.map(
    (a) => parseNumericCardLabel(a.cardTotalTokens) ?? n(a.telemetry?.avg_total_tokens)
  );
  if (totalTokByArm.some((v) => v !== null)) {
    const diffVal =
      !hideDifferenceColumn &&
      refIdx >= 0 &&
      candIdx >= 0 &&
      totalTokByArm[refIdx] !== null &&
      totalTokByArm[candIdx] !== null
        ? totalTokByArm[candIdx] - totalTokByArm[refIdx]
        : null;
    efficiency.push({
      key: 'total-tokens',
      label: 'Total tokens per trial',
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => ({
        runId: arm.runId,
        display: formatCompactTokens(totalTokByArm[idx]),
      })),
      diffDisplay: hideDifferenceColumn
        ? null
        : diffVal === null
          ? '—'
          : diffVal === 0
            ? '0'
            : `${diffVal > 0 ? '+' : '−'}${formatCompactTokens(Math.abs(diffVal))}`,
      note: noIntervalNote,
    });
  }

  const outTokByArm = orderedArms.map((a) => n(a.telemetry?.avg_output_tokens));
  if (outTokByArm.some((v) => v !== null)) {
    const diffVal =
      !hideDifferenceColumn &&
      refIdx >= 0 &&
      candIdx >= 0 &&
      outTokByArm[refIdx] !== null &&
      outTokByArm[candIdx] !== null
        ? outTokByArm[candIdx] - outTokByArm[refIdx]
        : null;
    efficiency.push({
      key: 'output-tokens',
      label: 'Output tokens per trial',
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => ({
        runId: arm.runId,
        display: formatCompactTokens(outTokByArm[idx]),
      })),
      diffDisplay: hideDifferenceColumn
        ? null
        : diffVal === null
          ? '—'
          : diffVal === 0
            ? '0'
            : `${diffVal > 0 ? '+' : '−'}${formatCompactTokens(Math.abs(diffVal))}`,
      note: noIntervalNote,
    });
  }

  // Agent time (Cut 7: shows median only; full p95/setup/grading/wall breakdown expands on click!)
  if (orderedArms.some((a) => a.telemetry !== null)) {
    const hasAgentTime = orderedArms.some((a) => n(a.telemetry?.agent_p50_sec) !== null);
    const medianSecByArm = orderedArms.map((a) => {
      const t = a.telemetry;
      if (!t) return null;
      return hasAgentTime ? (n(t.agent_p50_sec) ?? n(t.p50_sec)) : n(t.p50_sec);
    });
    const diffSec =
      !hideDifferenceColumn &&
      refIdx >= 0 &&
      candIdx >= 0 &&
      medianSecByArm[refIdx] !== null &&
      medianSecByArm[candIdx] !== null
        ? medianSecByArm[candIdx] - medianSecByArm[refIdx]
        : null;

    efficiency.push({
      key: 'agent-time',
      label: hasAgentTime ? 'Agent time per trial' : 'Trial time (median)',
      subtitle: hasAgentTime ? 'Median (click to expand breakdown)' : 'Median, includes setup and grading',
      trials: telemetryTrials,
      armCells: orderedArms.map((arm) => {
        const t = arm.telemetry;
        if (!t) return { runId: arm.runId, display: '—' };
        const agentP50 = n(t.agent_p50_sec);
        const agentP95 = n(t.agent_p95_sec);
        if (agentP50 !== null) {
          const parts: string[] = [];
          if (agentP95 !== null) parts.push(`p95 ${durationSec(agentP95)}`);
          const setup = n(t.setup_p50_sec);
          const ver = n(t.verifier_p50_sec);
          if (setup !== null) parts.push(`setup ${durationSec(setup)}`);
          if (ver !== null) parts.push(`grading ${durationSec(ver)}`);
          parts.push(`wall ${durationSec(t.p50_sec)}`);
          return { runId: arm.runId, display: durationSec(agentP50), expandDetails: parts.join(', ') };
        }
        return {
          runId: arm.runId,
          display: durationSec(t.p50_sec),
          expandDetails:
            t.p95_sec !== null
              ? `p95 ${durationSec(t.p95_sec)} (includes setup and grading)`
              : 'includes setup and grading',
        };
      }),
      diffDisplay: hideDifferenceColumn
        ? null
        : diffSec === null
          ? '—'
          : Math.round(diffSec) === 0
            ? '0s'
            : `${diffSec > 0 ? '+' : '−'}${durationSec(Math.abs(diffSec))}`,
      note: noIntervalNote,
    });
  }

  const stepsByArm = orderedArms.map((a) => n(a.telemetry?.avg_agent_steps));
  if (stepsByArm.some((v) => v !== null)) {
    const diffVal =
      !hideDifferenceColumn &&
      refIdx >= 0 &&
      candIdx >= 0 &&
      stepsByArm[refIdx] !== null &&
      stepsByArm[candIdx] !== null
        ? stepsByArm[candIdx] - stepsByArm[refIdx]
        : null;
    efficiency.push({
      key: 'steps',
      label: 'Steps per trial',
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => ({
        runId: arm.runId,
        display: stepsByArm[idx] !== null ? stepsByArm[idx].toFixed(1) : '—',
      })),
      diffDisplay: hideDifferenceColumn
        ? null
        : diffVal === null
          ? '—'
          : Math.abs(diffVal) < 0.05
            ? '0'
            : `${diffVal > 0 ? '+' : '−'}${Math.abs(diffVal).toFixed(1)}`,
      note: noIntervalNote,
    });
  }

  const toolsByArm = orderedArms.map((a) => parseNumericCardLabel(a.cardToolCalls) ?? n(a.telemetry?.avg_tool_calls));
  if (toolsByArm.some((v) => v !== null)) {
    const diffVal =
      !hideDifferenceColumn &&
      refIdx >= 0 &&
      candIdx >= 0 &&
      toolsByArm[refIdx] !== null &&
      toolsByArm[candIdx] !== null
        ? toolsByArm[candIdx] - toolsByArm[refIdx]
        : null;
    efficiency.push({
      key: 'tool-calls',
      label: 'Tool calls per trial',
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => ({
        runId: arm.runId,
        display: toolsByArm[idx] !== null ? toolsByArm[idx].toFixed(1) : '—',
      })),
      diffDisplay: hideDifferenceColumn
        ? null
        : diffVal === null
          ? '—'
          : Math.abs(diffVal) < 0.05
            ? '0'
            : `${diffVal > 0 ? '+' : '−'}${Math.abs(diffVal).toFixed(1)}`,
      note: noIntervalNote,
    });
  }

  const fmtCost = (v: number | null | undefined): string => {
    const x = n(v);
    if (x === null || x <= 0) return 'Unknown';
    return `$${x.toFixed(2)}`;
  };
  if (orderedArms.some((a) => n(a.costPerPass) !== null)) {
    const bases = orderedArms.map((a) => parseCostBasis(a.costBasis));
    const candBasis = candIdx >= 0 ? bases[candIdx] : bases[0];
    const activeBasis = candBasis?.basisLabel ?? bases.find((b) => b.basisLabel)?.basisLabel ?? null;
    const r5Note =
      refArm && selectedCandidate
        ? formatPerSuccessFloorNote({
            refLabel: refArm.label,
            candLabel: selectedCandidate.label,
            refPasses: passesByArm[refIdx] ?? null,
            refPassingTasks: refArm.passHatK?.passingTasks ?? null,
            candPasses: passesByArm[candIdx] ?? null,
            candPassingTasks: selectedCandidate.passHatK?.passingTasks ?? null,
            comparisonWithheld: hideDifferenceColumn,
          })
        : noIntervalNote;

    const r5Met =
      !hideDifferenceColumn &&
      refArm &&
      selectedCandidate &&
      passesByArm[refIdx] !== null &&
      passesByArm[candIdx] !== null &&
      refArm.passHatK !== null &&
      selectedCandidate.passHatK !== null &&
      meetsPerSuccessRatioFloor({
        refPasses: passesByArm[refIdx],
        refPassingTasks: refArm.passHatK.passingTasks,
        candPasses: passesByArm[candIdx],
        candPassingTasks: selectedCandidate.passHatK.passingTasks,
      });

    const refCost = refIdx >= 0 ? n(orderedArms[refIdx].costPerPass) : null;
    const candCost = candIdx >= 0 ? n(orderedArms[candIdx].costPerPass) : null;
    const costDiff =
      r5Met && refCost !== null && refCost > 0 && candCost !== null && candCost > 0
        ? (() => {
            const d = candCost - refCost;
            if (Math.abs(d) < 0.005) return '$0.00';
            return `${d > 0 ? '+' : '−'}$${Math.abs(d).toFixed(2)}`;
          })()
        : null;

    efficiency.push({
      key: 'cost-per-pass',
      label: 'Cost per passing trial',
      subtitle: activeBasis ?? 'Shown as Unknown when unpriced',
      subtitleTitle: candBasis?.tooltip ?? bases.find((b) => b.tooltip)?.tooltip ?? undefined,
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => {
        const b = bases[idx];
        const parts: string[] = [];
        if (passesByArm[idx] !== null) {
          parts.push(`${Math.round(passesByArm[idx])} ${passesByArm[idx] === 1 ? 'pass' : 'passes'}`);
        }
        const hackCap = hackExclusionCaption(confirmedHacksByArm[idx]);
        if (hackCap) parts.push(hackCap);
        if (b.coverageLabel) parts.push(b.coverageLabel);
        else if (b.basisLabel && b.basisLabel !== activeBasis) parts.push(b.basisLabel);
        return {
          runId: arm.runId,
          display: fmtCost(arm.costPerPass),
          sub: parts.length > 0 ? parts.join(' · ') : undefined,
          title: b.tooltip ?? undefined,
        };
      }),
      diffDisplay: hideDifferenceColumn ? null : (costDiff ?? '—'),
      note: r5Note,
    });
  }

  // 3. Behavior across ALL arms
  const behavior: MultiArmWhatElseRow[] = [];
  const ratePct = (
    num: number | null | undefined,
    den: number | null | undefined
  ): { display: string; rate: number | null; sub?: string } => {
    const a = n(num);
    const b = n(den);
    if (a === null || b === null || b <= 0) return { display: '—', rate: null };
    return {
      display: `${((a / b) * 100).toFixed(1)}%`,
      rate: a / b,
      sub: `${count(a)} of ${count(b)}`,
    };
  };

  if (orderedArms.some((a) => (n(a.telemetry?.command_calls_sum) ?? 0) > 0)) {
    const rates = orderedArms.map((a) => ratePct(a.telemetry?.command_failures_sum, a.telemetry?.command_calls_sum));
    const diffVal =
      !hideDifferenceColumn &&
      refIdx >= 0 &&
      candIdx >= 0 &&
      rates[refIdx].rate !== null &&
      rates[candIdx].rate !== null
        ? rates[candIdx].rate - rates[refIdx].rate
        : null;
    behavior.push({
      key: 'failed-commands',
      label: 'Failed commands',
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => ({
        runId: arm.runId,
        display: rates[idx].display,
        sub: rates[idx].sub,
      })),
      diffDisplay: hideDifferenceColumn ? null : formatPlainCheckDiff(diffVal),
      note: noIntervalNote,
    });
  }

  if (orderedArms.some((a) => (n(a.telemetry?.tool_calls_sum) ?? 0) > 0)) {
    const rates = orderedArms.map((a) => ratePct(a.telemetry?.tool_hallucinations_sum, a.telemetry?.tool_calls_sum));
    const diffVal =
      !hideDifferenceColumn &&
      refIdx >= 0 &&
      candIdx >= 0 &&
      rates[refIdx].rate !== null &&
      rates[candIdx].rate !== null
        ? rates[candIdx].rate - rates[refIdx].rate
        : null;
    behavior.push({
      key: 'tool-hallucinations',
      label: "Calls to tools that don't exist",
      trials: telemetryTrials,
      armCells: orderedArms.map((arm, idx) => ({
        runId: arm.runId,
        display: rates[idx].display,
        sub: rates[idx].sub,
      })),
      diffDisplay: hideDifferenceColumn ? null : formatPlainCheckDiff(diffVal),
      note: noIntervalNote,
    });
  }

  const totalMeasures = changedChecks.length + unchangedChecks.length + efficiency.length + behavior.length;
  return {
    arms: orderedArms,
    referenceArm: refArm,
    candidateArms,
    selectedCandidateRunId: selectedCandidate?.runId ?? null,
    hideDifferenceColumn,
    changedChecks,
    unchangedChecks,
    efficiency,
    behavior,
    totalMeasures,
  };
}

// ============================================================================
// One-line "What we're testing" description under the measurement title
// (owner 2026-12-10 21:35Z): built strictly from gate/arm data, zero free text.
// ============================================================================

export type ChangedDimension = 'model' | 'skill' | 'policy' | 'mcp' | 'harness_version' | 'settings';

const DIFFERS_IN_RE = /\bwhich\s+differs\s+in\s+([^.;]+)/i;

const LABEL_ADDED_SKILL_RE = /\+\s+[^+]+\bskill\b/i;
const LABEL_ADDED_MCP_RE = /\+\s+[^+]+\b(?:mcp(?:\s+server)?|server)\b/i;

function isPureListAddition(
  refItems: readonly string[] | null | undefined,
  candItems: readonly string[] | null | undefined
): boolean | null {
  if (!refItems && !candItems) return null;
  const refNorm = Array.from(new Set((refItems ?? []).map((s) => s.trim()).filter(Boolean)));
  const candNorm = Array.from(new Set((candItems ?? []).map((s) => s.trim()).filter(Boolean)));
  const candSet = new Set(candNorm);
  return candNorm.length > refNorm.length && refNorm.every((item) => candSet.has(item));
}

/**
 * Extracts what a candidate arm changes relative to the reference arm from gate
 * `"compared with ..., which differs in ..."` reasons plus arm model/label facts.
 */
export function extractArmChangedDimensions(input: {
  refModel?: string | null;
  candModel?: string | null;
  refLabel: string;
  candLabel: string;
  candReasons?: string | readonly unknown[] | null;
  refSkills?: readonly string[] | null;
  candSkills?: readonly string[] | null;
  refMcpServers?: readonly string[] | null;
  candMcpServers?: readonly string[] | null;
}): ChangedDimension[] {
  const found = new Set<ChangedDimension>();
  const lines = reasonLines(input.candReasons);
  let sawVariantOnly = false;

  for (const line of lines) {
    const m = DIFFERS_IN_RE.exec(line);
    if (!m) continue;
    const rawTokens = m[1]
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    for (const tok of rawTokens) {
      if (tok === 'model') found.add('model');
      else if (tok === 'skills' || tok === 'skill') found.add('skill');
      else if (tok === 'policy_digest' || tok === 'policy') found.add('policy');
      else if (tok === 'mcp_servers' || tok === 'mcp') found.add('mcp');
      else if (tok === 'harness_version') found.add('harness_version');
      else if (tok === 'variant') sawVariantOnly = true;
    }
  }

  // Fallback / cross-check from explicit arm model, skill, and MCP data when gate reasons are absent.
  const refM = (input.refModel ?? '').trim();
  const candM = (input.candModel ?? '').trim();
  if (refM && candM && refM !== candM) {
    found.add('model');
  }
  const candHasSkillSuffix = LABEL_ADDED_SKILL_RE.test(input.candLabel.trim());
  const refHasSkillSuffix = LABEL_ADDED_SKILL_RE.test(input.refLabel.trim());
  if (candHasSkillSuffix && !refHasSkillSuffix) {
    found.add('skill');
  }
  if (input.refSkills || input.candSkills) {
    const refS = Array.from(new Set((input.refSkills ?? []).map((s) => s.trim()).filter(Boolean)))
      .sort()
      .join(',');
    const candS = Array.from(new Set((input.candSkills ?? []).map((s) => s.trim()).filter(Boolean)))
      .sort()
      .join(',');
    if (refS !== candS) found.add('skill');
  }
  const candHasMcpSuffix = LABEL_ADDED_MCP_RE.test(input.candLabel.trim());
  const refHasMcpSuffix = LABEL_ADDED_MCP_RE.test(input.refLabel.trim());
  if (candHasMcpSuffix && !refHasMcpSuffix) {
    found.add('mcp');
  }
  if (input.refMcpServers || input.candMcpServers) {
    const refMcp = Array.from(new Set((input.refMcpServers ?? []).map((s) => s.trim()).filter(Boolean)))
      .sort()
      .join(',');
    const candMcp = Array.from(new Set((input.candMcpServers ?? []).map((s) => s.trim()).filter(Boolean)))
      .sort()
      .join(',');
    if (refMcp !== candMcp) found.add('mcp');
  }

  if (found.size === 0 && sawVariantOnly) {
    found.add('settings');
  }

  const order: ChangedDimension[] = ['model', 'skill', 'policy', 'mcp', 'harness_version', 'settings'];
  return order.filter((d) => found.has(d));
}

function formatDimensionShortAction(
  dim: ChangedDimension,
  options?: { skillPurelyAdded?: boolean; mcpPurelyAdded?: boolean }
): string {
  switch (dim) {
    case 'model':
      return 'model changed';
    case 'skill':
      return options?.skillPurelyAdded ? 'skill added' : 'skill changed';
    case 'policy':
      return 'policy changed';
    case 'mcp':
      return options?.mcpPurelyAdded ? 'MCP server added' : 'MCP tools changed';
    case 'harness_version':
      return 'harness version changed';
    case 'settings':
      return 'settings changed';
  }
}

function formatDimensionNoun(dim: ChangedDimension): string {
  switch (dim) {
    case 'model':
      return 'model';
    case 'skill':
      return 'skill';
    case 'policy':
      return 'policy';
    case 'mcp':
      return 'MCP tools';
    case 'harness_version':
      return 'harness version';
    case 'settings':
      return 'settings';
  }
}

/**
 * Plain-words rendering of `card.pre_registered_claim` (`gate.py:1091`).
 * Returns null for absent/unknown legacy values — NEVER guesses a claim.
 */
export function formatPreRegisteredClaimPlain(
  claim: string | null | undefined,
  margin: number | null | undefined
): string | null {
  const norm = typeof claim === 'string' ? claim.trim().toLowerCase() : '';
  if (norm === 'better') {
    return 'a gain whose whole 95% interval is above zero';
  }
  if (norm === 'safe') {
    const m = n(margin);
    if (m !== null && m > 0) {
      return `no drop larger than the ${Math.round(m * 100)}-point margin`;
    }
    return 'no drop larger than the safety margin';
  }
  return null;
}

export interface WhatWereTestingArm {
  label: string;
  model?: string | null;
  reasons?: string | readonly unknown[] | null;
  skills?: readonly string[] | null;
  mcpServers?: readonly string[] | null;
}

/**
 * Builds the data-only one-line "What we're testing:" summary shown directly beneath the measurement title.
 * Returns null when no reference comparison arm exists (standalone single-arm run).
 */
export function buildWhatWereTestingLine(input: {
  referenceArm: WhatWereTestingArm | null;
  candidateArms: readonly WhatWereTestingArm[];
  suiteLabel: string;
  harness?: string | null;
  tasks?: number | null;
  validTrials?: number | null;
  preRegisteredClaim?: string | null;
  margin?: number | null;
}): string | null {
  if (!input.referenceArm || input.candidateArms.length === 0) return null;

  const ref = input.referenceArm;
  const cands = input.candidateArms;
  const taskCount = n(input.tasks);
  const validTrials = n(input.validTrials);
  const attemptsPerTask =
    taskCount !== null && taskCount > 0 && validTrials !== null && validTrials > 0
      ? Math.round(validTrials / taskCount)
      : null;

  const suiteTasksPhrase =
    taskCount !== null && taskCount > 0
      ? `${input.suiteLabel}'s ${Math.round(taskCount)} ${Math.round(taskCount) === 1 ? 'task' : 'tasks'}`
      : input.suiteLabel;

  const attemptsPhrase =
    attemptsPerTask !== null && attemptsPerTask > 0
      ? `Same tasks, ${attemptsPerTask} ${attemptsPerTask === 1 ? 'attempt' : 'attempts'} each`
      : 'Same tasks';

  const claimPlain = formatPreRegisteredClaimPlain(input.preRegisteredClaim, input.margin);
  const goalSentence = claimPlain ? ` Goal set before the run: ${claimPlain}.` : '';

  const harnessRaw = formatHarnessDisplayName(input.harness);
  const harnessPhrase = harnessRaw !== '—' ? harnessRaw : 'the agent';

  if (cands.length === 1) {
    const cand = cands[0];
    const dims = extractArmChangedDimensions({
      refModel: ref.model,
      candModel: cand.model,
      refLabel: ref.label,
      candLabel: cand.label,
      candReasons: cand.reasons,
      refSkills: ref.skills,
      candSkills: cand.skills,
      refMcpServers: ref.mcpServers,
      candMcpServers: cand.mcpServers,
    });

    let differsClause = '';
    let joinedNouns = '';
    if (dims.length === 1) {
      const noun = formatDimensionNoun(dims[0]);
      const verb = noun.endsWith('s') ? 'differ' : 'differs';
      joinedNouns = noun;
      differsClause = `; only the ${noun} ${verb}`;
    } else if (dims.length >= 2) {
      const nouns = dims.map(formatDimensionNoun);
      joinedNouns =
        nouns.length === 2
          ? `${nouns[0]} and ${nouns[1]}`
          : `${nouns.slice(0, -1).join(', ')}, and ${nouns[nouns.length - 1]}`;
      differsClause = `; ${joinedNouns} differ`;
    }

    const addedSkillMatch = /\+\s+(.+?)\s*$/i.exec(cand.label.trim());
    let questionSubject: string;
    if (dims.length === 1 && dims[0] === 'skill' && addedSkillMatch) {
      const skillPhrase = addedSkillMatch[1].trim();
      const withSkillWord = /\bskill$/i.test(skillPhrase) ? skillPhrase : `${skillPhrase} skill`;
      questionSubject = `adding the ${withSkillWord} to ${ref.label}`;
    } else if (cand.label.trim() !== ref.label.trim()) {
      questionSubject = `switching from ${ref.label} to ${cand.label}`;
    } else if (joinedNouns) {
      questionSubject = `changing ${joinedNouns} on ${ref.label}`;
    } else {
      questionSubject = `updating ${ref.label}`;
    }

    return `What we're testing: does ${questionSubject} change how often ${harnessPhrase} gets ${suiteTasksPhrase} right? ${attemptsPhrase}${differsClause}.${goalSentence}`;
  }

  // 3+ arms (2+ candidates vs reference)
  const countWord = cands.length === 2 ? 'two' : cands.length === 3 ? 'three' : String(cands.length);
  const candDescriptions = cands.map((cand) => {
    const dims = extractArmChangedDimensions({
      refModel: ref.model,
      candModel: cand.model,
      refLabel: ref.label,
      candLabel: cand.label,
      candReasons: cand.reasons,
      refSkills: ref.skills,
      candSkills: cand.skills,
      refMcpServers: ref.mcpServers,
      candMcpServers: cand.mcpServers,
    });
    if (dims.length === 0) return cand.label;
    const skillPureFromLists = isPureListAddition(ref.skills, cand.skills);
    const skillPurelyAdded =
      skillPureFromLists !== null
        ? skillPureFromLists
        : LABEL_ADDED_SKILL_RE.test(cand.label.trim()) && !LABEL_ADDED_SKILL_RE.test(ref.label.trim());
    const mcpPureFromLists = isPureListAddition(ref.mcpServers, cand.mcpServers);
    const mcpPurelyAdded =
      mcpPureFromLists !== null
        ? mcpPureFromLists
        : LABEL_ADDED_MCP_RE.test(cand.label.trim()) && !LABEL_ADDED_MCP_RE.test(ref.label.trim());
    return `${cand.label} (${dims.map((d) => formatDimensionShortAction(d, { skillPurelyAdded, mcpPurelyAdded })).join(', ')})`;
  });
  const listText =
    candDescriptions.length === 2
      ? `${candDescriptions[0]}, and ${candDescriptions[1]}`
      : `${candDescriptions.slice(0, -1).join(', ')}, and ${candDescriptions[candDescriptions.length - 1]}`;

  return `What we're testing: do ${countWord} setups beat ${ref.label} on ${suiteTasksPhrase} — ${listText}? ${attemptsPhrase}.${goalSentence}`;
}
