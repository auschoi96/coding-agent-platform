import { ago, costPerPass, count, durationSec, escapeInvisibleChars, gateVerdict, money, pct } from '@/lib/format';

export interface ValueHeadlineGateRow {
  suite: string | null;
  suite_slug: string;
  run_id: string;
  verdict: string;
  pass_at_1: number;
  baseline_pass_at_1: number | null;
  delta: number | null;
  est_list_cost_per_success: number | null;
  gated_at: string;
  valid_trials?: number | null;
  tasks?: number | null;
  card_verdict: string | null;
  card_better?: string | null;
  card_costs_more: string | null;
  p50_sec: number | null;
  trial_count: number | null;
}

export interface ValueHeadlineObservedUsage {
  hasAnyActivity: boolean;
  activeDevs7d: number;
  humanSessions7d: number;
  costPerActiveDevDay: number | null;
}

export type ValueHeadlineKind =
  | 'better'
  | 'safe_positive'
  | 'safe_steady'
  | 'no_baseline'
  | 'inconclusive'
  | 'worse'
  | 'broken';

export interface ValueHeadlineItem {
  suite: string;
  suiteSlug: string;
  subject: string;
  runId: string;
  gatedAt: string;
  kind: ValueHeadlineKind;
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  verdictLabel: string;
  sentence: string;
  nextActionLabel: string | null;
  nextActionTo: string | null;
  estListCostLabel: string;
  medianTimeLabel: string | null;
  showVerdictInMeta: boolean;
  evalMetaLabel: string;
  linkedChangeId: string | null;
  costsMoreReason: string | null;
}

export type ValueHeadlineModel =
  | {
      state: 'empty';
      observedLine: string | null;
    }
  | {
      state: 'starter_only';
      sentence: string;
      estListCostLabel: string;
      medianTimeLabel: string | null;
      evalMetaLabel: string;
      observedLine: string | null;
    }
  | {
      state: 'ready';
      items: ValueHeadlineItem[];
      overflowCount: number;
      observedLine: string | null;
    };

const STARTER_SUITE_RE = /^(?:smoke|starter|canary|calibrated|core|default)(?:[-_].*)?$/i;

export const MAX_HEADLINE_ROWS = 3;

function formatSignedPts(delta: number): string {
  const pts = Math.round(delta * 100);
  if (pts > 0) return `+${pts} pts`;
  if (pts < 0) return `${pts} pts`;
  return '0 pts';
}

function formatMeasuredTrials(trials: number | null, tasks: number | null): string {
  if (trials === null || !Number.isFinite(trials)) return 'measured trials unavailable';
  if (tasks !== null && Number.isFinite(tasks) && tasks > 0) {
    return `measured on ${count(trials)} trials across ${count(tasks)} ${tasks === 1 ? 'task' : 'tasks'}`;
  }
  return `measured on ${count(trials)} ${trials === 1 ? 'trial' : 'trials'}`;
}

export function formatObservedUsageLine(usage: ValueHeadlineObservedUsage | null | undefined): string | null {
  if (!usage || !usage.hasAnyActivity) return null;
  const devLabel = usage.activeDevs7d === 1 ? 'active developer' : 'active developers';
  const sessionLabel = usage.humanSessions7d === 1 ? 'session' : 'sessions';
  const spendPart =
    usage.costPerActiveDevDay !== null
      ? `${money(usage.costPerActiveDevDay)} per active developer-day`
      : 'unknown spend per active developer-day';
  return `Observed (last 7 days): ${count(usage.activeDevs7d)} ${devLabel} · ${count(usage.humanSessions7d)} ${sessionLabel} · ${spendPart}.`;
}

function isStarterSuite(suiteSlug: string, workTypeTags: string[]): boolean {
  if (workTypeTags.length > 0) return false;
  const slug = suiteSlug.trim();
  return slug === '' || STARTER_SUITE_RE.test(slug);
}

function priorityForKind(kind: ValueHeadlineKind): number {
  switch (kind) {
    // Never hide a current regression or breakage behind another suite's win.
    case 'broken':
      return 0;
    case 'worse':
      return 1;
    case 'better':
      return 2;
    case 'safe_positive':
      return 3;
    case 'safe_steady':
      return 4;
    case 'no_baseline':
      return 5;
    case 'inconclusive':
      return 6;
  }
}

