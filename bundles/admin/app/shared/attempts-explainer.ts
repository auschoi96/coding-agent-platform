// Shared statistics explainer ("Why this many attempts") for pre-run cost previews
// and post-run gate cards.
//
// Single TypeScript source of truth pinned by tests to:
// - evals/harbor/gate.py: Z_95 = 1.959964, Z_80 = 0.841621, T975 (df = 1..100), MDE caveat (> 30% saturated tasks at n >= 2)
// - evals/harbor/cap_harbor/plan_suite.py: min_boundary_tie_attempts(margin, alpha=0.05) = ceil(ln(0.025)/ln(1-margin))
// - bundles/admin/app/shared/claim-eligibility.ts: parseInformativeTasksLabel() (Q-4 card guard)
//
// Suite-agnostic, pure deterministic math over suite size, base pass rate, and gate stats.

import { parseInformativeTasksLabel } from './claim-eligibility';

/** Two-sided 95% normal quantile (matches `evals/harbor/gate.py:Z_95`). */
export const GATE_Z_95 = 1.959964;

/** One-sided 80% power normal quantile (matches `evals/harbor/gate.py:Z_80`). */
export const GATE_Z_80 = 0.841621;

/**
 * Two-sided 95% (97.5th percentile) Student-t quantiles for df = 1..100, mirrored verbatim from
 * `evals/harbor/gate.py:T975` (past 100 degrees of freedom the normal quantile is within 0.025).
 */
export const GATE_T_975: readonly number[] = [
  12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139, 2.200985,
  2.178813, 2.160369, 2.144787, 2.13145, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963, 2.079614, 2.073873, 2.068658,
  2.063899, 2.059539, 2.055529, 2.051831, 2.048407, 2.04523, 2.042272, 2.039513, 2.036933, 2.034515, 2.032245, 2.030108,
  2.028094, 2.026192, 2.024394, 2.022691, 2.021075, 2.019541, 2.018082, 2.016692, 2.015368, 2.014103, 2.012896,
  2.011741, 2.010635, 2.009575, 2.008559, 2.007584, 2.006647, 2.005746, 2.004879, 2.004045, 2.003241, 2.002465,
  2.001717, 2.000995, 2.000298, 1.999624, 1.998972, 1.998341, 1.99773, 1.997138, 1.996564, 1.996008, 1.995469, 1.994945,
  1.994437, 1.993943, 1.993464, 1.992997, 1.992543, 1.992102, 1.991673, 1.991254, 1.990847, 1.99045, 1.990063, 1.989686,
  1.989319, 1.98896, 1.98861, 1.988268, 1.987934, 1.987608, 1.98729, 1.986979, 1.986675, 1.986377, 1.986086, 1.985802,
  1.985523, 1.985251, 1.984984, 1.984723, 1.984467, 1.984217, 1.983972,
];

/** Mirrors `evals/harbor/gate.py:t975(df)`: returns Student-t 97.5% quantile for df in 1..100, else Z_95. */
export function gateT975(df: number): number {
  if (!Number.isInteger(df) || df < 1) return GATE_Z_95;
  return df <= GATE_T_975.length ? GATE_T_975[df - 1] : GATE_Z_95;
}

/** Q-4 card guard threshold: MDE caveat fires when saturated share exceeds 30% on >= 2 tasks (`gate.py:1019`). */
export const MDE_CAVEAT_SATURATED_SHARE = 0.3;

/** Default 10-point safety margin used when a suite specifies no margin (`plan_suite.py:min_boundary_tie_attempts`). */
export const DEFAULT_SAFE_MARGIN = 0.1;

/**
 * Exact minimum total attempts per arm `N_min = ceil(ln(0.025) / ln(1 - margin))` required for an
 * all-boundary / unchanged run to clear the Safe margin (23 at margin=0.15, 36 at margin=0.10, 72 at margin=0.05).
 * Mirrors `evals/harbor/cap_harbor/plan_suite.py:min_boundary_tie_attempts`.
 */
