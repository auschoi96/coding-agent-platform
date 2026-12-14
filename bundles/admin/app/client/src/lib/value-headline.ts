import {
  ago,
  costPerPass,
  count,
  durationSec,
  escapeInvisibleChars,
  gateVerdict,
  money,
  pct,
  pctInt,
} from '@/lib/format';
import { ON_CHANGE_CROSS_TIME_CAVEAT, rowHasCrossTimeCaveat } from '../../../shared/measurement-group';
import { shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';

/**
 * E10 flag: the Value page reads value suites only (`labels['card.suite_role'] = 'value'`).
 * Guard, diagnostic, targeted, and unlabelled suites are excluded so non-value suites never
 * feed business-value headlines, work-type cards, or Panel (e) metrics.
 */
export const VALUE_SUITES_ONLY = true;

export interface ValueNonValueCounts {
  unlabelledRuns: number;
  guardOrDiagnosticRuns: number;
  otherRoleRuns?: number;
}

function normalizeNonNegativeCount(raw: number | string | null | undefined): number {
  const n = typeof raw === 'number' ? raw : raw !== null && raw !== undefined && raw !== '' ? Number(raw) : 0;
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

export function normalizeNonValueCounts(
  row:
    | {
        unlabelled_runs?: number | string | null;
        guard_or_diagnostic_runs?: number | string | null;
        other_role_runs?: number | string | null;
      }
    | ValueNonValueCounts
    | null
    | undefined
): Required<ValueNonValueCounts> {
  if (!row) return { unlabelledRuns: 0, guardOrDiagnosticRuns: 0, otherRoleRuns: 0 };
  if ('unlabelledRuns' in row) {
    return {
      unlabelledRuns: normalizeNonNegativeCount(row.unlabelledRuns),
      guardOrDiagnosticRuns: normalizeNonNegativeCount(row.guardOrDiagnosticRuns),
      otherRoleRuns: normalizeNonNegativeCount(row.otherRoleRuns),
    };
  }
  return {
    unlabelledRuns: normalizeNonNegativeCount(row.unlabelled_runs),
    guardOrDiagnosticRuns: normalizeNonNegativeCount(row.guard_or_diagnostic_runs),
    otherRoleRuns: normalizeNonNegativeCount(row.other_role_runs),
  };
}

function formatNonValueCountsClause(counts: ValueNonValueCounts): string {
  const a = normalizeNonNegativeCount(counts.unlabelledRuns);
  const b = normalizeNonNegativeCount(counts.guardOrDiagnosticRuns);
  const c = normalizeNonNegativeCount(counts.otherRoleRuns);
  if (c > 0) {
    return `${a} earlier eval runs, ${b} guard or diagnostic runs, and ${c} other-role runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren't a random sample of your work.`;
  }
  return `${a} earlier eval runs and ${b} guard or diagnostic runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren't a random sample of your work.`;
}

/**
 * F1 (19:30Z + 20:10Z) + WP0.2 W2 (02:31Z): Exact empty-state copy sourced from `value_non_value_counts.obo.sql` (all time).
 * When unseeded value-labelled suites exist, specifies "with a recorded random sample"; otherwise preserves the approved copy verbatim.
 */
export function formatNonValueEmptyCopy(counts: ValueNonValueCounts, hasUnseededSuites = false): string {
  const lead = hasUnseededSuites
    ? 'No value suite with a recorded random sample has run yet, so this page makes no value claim.'
    : 'No value suite has run yet, so this page makes no value claim.';
  return `${lead} ${formatNonValueCountsClause(counts)}`;
}

/**
 * F1 + F3 (19:30Z + 20:10Z) + WP0.2 W2 (03:10Z): Counts line rendered under the headline when value rows exist (all time).
 * When unseeded value-labelled suites exist alongside seeded ones, specifies "with a recorded sample"; otherwise keeps the approved copy verbatim.
 */
export function formatNonValuePopulatedCopy(counts: ValueNonValueCounts, hasUnseededSuites = false): string {
  const lead = hasUnseededSuites
    ? 'Only value suites with a recorded sample appear here.'
    : 'Only suites labelled value appear here.';
  return `${lead} ${formatNonValueCountsClause(counts)}`;
}

export const UNSEEDED_VALUE_SUITE_HEADING = 'Not a value suite yet: no recorded sample';

export function isValueSuiteRole(
  suiteRole: string | null | undefined,
  valueSuitesOnly: boolean = VALUE_SUITES_ONLY
): boolean {
  if (!valueSuitesOnly) return true;
  return (suiteRole ?? '').trim().toLowerCase() === 'value';
}

export function hasRecordedSampleSeed(sampleSeed: string | null | undefined): boolean {
  return typeof sampleSeed === 'string' && sampleSeed.trim().length > 0;
}

export function isSeededValueSuiteRow(
  row: { suite_role?: string | null; sample_seed?: string | null },
  valueSuitesOnly: boolean = VALUE_SUITES_ONLY
): boolean {
  if (!isValueSuiteRole(row.suite_role, valueSuitesOnly)) return false;
  if (!valueSuitesOnly) return true;
  return hasRecordedSampleSeed(row.sample_seed);
}

export function formatSampleSizeLabel(tasks: number | null | undefined, trials: number | null | undefined): string {
  const hasTasks = tasks !== null && tasks !== undefined && Number.isFinite(tasks) && tasks > 0;
  const hasTrials = trials !== null && trials !== undefined && Number.isFinite(trials);
  if (hasTasks && hasTrials) {
    return `n=${count(tasks)} ${tasks === 1 ? 'task' : 'tasks'} (${count(trials)} ${trials === 1 ? 'trial' : 'trials'})`;
  }
  if (hasTrials) {
    return `n=${count(trials)} ${trials === 1 ? 'trial' : 'trials'}`;
  }
  if (hasTasks) {
    return `n=${count(tasks)} ${tasks === 1 ? 'task' : 'tasks'}`;
  }
  return 'n unavailable';
}

export function observedWindow(
  rows: readonly { started_at: string; sampled_cost: number | null; sampled_done: number; sampled_judged: number }[],
  start: number,
  end: number
) {
  let judged = 0,
    done = 0,
    pricedDone = 0,
    totalCost = 0;
  for (const row of rows) {
    const at = Date.parse(row.started_at);
    if (!(at >= start && at < end) || !row.sampled_judged) continue;
    judged += row.sampled_judged;
    done += row.sampled_done;
    if (row.sampled_cost != null && row.sampled_cost >= 0) {
      totalCost += row.sampled_cost;
      pricedDone += row.sampled_done;
    }
  }
  return {
    judged,
    done,
    pricedDone,
    share: judged ? done / judged : null,
    cost: pricedDone ? totalCost / pricedDone : null,
  };
}

export function splitValueAttempts<
  T extends Pick<ValueHeadlineGateRow, 'run_id' | 'suite' | 'suite_slug' | 'card_verdict' | 'verdict' | 'gated_at'>,
>(rows: readonly T[]) {
  const completed: T[] = [];
  const lastComplete = new Map<string, T>();
  const unfinished = new Map<string, T>();
  for (const row of rows) {
    const key = row.suite || row.suite_slug;
    const incomplete = [row.card_verdict, row.verdict].some((v) => v?.toLowerCase() === 'incomplete');
    if (!incomplete) completed.push(row);
    const map = incomplete ? unfinished : lastComplete;
    const old = map.get(key);
    if (!old || row.gated_at > old.gated_at || (row.gated_at === old.gated_at && row.run_id > old.run_id))
      map.set(key, row);
  }
  const warnings = [...unfinished.entries()].flatMap(([key, attempt]) => {
    const previous = lastComplete.get(key);
    if (previous && previous.gated_at > attempt.gated_at) return [];
    return [{ attempt, previous }];
  });
  return { completed, warnings };
}

export interface ValueHeadlineGateRow {
  suite: string | null;
  suite_slug: string;
  run_id: string;
  verdict: string;
  reasons?: readonly unknown[] | string | null;
  pass_at_1: number;
  baseline_pass_at_1: number | null;
  delta: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  mde?: number | null;
  est_list_cost_per_success: number | null;
  gated_at: string;
  valid_trials?: number | null;
  tasks?: number | null;
  suite_role?: string | null;
  launch_mode?: string | null;
  card_cross_time_caveat?: string | null;
  sample_seed?: string | null;
  card_verdict: string | null;
  card_better?: string | null;
  card_costs_more: string | null;
  card_margin?: string | null;
  card_informative_tasks?: string | null;
  card_mcp_replay?: string | null;
  card_incomplete_kinds?: string | null;
  pass_at_1_basis?: string | null;
  p50_sec: number | null;
  trial_count: number | null;
}

export interface ValueHeadlineObservedUsage {
  hasAnyActivity: boolean;
  activeDevs7d: number | null;
  humanSessions7d: number | null;
  sessionsLoading?: boolean;
  sessionsError?: boolean;
  sessionsAsOf?: string | null;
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
  intervalLabel: string | null;
  sampleSizeLabel: string;
  estListCostLabel: string;
  medianTimeLabel: string | null;
  showVerdictInMeta: boolean;
  evalMetaLabel: string;
  linkedChangeId: string | null;
  costsMoreReason: string | null;
  launchMode: string | null;
  crossTimeCaveat: string | null;
  sampleSeed: string | null;
  sampleBasisLabel: string | null;
  tasks: number | null;
  validTrials: number | null;
  basePassRate: number | null;
  measuredCiLow: number | null;
  measuredCiHigh: number | null;
  measuredMde: number | null;
  margin: number | null;
  cardInformativeTasks: string | null;
  reasons: readonly unknown[] | string | null;
  suppressMeasuredEffect: boolean;
}

export interface UnseededValueSuiteItem {
  suite: string;
  suiteSlug: string;
  displayName: string;
  runId: string;
  gatedAt: string;
}

export type ValueHeadlineModel =
  | {
      state: 'empty';
      nonValueCounts: ValueNonValueCounts;
      nonValueEmptyCopy: string;
      observedLine: string | null;
      unseededSuites: UnseededValueSuiteItem[];
    }
  | {
      state: 'starter_only';
      sentence: string;
      estListCostLabel: string;
      medianTimeLabel: string | null;
      evalMetaLabel: string;
      nonValueCounts: ValueNonValueCounts;
      nonValueCountsLine: string;
      observedLine: string | null;
      unseededSuites: UnseededValueSuiteItem[];
    }
  | {
      state: 'ready';
      items: ValueHeadlineItem[];
      overflowCount: number;
      nonValueCounts: ValueNonValueCounts;
      nonValueCountsLine: string;
      observedLine: string | null;
      unseededSuites: UnseededValueSuiteItem[];
    };

const STARTER_SUITE_RE = /^(?:smoke|starter|canary|calibrated|core|default)(?:[-_].*)?$/i;

export const MAX_HEADLINE_ROWS = 3;

export const LEGACY_WEIGHTED_BASIS_LABEL = 'work-type weighted (older gate)';

/**
 * True ONLY for append-only pre-switch `harbor_gate_results` rows whose `pass_at_1` / `baseline_pass_at_1`
 * were written on the older work-type-weighted basis (identified in SQL by absence of
 * `work_types.$._weighted.pass_at_1_basis = 'unweighted'` when `work_types` was present).
 * Post-switch rows always store unweighted per-task means matching `delta`, its interval, and `mde`.
 */
export function isLegacyWeightedBasis(passAt1Basis: string | null | undefined): boolean {
  return (passAt1Basis ?? '').trim().toLowerCase() === 'weighted_legacy';
}

/**
 * Half of one printed percentage point (0.5 pts = 0.005) for 0-decimal `%` / `pts` headlines.
 * Guards against rounding-boundary contradictions (e.g. "71% against 71% before (+1 pts)") or
 * mismatched rates on older rows when composing prose sentences.
 */
export const HEADLINE_BASIS_TOLERANCE = 0.005;

export function headlineBasesAgree(passAt1: number, baselinePassAt1: number, delta: number): boolean {
  if (!Number.isFinite(passAt1) || !Number.isFinite(baselinePassAt1) || !Number.isFinite(delta)) {
    return false;
  }
  if (Math.abs(passAt1 - baselinePassAt1 - delta) > HEADLINE_BASIS_TOLERANCE + 1e-9) {
    return false;
  }
  // Guard against printed-digit contradictions at the rounding boundary (e.g. "71% against 71% before (+1 pts)"
  // or printed rates moving opposite to the printed delta).
  const passInt = pctInt(passAt1);
  const baseInt = pctInt(baselinePassAt1);
  const deltaInt = pctInt(delta);
  if (passInt === null || baseInt === null || deltaInt === null) return false;
  const printedGap = passInt - baseInt;
  if (printedGap === 0 && deltaInt !== 0) return false;
  if (printedGap !== 0 && deltaInt !== 0 && Math.sign(printedGap) !== Math.sign(deltaInt)) return false;
  return true;
}

function formatSignedIntPts(pts: number): string {
  if (pts > 0) return `+${pts} pts`;
  if (pts < 0) return `${pts} pts`;
  return '0 pts';
}

export function formatSignedPtsOneDecimal(value: number): string {
  const pts = value * 100;
  const normalized = Math.abs(pts) < 0.05 ? 0 : pts;
  const sign = normalized > 0 ? '+' : '';
  return `${sign}${normalized.toFixed(1)} pts`;
}

/**
 * Plain-word summary of the verdict's unweighted 95% interval and smallest detectable change (MDE)
 * for cells/cards that omit the weighted pass@1 because bases disagree.
 */
export function formatVerdictBasisDetail(opts: {
  delta?: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  mde?: number | null;
}): string | null {
  const parts: string[] = [];
  if (
    opts.ci_low !== null &&
    opts.ci_low !== undefined &&
    opts.ci_high !== null &&
    opts.ci_high !== undefined &&
    Number.isFinite(opts.ci_low) &&
    Number.isFinite(opts.ci_high)
  ) {
    parts.push(`95% interval ${formatSignedPtsOneDecimal(opts.ci_low)} to ${formatSignedPtsOneDecimal(opts.ci_high)}`);
  }
  if (opts.mde !== null && opts.mde !== undefined && Number.isFinite(opts.mde) && opts.mde > 0) {
    parts.push(`smallest detectable ±${(opts.mde * 100).toFixed(1)} pts`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function formatPtsOneDecimal(value: number): string {
  return `${(Math.abs(value) * 100).toFixed(1)} pts`;
}

function verdictUncertaintyParts(row: ValueHeadlineGateRow): string[] {
  const parts: string[] = [];
  if (
    row.ci_low !== undefined &&
    row.ci_low !== null &&
    Number.isFinite(row.ci_low) &&
    row.ci_high !== undefined &&
    row.ci_high !== null &&
    Number.isFinite(row.ci_high)
  ) {
    parts.push(`95% interval ${formatSignedPtsOneDecimal(row.ci_low)} to ${formatSignedPtsOneDecimal(row.ci_high)}`);
  }
  if (row.mde !== undefined && row.mde !== null && Number.isFinite(row.mde)) {
    parts.push(`smallest detectable change ${formatPtsOneDecimal(row.mde)}`);
  }
  return parts;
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
  const devPart =
    usage.activeDevs7d !== null
      ? `${count(usage.activeDevs7d)} ${usage.activeDevs7d === 1 ? 'active developer' : 'active developers'}`
      : 'active developers unknown';
  const sessionsPart =
    usage.humanSessions7d !== null
      ? `${count(usage.humanSessions7d)} ${usage.humanSessions7d === 1 ? 'session' : 'sessions'}${usage.sessionsAsOf ? ` (${usage.sessionsAsOf})` : ''}`
      : usage.sessionsLoading
        ? 'loading sessions…'
        : 'sessions unknown';
  const spendPart =
    usage.costPerActiveDevDay !== null
      ? `${money(usage.costPerActiveDevDay)} per active developer-day`
      : 'unknown spend per active developer-day';
  return `Observed (last 7 days): ${devPart} · ${sessionsPart} · ${spendPart}.`;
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
  const isLegacyWeighted = isLegacyWeightedBasis(row.pass_at_1_basis);
  const passText = pct(row.pass_at_1);
  const passTextLabeled = isLegacyWeighted ? `${passText} (${LEGACY_WEIGHTED_BASIS_LABEL})` : passText;
  const hasBaseline = row.baseline_pass_at_1 !== null && Number.isFinite(row.baseline_pass_at_1);
  const baselineText = hasBaseline ? pct(row.baseline_pass_at_1) : null;
  const hasDelta = row.delta !== null && Number.isFinite(row.delta);
  const basesAgree =
    !isLegacyWeighted &&
    (hasBaseline && hasDelta ? headlineBasesAgree(row.pass_at_1, row.baseline_pass_at_1!, row.delta!) : true);
  // Derive the printed change from the printed integer rates so "79% to 84%" always prints "(+5 pts)", never "(+6 pts)".
  const passInt = pctInt(row.pass_at_1);
  const baselineInt = hasBaseline ? pctInt(row.baseline_pass_at_1!) : null;
  const printedGapPts = passInt !== null && baselineInt !== null ? passInt - baselineInt : null;
  const deltaPts = printedGapPts !== null ? formatSignedIntPts(printedGapPts) : null;
  const canPrintRatePairDelta =
    basesAgree &&
    hasBaseline &&
    hasDelta &&
    printedGapPts !== null &&
    printedGapPts !== 0 &&
    Math.sign(printedGapPts) === Math.sign(row.delta!);
  const deltaPts1 = hasDelta ? formatSignedPtsOneDecimal(row.delta!) : null;
  const intervalLabel =
    row.ci_low !== undefined &&
    row.ci_low !== null &&
    Number.isFinite(row.ci_low) &&
    row.ci_high !== undefined &&
    row.ci_high !== null &&
    Number.isFinite(row.ci_high)
      ? `95% interval ${formatSignedPtsOneDecimal(row.ci_low)} to ${formatSignedPtsOneDecimal(row.ci_high)}`
      : null;
  const uncertainty = verdictUncertaintyParts(row);
  const uncertaintyParens = uncertainty.length > 0 ? ` (${uncertainty.join('; ')})` : '';
  const deltaDetailParens = deltaPts1
    ? ` (${[`per-task change ${deltaPts1}`, ...uncertainty].join('; ')})`
    : uncertaintyParens;
  const sampleSizeLabel = formatSampleSizeLabel(tasks, measuredTrials);
  const suppressMeasuredEffect = shouldSuppressReplayEffectFigure(
    row.card_mcp_replay,
    row.card_incomplete_kinds,
    v.rung
  );
  const estListCostLabel = suppressMeasuredEffect
    ? 'Est. list cost per solved task: —'
    : `Est. list cost per solved task: ${costPerPass(row.est_list_cost_per_success)}`;
  const launchMode = (row.launch_mode ?? '').trim().toLowerCase() || null;
  // 19:33Z rule 3 / 19:44Z: show cross-time caveat strictly when card.cross_time_caveat is present OR launch_mode is absent.
  const crossTimeCaveat = rowHasCrossTimeCaveat(row) ? ON_CHANGE_CROSS_TIME_CAVEAT : null;
  // F3 (19:30Z): show "random sample of your sessions (seed <s>)" ONLY when sample_seed is recorded.
  const sampleSeed =
    row.sample_seed !== null && row.sample_seed !== undefined && String(row.sample_seed).trim()
      ? String(row.sample_seed).trim()
      : null;
  const sampleBasisLabel = sampleSeed
    ? `random sample of your sessions (seed ${escapeInvisibleChars(sampleSeed)})`
    : null;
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
      hasBaseline && hasDelta
        ? canPrintRatePairDelta && deltaPts
          ? `On ${subject} tasks, the pass rate dropped from ${baselineText} to ${passText} (${deltaPts}), ${trialsText}.`
          : `On ${subject} tasks, the evaluation was worse than baseline${deltaDetailParens}, ${trialsText}.`
        : `On ${subject} tasks, the pass rate dropped to ${passTextLabeled}, ${trialsText}.`;
    nextActionLabel = 'Next: open Evaluations';
    nextActionTo = '/evals';
  } else if (v.rung === 'better' && hasBaseline && hasDelta && row.delta! > 0) {
    // "improved" appears ONLY on a statistically proved Better verdict with positive delta.
    kind = 'better';
    tone = 'good';
    verdictLabel = 'Better';
    sentence =
      canPrintRatePairDelta && deltaPts
        ? `On ${subject} tasks, agents improved from ${baselineText} to ${passText} (${deltaPts}), ${trialsText}.`
        : `On ${subject} tasks, per-task pass rate improved by ${deltaPts1} against baseline${uncertaintyParens}, ${trialsText}.`;
  } else if (v.rung === 'safe' && hasBaseline && hasDelta && row.delta! > 0) {
    kind = 'safe_positive';
    tone = 'good';
    verdictLabel = 'Safe (no worse)';
    showVerdictInMeta = false;
    sentence =
      canPrintRatePairDelta && deltaPts
        ? `On ${subject} tasks, the pass rate was ${passText} against ${baselineText} before (${deltaPts}), ${trialsText}. That's within the margin, so it isn't a proven gain yet. Verdict: Safe (no worse).`
        : `On ${subject} tasks, per-task change vs baseline was ${deltaPts1}${uncertaintyParens}, ${trialsText}. That's within the margin, so it isn't a proven gain yet. Verdict: Safe (no worse).`;
  } else if (v.rung === 'safe' && hasBaseline) {
    kind = 'safe_steady';
    tone = 'good';
    verdictLabel = 'Safe (no worse)';
    sentence =
      (hasDelta && !basesAgree) || isLegacyWeighted
        ? `On ${subject} tasks, agents held steady within the margin${deltaDetailParens}, ${trialsText}.`
        : `On ${subject} tasks, agents held steady at ${passText} (${baselineText} before, within the margin), ${trialsText}.`;
  } else if (suppressMeasuredEffect) {
    kind = 'inconclusive';
    tone = v.tone;
    verdictLabel = v.label;
    sentence = `The latest ${subject} evaluation is Incomplete, ${trialsText}.`;
    nextActionLabel = 'Next: open Evaluations';
    nextActionTo = '/evals';
  } else if (v.rung === 'no_baseline' || !hasBaseline) {
    kind = 'no_baseline';
    tone = 'neutral';
    verdictLabel = 'No baseline';
    sentence = `On ${subject} tasks, agents solved ${passTextLabeled} of tasks, ${trialsText}. There's no accepted baseline yet.`;
    nextActionLabel = 'Next: open Evaluations';
    nextActionTo = '/evals';
  } else {
    kind = 'inconclusive';
    tone = 'warn';
    verdictLabel = v.label;
    sentence = `On ${subject} tasks, agents solved ${passTextLabeled} of tasks, ${trialsText}. More trials are needed to prove a change against the baseline.`;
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
    intervalLabel,
    sampleSizeLabel,
    estListCostLabel,
    medianTimeLabel,
    showVerdictInMeta,
    evalMetaLabel,
    linkedChangeId,
    costsMoreReason: v.costsMore,
    launchMode,
    crossTimeCaveat,
    sampleSeed,
    sampleBasisLabel,
    tasks: row.tasks !== null && row.tasks !== undefined && Number.isFinite(row.tasks) ? row.tasks : null,
    validTrials:
      measuredTrials !== null && measuredTrials !== undefined && Number.isFinite(measuredTrials)
        ? measuredTrials
        : null,
    basePassRate: row.baseline_pass_at_1 ?? row.pass_at_1 ?? null,
    measuredCiLow:
      !suppressMeasuredEffect && row.ci_low !== null && row.ci_low !== undefined && Number.isFinite(row.ci_low)
        ? row.ci_low
        : null,
    measuredCiHigh:
      !suppressMeasuredEffect && row.ci_high !== null && row.ci_high !== undefined && Number.isFinite(row.ci_high)
        ? row.ci_high
        : null,
    measuredMde:
      !suppressMeasuredEffect && row.mde !== null && row.mde !== undefined && Number.isFinite(row.mde) ? row.mde : null,
    margin:
      row.card_margin && row.card_margin !== 'none' && Number.isFinite(Number(row.card_margin))
        ? Number(row.card_margin)
        : null,
    cardInformativeTasks: row.card_informative_tasks ?? null,
    reasons: row.reasons ?? null,
    suppressMeasuredEffect,
  };
}

/**
 * Pure, deterministic selector for the Value page business-value headline.
 * Reads ONLY value suites (`card.suite_role = 'value'` when `valueSuitesOnly` is true) and
 * strictly the latest gated run per suite (anti-cherry-picking), prioritizes own-work
 * suites over starter/smoke checks, surfaces current Worse/Broken suites ahead of wins,
 * and allows "improved" ONLY on a Better verdict.
 * Non-value counts come strictly from the server-side `value_non_value_counts` query (F1).
 */
export function buildValueHeadlineModel(input: {
  gateRows: readonly ValueHeadlineGateRow[];
  workTypeChipsBySlug: ReadonlyMap<string, string[]>;
  linkedChangeByRunId: ReadonlyMap<string, string>;
  observedUsage?: ValueHeadlineObservedUsage | null;
  nonValueCounts?: ValueNonValueCounts | null;
  valueSuitesOnly?: boolean;
}): ValueHeadlineModel {
  const observedLine = formatObservedUsageLine(input.observedUsage);
  const nonValueCounts = normalizeNonValueCounts(input.nonValueCounts);
  const valueSuitesOnly = input.valueSuitesOnly ?? VALUE_SUITES_ONLY;
  const eligibleRows = input.gateRows.filter((row) => isValueSuiteRole(row.suite_role, valueSuitesOnly));
  if (eligibleRows.length === 0) {
    return {
      state: 'empty',
      nonValueCounts,
      nonValueEmptyCopy: formatNonValueEmptyCopy(nonValueCounts),
      observedLine,
      unseededSuites: [],
    };
  }

  // Group by suite and pick strictly the latest gated run per suite (anti-cherry-picking).
  const latestBySuite = new Map<string, ValueHeadlineGateRow>();
  for (const row of eligibleRows) {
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

  // WP0.2: a suite labelled `suite_role: value` without a recorded `sample_manifest.seed`
  // (`card.sample_seed`) must NOT count in Home or the Value headline; surface it under
  // "not a value suite yet: no recorded sample" instead.
  const seededLatest: ValueHeadlineGateRow[] = [];
  const unseededSuites: UnseededValueSuiteItem[] = [];
  for (const row of latestBySuite.values()) {
    if (valueSuitesOnly && !hasRecordedSampleSeed(row.sample_seed)) {
      const suite = row.suite ?? row.suite_slug;
      const displayName = suite.replace(/^suites\//, '') || 'unknown';
      unseededSuites.push({
        suite,
        suiteSlug: row.suite_slug,
        displayName,
        runId: row.run_id,
        gatedAt: row.gated_at,
      });
    } else {
      seededLatest.push(row);
    }
  }
  unseededSuites.sort((a, b) => b.gatedAt.localeCompare(a.gatedAt) || a.displayName.localeCompare(b.displayName));

  if (seededLatest.length === 0) {
    return {
      state: 'empty',
      nonValueCounts,
      nonValueEmptyCopy: formatNonValueEmptyCopy(nonValueCounts, unseededSuites.length > 0),
      observedLine,
      unseededSuites,
    };
  }

  const realSuites: Array<{ row: ValueHeadlineGateRow; tags: string[] }> = [];
  const starterSuites: ValueHeadlineGateRow[] = [];

  for (const row of seededLatest) {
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
    const starterSuppressed = shouldSuppressReplayEffectFigure(null, null, gateVerdict(latestStarter).rung);
    return {
      state: 'starter_only',
      sentence: starterSuppressed
        ? `Only starter checks have run so far (Incomplete, ${trialsPart}). Build a benchmark from your own developer sessions to measure real work.`
        : `Only starter checks have run so far (${pct(latestStarter.pass_at_1)} solved, ${trialsPart}). Build a benchmark from your own developer sessions to measure real work.`,
      estListCostLabel: starterSuppressed
        ? 'Est. list cost per solved task: —'
        : `Est. list cost per solved task: ${costPerPass(latestStarter.est_list_cost_per_success)}`,
      medianTimeLabel:
        latestStarter.p50_sec !== null && Number.isFinite(latestStarter.p50_sec)
          ? `Median agent time per task: ${durationSec(latestStarter.p50_sec)}`
          : null,
      evalMetaLabel: `eval ${escapeInvisibleChars(latestStarter.run_id)}, ${ago(latestStarter.gated_at)}`,
      nonValueCounts,
      nonValueCountsLine: formatNonValuePopulatedCopy(nonValueCounts, unseededSuites.length > 0),
      observedLine,
      unseededSuites,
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
    nonValueCounts,
    nonValueCountsLine: formatNonValuePopulatedCopy(nonValueCounts, unseededSuites.length > 0),
    observedLine,
    unseededSuites,
  };
}
