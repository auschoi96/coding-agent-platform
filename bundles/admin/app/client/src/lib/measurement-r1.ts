// Fable R1 Measurement Detail data helpers (2026-12-10 09:03Z + 10:06Z + Austin R3 08:59Z).
// Pure functions for:
// - Reading gate-row labels (`card.task_movement`, `card.total_tokens_per_trial`, `card.tool_calls_per_trial`)
//   with descriptive fallback from `harbor_trials` aggregates (`eval_arm_latency`, `eval_run_task_rates`).
// - Computing pass^k ("Tasks where every attempt passes"), descriptive task movement (+N/=M/-K),
//   and "Tasks with a different result" (regressions first).
// - Enforcing Fable's R5 floor (>= 10 passes across >= 5 tasks per arm) on per-success ratios.
// - Formatting the single reliability/integrity summary sentence.

import { count, durationSec, n, pct } from '@/lib/format';
import { parseCostBasis, type CostBasisInput } from '@/lib/cost-basis';
import { meetsPerSuccessRatioFloor } from '@/lib/evals-study';
import { parseReviewProvenance } from '@/lib/wp38-display';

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

/**
 * Single reliability & integrity sentence for the R1 measurement-detail view.
 */
export function buildReliabilityIntegritySentence(input: {
  excludedTrials: number | null | undefined;
  cardReviewProvenance: string | null | undefined;
  hasFallback: boolean;
  passingPendingIntegrityCount?: number | null;
}): { sentence: string; isClean: boolean } {
  const excl = Math.max(0, Math.round(n(input.excludedTrials) ?? 0));
  const prov = parseReviewProvenance(input.cardReviewProvenance);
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

  if (prov && prov.kind === 'counts') {
    const total = prov.human + prov.rule + prov.expired + prov.pending;
    if (total > 0) {
      if (prov.pending > 0 || prov.expired > 0) {
        isClean = false;
        const waiting = prov.pending + prov.expired;
        parts.push(
          `${total} ${total === 1 ? 'trial was' : 'trials were'} flagged for integrity review (${waiting} still awaiting review).`
        );
      } else {
        parts.push(
          `${total} ${total === 1 ? 'trial was' : 'trials were'} flagged for integrity review, and all ${total} were cleared.`
        );
      }
    }
  } else if (input.passingPendingIntegrityCount && input.passingPendingIntegrityCount > 0) {
    isClean = false;
    parts.push(
      `${input.passingPendingIntegrityCount} passing ${input.passingPendingIntegrityCount === 1 ? 'trial is' : 'trials are'} awaiting integrity review.`
    );
  } else {
    parts.push('No integrity flags pending.');
  }

  return { sentence: parts.join(' '), isClean };
}