export function computeMinAttemptsForSafe(margin: number): number | null {
  if (!Number.isFinite(margin) || margin <= 0 || margin >= 1) return null;
  return Math.ceil(Math.log(0.025) / Math.log(1 - margin));
}

/** Default boundary-tie Safe floor when no suite margin is provided (`computeMinAttemptsForSafe(0.10) === 36`). */
export const DEFAULT_SAFE_FLOOR_TRIALS = computeMinAttemptsForSafe(DEFAULT_SAFE_MARGIN) ?? 36;

/** Plain-language explanation of why adding tasks beats adding attempts at fixed budget. */
export const TASKS_BEAT_ATTEMPTS_NOTE =
  'Adding tasks narrows the range faster than adding attempts because each task adds a degree of freedom (smaller t-multiplier) and captures task-to-task variation that repeating the same tasks cannot.';

/** Explicit caveat shown whenever planning estimates render. */
export const PLANNING_ESTIMATE_NOTE =
  'planning estimate (Student-t / normal approximation using task count; assumes independent attempts at the base pass rate; ignores task differences; Safe-check floor covers boundary-tie Safe checks only, not task-count power)';

export interface MdeCaveatInfo {
  active: boolean;
  informative: number | null;
  total: number | null;
  saturated: number | null;
  message: string | null;
}

export interface AttemptsExplainerInput {
  tasks?: number | null;
  attempts?: number | null;
  validTrials?: number | null;
  /** Baseline pass rate in [0, 1] (from `cost_preview.base_pass_rate` pre-run, or `baseline_pass_at_1 ?? pass_at_1` post-run). */
  basePassRate?: number | null;
  /** Gate's measured 95% CI lower bound in [-1, 1] (post-run); paired with `measuredCiHigh` so measured cards never mix pre-run normal ±range with measured MDE. */
  measuredCiLow?: number | null;
  /** Gate's measured 95% CI upper bound in [-1, 1] (post-run). */
  measuredCiHigh?: number | null;
  /** Gate's measured MDE in [0, 1] (post-run); reused directly when present and not suppressed. */
  measuredMde?: number | null;
  /** Optional suite safety margin in (0, 1); sets the boundary-tie Safe floor via `computeMinAttemptsForSafe(margin)`. */
  margin?: number | null;
  /** Structured `card.informative_tasks` label (`"<m> of <n>"`) from `gate.py` (Q-4). */
  cardInformativeTasks?: string | null;
  /** Optional gate `reasons` array/string; fallback source for an existing `MDE caveat:` note on older rows. */
  reasons?: readonly unknown[] | string | null;
  /** True when the run is Incomplete or replay-suppressed so neither range nor confirmable lift may be emitted. */
  suppressMeasuredEffect?: boolean;
}

export type BasePassRateSource = 'observed' | 'worst_case_50' | 'boundary';
export type RangeSource = 'measured_ci' | 'normal_approx' | 'worst_case_50' | 'unavailable' | 'suppressed';
export type ConfirmableLiftSource = 'measured_mde' | 'normal_approx' | 'worst_case_50' | 'unavailable' | 'suppressed';