function classifyLatestRun(
  row: ValueHeadlineGateRow,
  workTypeTags: string[],
  linkedChangeByRunId: ReadonlyMap<string, string>
): ValueHeadlineItem {
  const displayName = (row.suite ?? row.suite_slug).replace(/^suites\//, '') || 'unknown';
  const subject =
    workTypeTags.length > 0 ? workTypeTags.map(escapeInvisibleChars).join(' / ') : escapeInvisibleChars(displayName);
  const v = gateVerdict({
    verdict: row.verdict,
    card_verdict: row.card_verdict,
    card_better: row.card_better,
    card_costs_more: row.card_costs_more,
  });
  const measuredTrials = row.valid_trials ?? row.trial_count ?? null;
  const tasks = row.tasks ?? null;
  const trialsText = formatMeasuredTrials(measuredTrials, tasks);
  const passText = pct(row.pass_at_1);
  const hasBaseline = row.baseline_pass_at_1 !== null && Number.isFinite(row.baseline_pass_at_1);
  const baselineText = hasBaseline ? pct(row.baseline_pass_at_1) : null;
  const hasDelta = row.delta !== null && Number.isFinite(row.delta);
  const deltaPts = hasDelta ? formatSignedPts(row.delta!) : null;
  const estListCostLabel = `Est. list cost per solved task: ${costPerPass(row.est_list_cost_per_success)}`;
  const medianTimeLabel =
    row.p50_sec !== null && Number.isFinite(row.p50_sec)
      ? `Median agent time per task: ${durationSec(row.p50_sec)}`
      : null;
  const evalMetaLabel = `eval ${escapeInvisibleChars(row.run_id)}, ${ago(row.gated_at)}`;
  const linkedChangeId = linkedChangeByRunId.get(row.run_id) ?? null;

  let kind: ValueHeadlineKind;
  let sentence: string;
  let nextActionLabel: string | null = null;
  let nextActionTo: string | null = null;
  let verdictLabel = v.label;
  let showVerdictInMeta = true;
  let tone = v.tone;

  if (v.rung === 'broken') {
    kind = 'broken';
    tone = 'bad';
    verdictLabel = 'Broken';
    sentence = `The latest ${subject} evaluation failed a hard safety or stability check, ${trialsText}.`;
    nextActionLabel = 'Next: open Evaluations';
    nextActionTo = '/evals';
  } else if (v.rung === 'worse') {
    kind = 'worse';
    tone = 'bad';
    verdictLabel = 'Worse';
    sentence =
      hasBaseline && deltaPts
        ? `On ${subject} tasks, the pass rate dropped from ${baselineText} to ${passText} (${deltaPts}), ${trialsText}.`
        : `On ${subject} tasks, the pass rate dropped to ${passText}, ${trialsText}.`;
    nextActionLabel = 'Next: open Evaluations';
    nextActionTo = '/evals';
  } else if (v.rung === 'better' && hasBaseline && hasDelta && row.delta! > 0) {
    // "improved" appears ONLY on a statistically proved Better verdict with positive delta.
    kind = 'better';
    tone = 'good';
    verdictLabel = 'Better';
    sentence = `On ${subject} tasks, agents improved from ${baselineText} to ${passText} (${deltaPts}), ${trialsText}.`;
  } else if (v.rung === 'safe' && hasBaseline && hasDelta && row.delta! > 0) {
    kind = 'safe_positive';
    tone = 'good';
    verdictLabel = 'Safe (no worse)';
    showVerdictInMeta = false;
    sentence = `On ${subject} tasks, the pass rate was ${passText} against ${baselineText} before (${deltaPts}), ${trialsText}. That's within the margin, so it isn't a proven gain yet. Verdict: Safe (no worse).`;
  } else if (v.rung === 'safe' && hasBaseline) {
    kind = 'safe_steady';
    tone = 'good';
    verdictLabel = 'Safe (no worse)';
    sentence = `On ${subject} tasks, agents held steady at ${passText} (${baselineText} before, within the margin), ${trialsText}.`;
  } else if (v.rung === 'no_baseline' || !hasBaseline) {
    kind = 'no_baseline';
    tone = 'neutral';
    verdictLabel = 'No baseline';
    sentence = `On ${subject} tasks, agents solved ${passText} of tasks, ${trialsText}. There's no accepted baseline yet.`;
    nextActionLabel = 'Next: open Evaluations';
    nextActionTo = '/evals';
  } else {
    kind = 'inconclusive';
    tone = 'warn';
    verdictLabel = v.label;
    sentence = `On ${subject} tasks, agents solved ${passText} of tasks, ${trialsText}. More trials are needed to prove a change against the baseline.`;
    nextActionLabel = 'Next: open Evaluations';
    nextActionTo = '/evals';
  }

  return {
    suite: row.suite ?? row.suite_slug,
    suiteSlug: row.suite_slug,
    subject,
    runId: row.run_id,
    gatedAt: row.gated_at,
    kind,
    tone,
    verdictLabel,
    sentence,
    nextActionLabel,
    nextActionTo,
    estListCostLabel,
    medianTimeLabel,
    showVerdictInMeta,
    evalMetaLabel,
    linkedChangeId,
    costsMoreReason: v.costsMore,
  };
}

/**
 * Pure, deterministic selector for the Value page business-value headline.
 * Reads ONLY the latest gated run per suite (anti-cherry-picking), prioritizes
 * own-work suites over starter/smoke checks, surfaces current Worse/Broken
 * suites ahead of wins, and allows "improved" ONLY on a Better verdict.
 */
export function buildValueHeadlineModel(input: {
  gateRows: readonly ValueHeadlineGateRow[];
  workTypeChipsBySlug: ReadonlyMap<string, string[]>;
  linkedChangeByRunId: ReadonlyMap<string, string>;
  observedUsage?: ValueHeadlineObservedUsage | null;
}): ValueHeadlineModel {
  const observedLine = formatObservedUsageLine(input.observedUsage);
  if (input.gateRows.length === 0) {
    return { state: 'empty', observedLine };
  }

  // Group by suite and pick strictly the latest gated run per suite (anti-cherry-picking).
  const latestBySuite = new Map<string, ValueHeadlineGateRow>();
  for (const row of input.gateRows) {
    const key = row.suite ?? row.suite_slug;
    const prev = latestBySuite.get(key);
    if (!prev) {
      latestBySuite.set(key, row);
      continue;
    }
    const cmp = row.gated_at.localeCompare(prev.gated_at);
    if (cmp > 0 || (cmp === 0 && row.run_id.localeCompare(prev.run_id) > 0)) {
      latestBySuite.set(key, row);
    }
  }

  const realSuites: Array<{ row: ValueHeadlineGateRow; tags: string[] }> = [];
  const starterSuites: ValueHeadlineGateRow[] = [];

  for (const row of latestBySuite.values()) {
    const tags = input.workTypeChipsBySlug.get(row.suite_slug) ?? [];
    if (isStarterSuite(row.suite_slug, tags)) {
      starterSuites.push(row);
    } else {
      realSuites.push({ row, tags });
    }
  }

  if (realSuites.length === 0) {
    const latestStarter = [...starterSuites].sort((a, b) => b.gated_at.localeCompare(a.gated_at))[0];
    const measuredTrials = latestStarter.valid_trials ?? latestStarter.trial_count ?? null;
    const trialsPart = formatMeasuredTrials(measuredTrials, null);
    return {
      state: 'starter_only',
      sentence: `Only starter checks have run so far (${pct(latestStarter.pass_at_1)} solved, ${trialsPart}). Build a benchmark from your own developer sessions to measure real work.`,
      estListCostLabel: `Est. list cost per solved task: ${costPerPass(latestStarter.est_list_cost_per_success)}`,
      medianTimeLabel:
        latestStarter.p50_sec !== null && Number.isFinite(latestStarter.p50_sec)
          ? `Median agent time per task: ${durationSec(latestStarter.p50_sec)}`
          : null,
      evalMetaLabel: `eval ${escapeInvisibleChars(latestStarter.run_id)}, ${ago(latestStarter.gated_at)}`,
      observedLine,
    };
  }

  const classified = realSuites
    .map(({ row, tags }) => classifyLatestRun(row, tags, input.linkedChangeByRunId))
    .sort((a, b) => {
      const pDiff = priorityForKind(a.kind) - priorityForKind(b.kind);
      if (pDiff !== 0) return pDiff;
      return b.gatedAt.localeCompare(a.gatedAt);
    });

  return {
    state: 'ready',
    items: classified.slice(0, MAX_HEADLINE_ROWS),
    overflowCount: Math.max(0, classified.length - MAX_HEADLINE_ROWS),
    observedLine,
  };
}
