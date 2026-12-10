// Shared statistics explainer ("Why this many attempts") for pre-run cost previews
// and post-run gate cards.
//
// Single TypeScript source of truth pinned by tests to:
// - evals/harbor/gate.py: Z_95 = 1.959964, Z_80 = 0.841621, MDE caveat (> 30% saturated tasks at n >= 2)
// - evals/harbor/cap_harbor/plan_suite.py: min_boundary_tie_attempts(margin, alpha=0.05) = ceil(ln(0.025)/ln(1-margin))
// - bundles/admin/app/shared/claim-eligibility.ts: parseInformativeTasksLabel() (Q-4 card guard)
//
// Suite-agnostic, pure deterministic math over suite size, base pass rate, and gate stats.

import { parseInformativeTasksLabel } from './claim-eligibility';

/** Two-sided 95% normal quantile (matches `evals/harbor/gate.py:Z_95`). */
export const GATE_Z_95 = 1.959964;

/** One-sided 80% power normal quantile (matches `evals/harbor/gate.py:Z_80`). */
export const GATE_Z_80 = 0.841621;

/** Q-4 card guard threshold: MDE caveat fires when saturated share exceeds 30% on >= 2 tasks (`gate.py:1019`). */
export const MDE_CAVEAT_SATURATED_SHARE = 0.3;

/** Default 10-point safety margin giving the 36-trial hygiene floor (`plan_suite.py:min_boundary_tie_attempts`). */
export const DEFAULT_HYGIENE_MARGIN = 0.1;

/**
 * Exact minimum total attempts per arm `N_min = ceil(ln(0.025) / ln(1 - margin))` required for an
 * all-boundary / unchanged run to clear the Safe margin (36 at margin=0.10, 72 at margin=0.05).
 * Mirrors `evals/harbor/cap_harbor/plan_suite.py:min_boundary_tie_attempts`.
 */
export function computeMinAttemptsForSafe(margin: number): number | null {
  if (!Number.isFinite(margin) || margin <= 0 || margin >= 1) return null;
  return Math.ceil(Math.log(0.025) / Math.log(1 - margin));
}

/** Hygiene floor: at least 36 tasks × attempts per arm (`computeMinAttemptsForSafe(0.10) === 36`). */
export const HYGIENE_FLOOR_TRIALS = computeMinAttemptsForSafe(DEFAULT_HYGIENE_MARGIN) ?? 36;

/** Plain-language explanation of why adding tasks beats adding attempts at fixed budget. */
export const TASKS_BEAT_ATTEMPTS_NOTE = 'Adding tasks narrows the range faster than adding attempts.';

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
  /** Gate's measured MDE in [0, 1] (post-run); reused directly when present and not suppressed. */
  measuredMde?: number | null;
  /** Optional suite safety margin in (0, 1); raises the floor above 36 when margin < 0.10. */
  margin?: number | null;
  /** Structured `card.informative_tasks` label (`"<m> of <n>"`) from `gate.py` (Q-4). */
  cardInformativeTasks?: string | null;
  /** Optional gate `reasons` array/string; fallback source for an existing `MDE caveat:` note on older rows. */
  reasons?: readonly unknown[] | string | null;
  /** True when the run is Incomplete or replay-suppressed so measured effect / MDE must not be printed. */
  suppressMeasuredEffect?: boolean;
}

export type BasePassRateSource = 'observed' | 'worst_case_50' | 'boundary';
export type ConfirmableLiftSource = 'measured_mde' | 'normal_approx' | 'worst_case_50' | 'unavailable';

export interface AttemptsExplainerSummary {
  tasks: number | null;
  attempts: number | null;
  trialsPerArm: number;
  sizeLabel: string;
  basePassRate: number | null;
  basePassRatePct: number | null;
  basePassRateSource: BasePassRateSource;
  /** Expected 95% half-width (±points) of the two-arm pass-rate lift under normal approximation. */
  expectedRangePts: number | null;
  /** Smallest lift (points) confirmable at 80% power / two-sided 5% (measured MDE when available, else normal approx). */
  confirmableLiftPts: number | null;
  confirmableLiftSource: ConfirmableLiftSource;
  /** Normal-approx MDE (points) at this suite size & base pass rate. */
  approxMdePts: number | null;
  /** Hygiene floor (at least 36 tasks × attempts per arm, or higher when a tighter suite margin applies). */
  hygieneFloor: number;
  meetsHygieneFloor: boolean;
  hygieneLabel: string;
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
 * Normal approximation for two equal arms of size `N = tasks × attempts` at base pass rate `p`:
 *   SE = sqrt(2 * p * (1 - p) / N)
 *   expected ±range (95%) = GATE_Z_95 * SE
 *   smallest confirmable lift (80% power, two-sided 5%) = (GATE_Z_95 + GATE_Z_80) * SE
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
  const hygieneFloor = Math.max(HYGIENE_FLOOR_TRIALS, marginFloor ?? HYGIENE_FLOOR_TRIALS);
  const meetsHygieneFloor = trialsPerArm >= hygieneFloor;
  const hygieneLabel = meetsHygieneFloor
    ? `Hygiene floor met (${trialsPerArm} ≥ ${hygieneFloor} per arm)`
    : `Below hygiene floor (${trialsPerArm} < ${hygieneFloor} per arm — needs ≥ ${hygieneFloor} tasks × attempts)`;

  const p = validRate(input.basePassRate);
  let basePassRate: number | null = null;
  let basePassRatePct: number | null = null;
  let basePassRateSource: BasePassRateSource = 'worst_case_50';
  let expectedRangePts: number | null = null;
  let approxMdePts: number | null = null;

  if (p !== null) {
    basePassRate = p;
    basePassRatePct = Math.round(p * 100);
    if (p === 0 || p === 1) {
      basePassRateSource = 'boundary';
    } else {
      basePassRateSource = 'observed';
      const se = Math.sqrt((2 * p * (1 - p)) / trialsPerArm);
      expectedRangePts = round1(GATE_Z_95 * se * 100);
      approxMdePts = round1((GATE_Z_95 + GATE_Z_80) * se * 100);
    }
  } else {
    basePassRateSource = 'worst_case_50';
    const se = Math.sqrt((2 * 0.5 * 0.5) / trialsPerArm);
    expectedRangePts = round1(GATE_Z_95 * se * 100);
    approxMdePts = round1((GATE_Z_95 + GATE_Z_80) * se * 100);
  }

  const measuredMde =
    !input.suppressMeasuredEffect &&
    typeof input.measuredMde === 'number' &&
    Number.isFinite(input.measuredMde) &&
    input.measuredMde > 0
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

  const mdeCaveat = evaluateMdeCaveat({
    cardInformativeTasks: input.cardInformativeTasks,
    reasons: input.reasons,
  });

  return {
    tasks,
    attempts,
    trialsPerArm,
    sizeLabel,
    basePassRate,
    basePassRatePct,
    basePassRateSource,
    expectedRangePts,
    confirmableLiftPts,
    confirmableLiftSource,
    approxMdePts,
    hygieneFloor,
    meetsHygieneFloor,
    hygieneLabel,
    mdeCaveat,
    tasksBeatAttemptsNote: TASKS_BEAT_ATTEMPTS_NOTE,
  };
}