export interface AttemptsExplainerSummary {
  tasks: number | null;
  attempts: number | null;
  trialsPerArm: number;
  sizeLabel: string;
  suppressed: boolean;
  basePassRate: number | null;
  basePassRatePct: number | null;
  basePassRateSource: BasePassRateSource;
  /** Source of the displayed range figure (`measured_ci` on post-run cards with gate CI; planning approx pre-run; `suppressed` when withheld). */
  rangeSource: RangeSource;
  /** Gate's measured 95% CI bounds (in points) when `rangeSource === 'measured_ci'`. */
  measuredCiLowPts: number | null;
  measuredCiHighPts: number | null;
  /** Half-width of the gate's measured 95% CI (`(ci_high - ci_low) / 2` in points) when `rangeSource === 'measured_ci'`. */
  measuredHalfWidthPts: number | null;
  /** Planning degrees of freedom (`tasks - 1` when `tasks >= 2`, else `null` falling back to Z_95). */
  degreesOfFreedom: number | null;
  /** Critical 95% multiplier used for planning estimates (`gateT975(tasks - 1)` when `tasks >= 2`, else `GATE_Z_95`). */
  critical95: number;
  /** Expected 95% half-width (±points) of the two-arm pass-rate lift using Student-t(df=tasks-1) / normal approx (null when suppressed or boundary). */
  expectedRangePts: number | null;
  /** Smallest lift (points) confirmable at 80% power / two-sided 5% (measured MDE when available, else planning approx; null when suppressed). */
  confirmableLiftPts: number | null;
  confirmableLiftSource: ConfirmableLiftSource;
  /** Planning approx MDE (points) at this suite size & base pass rate (null when suppressed or boundary). */
  approxMdePts: number | null;
  /** True whenever any displayed figure uses the planning estimate (triggers `PLANNING_ESTIMATE_NOTE`). */
  usesPlanningEstimate: boolean;
  planningEstimateNote: string | null;
  /** Boundary-tie Safe-check floor (`computeMinAttemptsForSafe(margin)` or default 36 at margin 0.10). */
  safeCheckFloor: number;
  meetsSafeCheckFloor: boolean;
  safeCheckLabel: string;
  /** Q-4 MDE caveat reused from `suite_informativeness` (`card.informative_tasks`) or existing gate reasons. */
  mdeCaveat: MdeCaveatInfo | null;
  tasksBeatAttemptsNote: string;
}

function positiveFiniteInt(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v <= 0) return null;
  return v;
}

function validRate(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return null;
  return v;
}

function validCiBound(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 1) return null;
  return v;
}

function round1(v: number): number {
  return Math.round((v + Number.EPSILON) * 10) / 10;
}

function normalizeReasons(reasons: readonly unknown[] | string | null | undefined): string[] {
  if (!reasons) return [];
  if (Array.isArray(reasons)) return reasons.map((r) => String(r).trim()).filter(Boolean);
  const trimmed = String(reasons).trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((r) => String(r).trim()).filter(Boolean);
    } catch {
      // fall through
    }
  }
  return trimmed
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
}

/**
 * Reuses the Q-4 card guard (`gate.py:suite_informativeness` / `card.informative_tasks`,
 * parsed via `shared/claim-eligibility.ts:parseInformativeTasksLabel`).
 * Fires when `total >= 2` and `(total - informative) / total > 0.30`, matching `gate.py:1015-1022`.
 * Falls back to any pre-rendered `MDE caveat:` line in `reasons` on older rows lacking `card.informative_tasks`.
 */
export function evaluateMdeCaveat(opts: {
  cardInformativeTasks?: string | null;
  reasons?: readonly unknown[] | string | null;
}): MdeCaveatInfo | null {
  const parsed = parseInformativeTasksLabel(opts.cardInformativeTasks);
  if (parsed !== null) {
    const { informative, total } = parsed;
    const saturated = total - informative;
    const active = total >= 2 && saturated / total > MDE_CAVEAT_SATURATED_SHARE;
    return {
      active,
      informative,
      total,
      saturated,
      message: active
        ? `MDE caveat: ${saturated} of ${total} tasks sat at 0/k or k/k on both arms (${informative} of ${total} informative); MDE and interval coverage may be misleading.`
        : null,
    };
  }
  const existingLine = normalizeReasons(opts.reasons).find((line) => /^MDE caveat:/i.test(line));
  if (existingLine) {
    return {
      active: true,
      informative: null,
      total: null,
      saturated: null,
      message: existingLine,
    };
  }
  return null;
}

/**
 * Computes the "Why this many attempts" summary from suite size, base pass rate, and optional gate output.
 * Planning approximation for two equal arms of size `N = tasks × attempts` at base pass rate `p`:
 *   SE = sqrt(2 * p * (1 - p) / N)
 *   critical95 = gateT975(tasks - 1) when tasks >= 2, else GATE_Z_95
 *   expected ±range (95%) = critical95 * SE
 *   smallest confirmable lift (80% power, two-sided 5%) = (critical95 + GATE_Z_80) * SE
 */
export function computeAttemptsExplainer(input: AttemptsExplainerInput): AttemptsExplainerSummary | null {
  const tasks = positiveFiniteInt(input.tasks);
  const explicitAttempts = positiveFiniteInt(input.attempts);
  const validTrials = positiveFiniteInt(input.validTrials);

  let trialsPerArm: number | null = null;
  let attempts: number | null = explicitAttempts;
  let sizeLabel = '';

  if (tasks !== null && explicitAttempts !== null) {
    trialsPerArm = tasks * explicitAttempts;
    const taskWord = tasks === 1 ? 'task' : 'tasks';
    const attWord = explicitAttempts === 1 ? 'attempt' : 'attempts';
    sizeLabel = `${tasks} ${taskWord} × ${explicitAttempts} ${attWord} = ${trialsPerArm} per arm`;
  } else if (tasks !== null && validTrials !== null) {
    trialsPerArm = validTrials;
    const exactPerTask = validTrials / tasks;
    const taskWord = tasks === 1 ? 'task' : 'tasks';
    if (Number.isInteger(exactPerTask)) {
      attempts = exactPerTask;
      const attWord = exactPerTask === 1 ? 'attempt' : 'attempts';
      sizeLabel = `${tasks} ${taskWord} × ${exactPerTask} ${attWord} = ${trialsPerArm} per arm`;
    } else {
      attempts = null;
      sizeLabel = `${tasks} ${taskWord} × ~${round1(exactPerTask)} attempts (${trialsPerArm} valid per arm)`;
    }
  } else if (validTrials !== null) {
    trialsPerArm = validTrials;
    const trialWord = validTrials === 1 ? 'trial' : 'trials';
    sizeLabel = `${trialsPerArm} valid ${trialWord} per arm`;
  } else {
    return null;
  }

  const marginFloor =
    typeof input.margin === 'number' && Number.isFinite(input.margin) ? computeMinAttemptsForSafe(input.margin) : null;
  const safeCheckFloor = marginFloor ?? DEFAULT_SAFE_FLOOR_TRIALS;
  const meetsSafeCheckFloor = trialsPerArm >= safeCheckFloor;
  const safeCheckLabel = meetsSafeCheckFloor
    ? attempts === 1
      ? `Enough attempts for a boundary-tie Safe check (${trialsPerArm} ≥ ${safeCheckFloor} per arm; 1 attempt/task has no repeat stability)`
      : `Enough attempts for a boundary-tie Safe check (${trialsPerArm} ≥ ${safeCheckFloor} per arm)`
    : `Too few attempts for a boundary-tie Safe check (${trialsPerArm} < ${safeCheckFloor} per arm — needs ≥ ${safeCheckFloor} tasks × attempts)`;

  const degreesOfFreedom = tasks !== null && tasks >= 2 ? tasks - 1 : null;
  const critical95 = degreesOfFreedom !== null ? gateT975(degreesOfFreedom) : GATE_Z_95;

  const mdeCaveat = evaluateMdeCaveat({
    cardInformativeTasks: input.cardInformativeTasks,
    reasons: input.reasons,
  });

  const p = validRate(input.basePassRate);
  const basePassRate = p;
  const basePassRatePct = p !== null ? Math.round(p * 100) : null;
  const basePassRateSource: BasePassRateSource =
    p === null ? 'worst_case_50' : p === 0 || p === 1 ? 'boundary' : 'observed';

  // MUST-2(a): When effect figures are suppressed (Incomplete / replay-only), emit NEITHER range NOR confirmable lift.
  if (input.suppressMeasuredEffect) {
    return {
      tasks,
      attempts,
      trialsPerArm,
      sizeLabel,
      suppressed: true,
      basePassRate,
      basePassRatePct,
      basePassRateSource,
      rangeSource: 'suppressed',
      measuredCiLowPts: null,
      measuredCiHighPts: null,
      measuredHalfWidthPts: null,
      degreesOfFreedom,
      critical95,
      expectedRangePts: null,
      confirmableLiftPts: null,
      confirmableLiftSource: 'suppressed',
      approxMdePts: null,
      usesPlanningEstimate: false,
      planningEstimateNote: null,
      safeCheckFloor,
      meetsSafeCheckFloor,
      safeCheckLabel,
      mdeCaveat,
      tasksBeatAttemptsNote: TASKS_BEAT_ATTEMPTS_NOTE,
    };
  }

  let expectedRangePts: number | null = null;
  let approxMdePts: number | null = null;
  if (basePassRateSource === 'observed' && p !== null) {
    const se = Math.sqrt((2 * p * (1 - p)) / trialsPerArm);
    expectedRangePts = round1(critical95 * se * 100);
    approxMdePts = round1((critical95 + GATE_Z_80) * se * 100);
  } else if (basePassRateSource === 'worst_case_50') {
    const se = Math.sqrt((2 * 0.5 * 0.5) / trialsPerArm);
    expectedRangePts = round1(critical95 * se * 100);
    approxMdePts = round1((critical95 + GATE_Z_80) * se * 100);
  }

  // MUST-2(b): On post-run cards with gate CI, display the gate's own measured 95% interval instead of mixing
  // a pre-run normal-approx ±range with measured MDE.
  const ciLow = validCiBound(input.measuredCiLow);
  const ciHigh = validCiBound(input.measuredCiHigh);
  const hasMeasuredCi = ciLow !== null && ciHigh !== null && ciLow <= ciHigh;

  let rangeSource: RangeSource = 'unavailable';
  let measuredCiLowPts: number | null = null;
  let measuredCiHighPts: number | null = null;
  let measuredHalfWidthPts: number | null = null;
  if (hasMeasuredCi) {
    rangeSource = 'measured_ci';
    measuredCiLowPts = round1(ciLow * 100);
    measuredCiHighPts = round1(ciHigh * 100);
    measuredHalfWidthPts = round1(((ciHigh - ciLow) / 2) * 100);
  } else if (expectedRangePts !== null) {
    rangeSource = basePassRateSource === 'observed' ? 'normal_approx' : 'worst_case_50';
  }

  const measuredMde =
    typeof input.measuredMde === 'number' && Number.isFinite(input.measuredMde) && input.measuredMde > 0
      ? input.measuredMde
      : null;

  let confirmableLiftPts: number | null = null;
  let confirmableLiftSource: ConfirmableLiftSource = 'unavailable';
  if (measuredMde !== null) {
    confirmableLiftPts = round1(measuredMde * 100);
    confirmableLiftSource = 'measured_mde';
  } else if (approxMdePts !== null) {
    confirmableLiftPts = approxMdePts;
    confirmableLiftSource = basePassRateSource === 'observed' ? 'normal_approx' : 'worst_case_50';
  }

  const usesPlanningEstimate =
    rangeSource === 'normal_approx' ||
    rangeSource === 'worst_case_50' ||
    confirmableLiftSource === 'normal_approx' ||
    confirmableLiftSource === 'worst_case_50';

  return {
    tasks,
    attempts,
    trialsPerArm,
    sizeLabel,
    suppressed: false,
    basePassRate,
    basePassRatePct,
    basePassRateSource,
    rangeSource,
    measuredCiLowPts,
    measuredCiHighPts,
    measuredHalfWidthPts,
    degreesOfFreedom,
    critical95,
    expectedRangePts,
    confirmableLiftPts,
    confirmableLiftSource,
    approxMdePts,
    usesPlanningEstimate,
    planningEstimateNote: usesPlanningEstimate ? PLANNING_ESTIMATE_NOTE : null,
    safeCheckFloor,
    meetsSafeCheckFloor,
    safeCheckLabel,
    mdeCaveat,
    tasksBeatAttemptsNote: TASKS_BEAT_ATTEMPTS_NOTE,
  };
}
