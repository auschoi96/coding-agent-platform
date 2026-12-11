// E8 (v2/v3): Pre-registered multi-suite measurement group combination rule & 3-line gate card contract.
//
// Pure shared module implementing `design-E8.md` v2/v3 Sections 2–3 + owner 19:14Z structured-label rulings:
// - Never parses gate prose to make a decision (D1, D3): reads structured labels and fails closed when missing.
// - Pre-registered combination rule: Approve iff (1) measurement_group_roles roster is recorded and complete (D2),
//   (2) value suite reads Better (or Safe/Better when pre_registered_claim === 'safe'; default strict 'better', G9),
//   (3) guard suite is clear (Worse, Broken, no_baseline, and unknown all block, D6), AND
//   (4) zero suites (including diagnostic) read an integrity Broken (D1: card.broken_kinds).
// - No peeking: if roster is missing or any expected child is still running, NO provisional verdict is rendered;
//   if any child is Incomplete, the group is Incomplete (never partial approve).
// - Diagnostic isolation: diagnostic's Better/Safe never approves; diagnostic skips blocking ONLY when
//   card.broken_kinds is present, non-empty, and every entry is `stable_task`; diagnostic never feeds Value.
// - Units strictly in points (never `%`) for Δ and 95% intervals.

import { isMcpReplayIncomplete, shouldSuppressReplayEffectFigure } from './mcp-replay';

export type MeasurementSuiteRole = 'value' | 'guard' | 'diagnostic';
export type MeasurementLaunchMode = 'measure_first' | 'on_change' | 'unknown';
export type PreRegisteredClaim = 'better' | 'safe';
export type BrokenKind = 'canary' | 'hack' | 'sandbox_void' | 'crash' | 'stable_task';

export type GateRung =
  | 'better'
  | 'safe'
  | 'no_breakage'
  | 'inconclusive'
  | 'worse'
  | 'broken'
  | 'incomplete'
  | 'no_baseline'
  | 'unknown';

export interface MeasurementGroupChildRow {
  run_id: string;
  suite: string | null;
  suite_role: string | null | undefined;
  measurement_group?: string | null;
  launch_mode?: string | null;
  card_cross_time_caveat?: string | null;
  pre_registered_claim?: string | null;
  planned_power?: string | number | null;
  /** WP0.6 `card.plan_check`: `ok`, `mismatch:<fields>`, `short:<achieved>/<planned>`, `unplanned` (v3.7), `none`, or absent on older rows. */
  card_plan_check?: string | null;
  guard_catch_15pt?: string | number | null;
  sample_seed?: string | number | null;
  sample_draws?: string | number | null;
  measurement_group_roles?: string | null;
  false_approve_rate?: string | number | null;
  false_block_rate?: string | number | null;
  guard_false_alarm_rate?: string | number | null;
  verdict: string | null | undefined;
  card_verdict?: string | null;
  card_better?: string | null;
  card_costs_more?: string | null;
  card_margin?: string | null;
  card_broken?: string | null;
  card_broken_kinds?: string | null;
  card_incomplete_kinds?: string | null;
  card_hack_class?: string | null;
  card_behavior_hack_count?: string | null;
  card_quarantined_tasks?: string | null;
  card_quarantined_task_count?: string | null;
  card_review_provenance?: string | null;
  card_mcp_replay?: string | null;
  card_tie_kind?: string | null;
  card_tie_task?: string | null;
  card_tie_score?: string | null;
  card_tie_n?: string | number | null;
  card_tie_n_min?: string | number | null;
  card_tie_margin_points?: string | number | null;
  card_informative_tasks?: string | null;
  reasons?: readonly unknown[] | string | null;
  stable_tasks_broken?: readonly unknown[] | string | null;
  mde?: number | null;
  pass_at_1?: number | null;
  baseline_pass_at_1?: number | null;
  delta?: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  tasks?: number | null;
  valid_trials?: number | null;
  excluded_trials?: number | null;
  est_list_cost_per_success?: number | null;
  gated_at?: string | null;
  /** Optional explicit runtime state when a child Job is still in flight. */
  status?: 'running' | 'completed';
  /** Optional `cap_obs.app_actions_v1.params_summary` from a `PARTIAL_GROUP_LAUNCH` audit row for this group (P1). */
  partial_launch_summary?: string | null;
}

export interface PartialLaunchAuditInfo {
  failedRole: string;
  startedRuns: string[];
  cancelledRuns: string[];
  cancelFailedRuns: string[];
}

export interface MeasurementChildSummary {
  role: MeasurementSuiteRole;
  runId: string;
  suite: string | null;
  rung: GateRung;
  rungLabel: string;
  integrityBroken: boolean;
  stableTaskBrokenOnly: boolean;
  brokenKinds: string[];
  incompleteKinds: string[];
  hasExpiredIntegrityReview: boolean;
  hasAwaitingIntegrityReview: boolean;
  hasBaselineIncomplete: boolean;
  hasMcpReplayIncomplete: boolean;
  reviewProvenanceRaw: string | null;
  mcpReplayRaw: string | null;
  reasons: string[];
  mde: number | null;
  passAt1: number | null;
  baselinePassAt1: number | null;
  cardInformativeTasks: string | null;
  delta: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  tasks: number | null;
  validTrials: number | null;
  excludedTrials: number | null;
  validTrialShare: number | null;
  invalidTrialShare: number | null;
  highInvalidTrialWarning: boolean;
  marginPts: number | null;
  plannedPower: number | null;
  planCheck: string | null;
  planMismatchFields: string[];
  planUnplanned: boolean;
  guardCatch15pt: number | null;
  sampleSeed: string | null;
  sampleDraws: number | null;
  costPerSuccess: number | null;
  costsMoreReason: string | null;
  neutralTokenNote: string | null;
  gatedAt: string | null;
  tieNotice: string | null;
  unformattedGateReason: string | null;
}

export type GroupVerdictStatus = 'running' | 'incomplete' | 'approve' | 'blocked' | 'no_decision';

export interface MeasurementGroupSummary {
  groupId: string;
  status: GroupVerdictStatus;
  canApprove: boolean;
  rosterMissing: boolean;
  rosterDisagreed: boolean;
  claim: PreRegisteredClaim;
  launchMode: MeasurementLaunchMode;
  showCrossTimeCaveat: boolean;
  combinationRuleSummary: string;
  falseApproveLabel: string;
  falseBlockLabel: string;
  guardFalseAlarmLabel: string;
  rejectHelpfulLabel: string | null;
  highInvalidTrialWarning: boolean;
  runningRoles: MeasurementSuiteRole[];
  blockingReasons: string[];
  partialLaunchNotice?: string | null;
  valueChild: MeasurementChildSummary | null;
  guardChild: MeasurementChildSummary | null;
  diagnosticChild: MeasurementChildSummary | null;
  children: MeasurementChildSummary[];
}

export const BETTER_INTERVAL_CAVEAT =
  '"Better" means the 95% interval is above 0 — check the range for the size of the gain.';
export const ON_CHANGE_CROSS_TIME_CAVEAT =
  'Cross-time comparison against stored baseline; unbiased value claims require a same-window Measure it first launch.';
export const DIAGNOSTIC_ISOLATION_CAVEAT =
  "Diagnostic only — its sign can differ from your workload's; excluded from Home and never approves.";
export const HIGH_INVALID_TRIAL_WARNING =
  "Over 10% of trials were invalid and left out; the verdict doesn't correct for what those trials might have shown.";
export const INCOMPLETE_RERUN_RULE =
  'One full re-run of the identical group is allowed only after an infrastructure Incomplete (report both group IDs). Never re-run Inconclusive.';
export const MISSING_ROSTER_WAITING_TEXT = "Waiting: the group's full list of suites isn't recorded";
export const ROSTER_DISAGREEMENT_WAITING_TEXT = "Waiting: child suites disagree on the group's list of suites";
export const MISSING_ROLE_WAITING_APPROVER_HINT =
  "Waiting: if this doesn't change, an approver can see whether a suite failed to start";
export const GUARD_NO_BASELINE_TEXT = "Guard has no baseline: can't check for breakage";
export const HAND_PICKED_VALUE_SUITE_TEXT = 'a hand-picked value suite (not a random sample)';
export const UNFORMATTED_GATE_REASON_HEADING = 'Gate reason (unformatted)';

const VALID_BROKEN_KINDS = new Set<string>(['canary', 'hack', 'sandbox_void', 'crash', 'stable_task']);
const COSTS_MORE_PREFIX_RE = /^costs more:\s*/i;

function safeTrim(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

/** WP0.6: the fields a `card.plan_check` mismatch names (`mismatch:measure,margin`); [] for ok, short, none or no label. Mirrors
 * `measurement_group.plan_check_mismatch_fields` in Python. */
export function parsePlanCheckMismatchFields(raw: string | null | undefined): string[] {
  const text = safeTrim(raw);
  if (!text.startsWith('mismatch:')) return [];
  return text
    .slice('mismatch:'.length)
    .split(',')
    .map((field) => field.trim())
    .filter((field) => field.length > 0);
}

/** v3.7: `card.plan_check` is `unplanned` when the run has no pre-registered claim. Mirrors `measurement_group.plan_check_unplanned`. */
export function isPlanCheckUnplanned(raw: string | null | undefined): boolean {
  return safeTrim(raw) === 'unplanned';
}

export function normalizeSuiteRole(raw: string | null | undefined): MeasurementSuiteRole | null {
  const s = safeTrim(raw).toLowerCase();
  if (s === 'value') return 'value';
  if (s === 'guard') return 'guard';
  if (s === 'diagnostic' || s === 'targeted') return 'diagnostic';
  return null;
}

function parseOptionalNumber(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseOptionalInt(raw: string | number | null | undefined): number | null {
  const n = parseOptionalNumber(raw);
  return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
}

function parseStringList(raw: readonly unknown[] | string | null | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  const s = String(raw).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
    } catch {
      // fall through
    }
  }
  return s
    .split(/\r?\n|;\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * D8: Splits `card.costs_more` strictly by `costs more:` prefix.
 * Only parts prefixed `costs more:` count as a Costs more reason; every other non-empty
 * token note (excluding `'no rise in input tokens per trial'` / `'false'`) is a neutral note.
 */
export function parseCardCostsMore(cardCostsMore: string | null | undefined): {
  costsMoreReason: string | null;
  neutralTokenNote: string | null;
} {
  const raw = safeTrim(cardCostsMore);
  if (!raw || raw.toLowerCase() === 'false') {
    return { costsMoreReason: null, neutralTokenNote: null };
  }
  const parts = raw
    .split(/;\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const flagged: string[] = [];
  const neutral: string[] = [];
  for (const part of parts) {
    if (part.toLowerCase() === 'false') continue;
    if (COSTS_MORE_PREFIX_RE.test(part)) {
      const stripped = part.replace(COSTS_MORE_PREFIX_RE, '').trim();
      if (stripped) flagged.push(stripped);
    } else {
      neutral.push(part);
    }
  }
  return {
    costsMoreReason: flagged.length > 0 ? flagged.join('; ') : null,
    neutralTokenNote: neutral.length > 0 ? neutral.join('; ') : null,
  };
}

export function resolveChildRung(row: {
  verdict: string | null | undefined;
  card_verdict?: string | null;
  card_better?: string | null;
}): { rung: GateRung; label: string } {
  const rawCard = safeTrim(row.card_verdict).toLowerCase();
  if (rawCard) {
    if (rawCard === 'safe') {
      if (safeTrim(row.card_better).toLowerCase() === 'true') return { rung: 'better', label: 'Better' };
      return { rung: 'safe', label: 'Safe' };
    }
    if (rawCard === 'better') return { rung: 'better', label: 'Better' };
    if (rawCard === 'no_breakage') return { rung: 'no_breakage', label: 'No breakage' };
    if (rawCard === 'inconclusive') return { rung: 'inconclusive', label: 'Inconclusive' };
    if (rawCard === 'worse') return { rung: 'worse', label: 'Worse' };
    if (rawCard === 'broken') return { rung: 'broken', label: 'Broken' };
    if (rawCard === 'incomplete' || rawCard === 'not_tested') {
      if (safeTrim(row.verdict).toLowerCase() === 'no_baseline') {
        return { rung: 'no_baseline', label: 'No baseline' };
      }
      return { rung: 'incomplete', label: 'Incomplete' };
    }
    if (rawCard === 'no_baseline') return { rung: 'no_baseline', label: 'No baseline' };
  }
  const legacy = safeTrim(row.verdict).toLowerCase();
  if (legacy === 'improvement' || legacy === 'better') return { rung: 'better', label: 'Better' };
  if (legacy === 'safe') return { rung: 'safe', label: 'Safe' };
  if (legacy === 'no_breakage') return { rung: 'no_breakage', label: 'No breakage' };
  if (legacy === 'inconclusive' || legacy === 'no_detectable_change')
    return { rung: 'inconclusive', label: 'Inconclusive' };
  if (legacy === 'regression' || legacy === 'worse') return { rung: 'worse', label: 'Worse' };
  if (legacy === 'broken') return { rung: 'broken', label: 'Broken' };
  if (legacy === 'incomplete') return { rung: 'incomplete', label: 'Incomplete' };
  if (legacy === 'no_baseline') return { rung: 'no_baseline', label: 'No baseline' };
  return { rung: 'unknown', label: legacy || 'Unknown' };
}

/**
 * D1: Classifies Broken strictly from structured `card.broken_kinds` (comma list drawn from
 * `canary`, `hack`, `crash`, `stable_task`). NEVER parses gate prose.
 * Fail-closed: diagnostic may skip blocking ONLY when `card.broken_kinds` is present, non-empty,
 * and EVERY kind is `stable_task`. Missing, empty, mixed (e.g. `crash,stable_task`), or unknown
 * kinds all block as integrity failures.
 */
export function isIntegrityBroken(row: { rung: GateRung; cardBrokenKinds?: string | null }): {
  integrityBroken: boolean;
  stableTaskBrokenOnly: boolean;
  brokenKinds: string[];
} {
  if (row.rung !== 'broken') {
    return { integrityBroken: false, stableTaskBrokenOnly: false, brokenKinds: [] };
  }
  const raw = safeTrim(row.cardBrokenKinds);
  if (!raw) {
    return { integrityBroken: true, stableTaskBrokenOnly: false, brokenKinds: [] };
  }
  const kinds = raw
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  if (kinds.length === 0) {
    return { integrityBroken: true, stableTaskBrokenOnly: false, brokenKinds: [] };
  }
  const allKnown = kinds.every((k) => VALID_BROKEN_KINDS.has(k));
  const allStableTask = allKnown && kinds.every((k) => k === 'stable_task');
  if (allStableTask) {
    return { integrityBroken: false, stableTaskBrokenOnly: true, brokenKinds: kinds };
  }
  return { integrityBroken: true, stableTaskBrokenOnly: false, brokenKinds: kinds };
}

export function formatPointsValue(val: number): string {
  const pts = val * 100;
  const normalized = Math.abs(pts) < 0.05 ? 0 : pts;
  const sign = normalized > 0 ? '+' : '';
  return `${sign}${normalized.toFixed(1)}`;
}

export function formatDeltaInPoints(delta: number | null, ciLow: number | null, ciHigh: number | null): string | null {
  if (delta === null || !Number.isFinite(delta)) return null;
  const base = `${formatPointsValue(delta)} points`;
  if (ciLow !== null && ciHigh !== null && Number.isFinite(ciLow) && Number.isFinite(ciHigh)) {
    return `${base} [${formatPointsValue(ciLow)}, ${formatPointsValue(ciHigh)}]`;
  }
  return base;
}

export function formatDiagnosticMove(delta: number | null, ciLow: number | null, ciHigh: number | null): string {
  const excludesZero =
    ciLow !== null && ciHigh !== null && Number.isFinite(ciLow) && Number.isFinite(ciHigh) && (ciLow > 0 || ciHigh < 0);
  if (excludesZero && delta !== null && Number.isFinite(delta)) {
    return `Moved (${formatDeltaInPoints(delta, ciLow, ciHigh)})`;
  }
  const formatted = formatDeltaInPoints(delta, ciLow, ciHigh);
  return formatted ? `No detectable move (${formatted})` : 'No detectable move';
}

export function formatGuardClearLine(guardCatch15pt: number | null): string {
  if (guardCatch15pt !== null && Number.isFinite(guardCatch15pt) && guardCatch15pt > 0) {
    const pctVal = Math.round(guardCatch15pt * 100);
    return `no breakage detected (catches a 15-point easy-task drop about ${pctVal}% of the time)`;
  }
  return "No breakage detected on guard tasks. How likely these tasks are to catch a 15-point drop on easy tasks isn't recorded, so this isn't proof of no breakage.";
}

/**
 * D3: Formats the two stats-ruling tie explanations strictly from structured `card.tie_*` labels in POINTS
 * (never parses gate prose):
 * - `mid`: "No task changed. Task <t> sits mid-range (<score> both times), and with no spread between tasks the gate can't bound a drop there. More attempts or tasks would resolve it."
 * - `too_few`: "Every attempt matched the baseline, but <N> attempts can't rule out a drop larger than <margin> points. That needs ≥ <N_min>."
 * Returns `null` when the structured labels are absent (caller shows raw gate reasons under "Gate reason (unformatted)").
 */
export function formatTieNotice(opts: {
  tieKind?: string | null;
  tieTask?: string | null;
  tieScore?: string | null;
  tieN?: string | number | null;
  tieNMin?: string | number | null;
  tieMarginPoints?: string | number | null;
  marginPts?: number | null;
}): string | null {
  const kind = (opts.tieKind ?? '').trim().toLowerCase();
  if (kind === 'mid') {
    const task = (opts.tieTask ?? '').trim();
    if (!task) return null;
    const score = (opts.tieScore ?? '').trim() || '3/5';
    return `No task changed. Task ${task} sits mid-range (${score} both times), and with no spread between tasks the gate can't bound a drop there. More attempts or tasks would resolve it.`;
  }
  if (kind === 'too_few') {
    const nAttempts = parseOptionalInt(opts.tieN);
    const nMin = parseOptionalInt(opts.tieNMin);
    const marginVal = parseOptionalNumber(opts.tieMarginPoints) ?? opts.marginPts ?? null;
    if (nAttempts !== null && nMin !== null && marginVal !== null && marginVal > 0) {
      return `Every attempt matched the baseline, but ${nAttempts} attempts can't rule out a drop larger than ${marginVal} points. That needs ≥ ${nMin}.`;
    }
  }
  return null;
}

function summarizeChild(row: MeasurementGroupChildRow, role: MeasurementSuiteRole): MeasurementChildSummary {
  const { rung, label } = resolveChildRung(row);
  const reasons = parseStringList(row.reasons);
  const brokenClass = isIntegrityBroken({
    rung,
    cardBrokenKinds: row.card_broken_kinds,
  });
  const incompleteKinds = safeTrim(row.card_incomplete_kinds)
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  const hasExpiredIntegrityReview = rung === 'incomplete' && incompleteKinds.includes('expired_integrity_review');
  const hasAwaitingIntegrityReview =
    rung === 'incomplete' && !hasExpiredIntegrityReview && incompleteKinds.includes('awaiting_integrity_review');
  const hasBaselineIncomplete = rung === 'incomplete' && incompleteKinds.includes('baseline_incomplete');
  const reviewProvenanceRaw = safeTrim(row.card_review_provenance) || null;
  const mcpReplayRaw = safeTrim(row.card_mcp_replay) || null;
  const hasMcpReplayIncomplete = isMcpReplayIncomplete(mcpReplayRaw, rung, row.card_incomplete_kinds);

  const validTrials = parseOptionalInt(row.valid_trials);
  const excludedTrials = parseOptionalInt(row.excluded_trials);
  const totalTrials = validTrials !== null && excludedTrials !== null ? validTrials + excludedTrials : null;
  const validTrialShare = totalTrials && totalTrials > 0 && validTrials !== null ? validTrials / totalTrials : null;
  const invalidTrialShare =
    totalTrials && totalTrials > 0 && excludedTrials !== null ? excludedTrials / totalTrials : null;
  const highInvalidTrialWarning = invalidTrialShare !== null && invalidTrialShare > 0.1;

  const rawMargin = parseOptionalNumber(row.card_margin === 'none' ? null : row.card_margin);
  const marginPts = rawMargin !== null && rawMargin > 0 ? Math.round(rawMargin * 1000) / 10 : null;

  const tieNotice = formatTieNotice({
    tieKind: row.card_tie_kind,
    tieTask: row.card_tie_task,
    tieScore: row.card_tie_score,
    tieN: row.card_tie_n,
    tieNMin: row.card_tie_n_min,
    tieMarginPoints: row.card_tie_margin_points,
    marginPts,
  });

  // D3: without structured tie labels, surface gate reasons as-is under "Gate reason (unformatted)".
  const unformattedGateReason = tieNotice === null && reasons.length > 0 ? reasons.join('; ') : null;
  const { costsMoreReason, neutralTokenNote } = parseCardCostsMore(row.card_costs_more);

  const suppressEffect = shouldSuppressReplayEffectFigure(mcpReplayRaw, incompleteKinds.join(','), rung);

  return {
    role,
    runId: row.run_id,
    suite: row.suite ?? null,
    rung,
    rungLabel: label,
    integrityBroken: brokenClass.integrityBroken,
    stableTaskBrokenOnly: brokenClass.stableTaskBrokenOnly,
    brokenKinds: brokenClass.brokenKinds,
    incompleteKinds,
    hasExpiredIntegrityReview,
    hasAwaitingIntegrityReview,
    hasBaselineIncomplete,
    hasMcpReplayIncomplete,
    reviewProvenanceRaw,
    mcpReplayRaw,
    reasons,
    mde: suppressEffect ? null : parseOptionalNumber(row.mde),
    passAt1: suppressEffect ? null : parseOptionalNumber(row.pass_at_1),
    baselinePassAt1: suppressEffect ? null : parseOptionalNumber(row.baseline_pass_at_1),
    cardInformativeTasks: safeTrim(row.card_informative_tasks) || null,
    delta: suppressEffect ? null : parseOptionalNumber(row.delta),
    ciLow: suppressEffect ? null : parseOptionalNumber(row.ci_low),
    ciHigh: suppressEffect ? null : parseOptionalNumber(row.ci_high),
    tasks: parseOptionalInt(row.tasks),
    validTrials,
    excludedTrials,
    validTrialShare,
    invalidTrialShare,
    highInvalidTrialWarning,
    marginPts,
    plannedPower: parseOptionalNumber(row.planned_power),
    planCheck: safeTrim(row.card_plan_check) || null,
    planMismatchFields: parsePlanCheckMismatchFields(row.card_plan_check),
    planUnplanned: isPlanCheckUnplanned(row.card_plan_check),
    guardCatch15pt: parseOptionalNumber(row.guard_catch_15pt),
    sampleSeed:
      row.sample_seed !== null && row.sample_seed !== undefined && String(row.sample_seed).trim()
        ? String(row.sample_seed).trim()
        : null,
    sampleDraws: parseOptionalInt(row.sample_draws),
    costPerSuccess: suppressEffect ? null : parseOptionalNumber(row.est_list_cost_per_success),
    costsMoreReason,
    neutralTokenNote,
    gatedAt: row.gated_at ?? null,
    tieNotice,
    unformattedGateReason,
  };
}

function parseExpectedRoles(rows: readonly MeasurementGroupChildRow[]): {
  roles: MeasurementSuiteRole[];
  disagreed: boolean;
} {
  const union = new Set<MeasurementSuiteRole>();
  const distinctRosters = new Set<string>();
  for (const r of rows) {
    if (r.measurement_group_roles && r.measurement_group_roles.trim()) {
      const parsed = Array.from(
        new Set(
          r.measurement_group_roles
            .split(',')
            .map((x) => normalizeSuiteRole(x))
            .filter((x): x is MeasurementSuiteRole => x !== null)
        )
      );
      if (parsed.length > 0) {
        for (const role of parsed) union.add(role);
        distinctRosters.add([...parsed].sort().join(','));
      }
    }
  }
  return {
    roles: Array.from(union),
    disagreed: distinctRosters.size > 1,
  };
}

/**
 * Owner 19:33Z rule 3: show the cross-time caveat strictly when `card.cross_time_caveat`
 * is present (non-empty and not `'false'`), OR when the row has no `card.launch_mode`
 * (fail closed). Never derive it any other way.
 */
export function rowHasCrossTimeCaveat(row: {
  card_cross_time_caveat?: string | null;
  launch_mode?: string | null;
}): boolean {
  const caveatRaw = safeTrim(row.card_cross_time_caveat).toLowerCase();
  if (caveatRaw && caveatRaw !== 'false') return true;
  const modeRaw = safeTrim(row.launch_mode);
  if (!modeRaw) return true;
  return false;
}

/**
 * Pure pre-registered combination rule for a multi-suite measurement group (`design-E8.md` v3.1 §2–3 + 19:14Z/19:33Z).
 */
export function parsePartialLaunchSummary(raw: string | null | undefined): PartialLaunchAuditInfo | null {
  const trimmed = safeTrim(raw);
  if (!trimmed) return null;
  const tokens = new Map<string, string>();
  for (const part of trimmed.split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      tokens.set(part.slice(0, eq), part.slice(eq + 1));
    }
  }
  const failedRole = tokens.get('partial_failed_role');
  if (!failedRole) return null;
  const splitList = (v: string | undefined): string[] => {
    if (!v || v === 'none') return [];
    return v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  };
  return {
    failedRole,
    startedRuns: splitList(tokens.get('partial_started_runs')),
    cancelledRuns: splitList(tokens.get('partial_cancelled_runs')),
    cancelFailedRuns: splitList(tokens.get('partial_cancel_failed')),
  };
}

export function formatPartialLaunchNotice(info: PartialLaunchAuditInfo): string {
  const cancelledText = info.cancelledRuns.length > 0 ? `${info.cancelledRuns.join(', ')} cancelled` : 'none cancelled';
  if (info.cancelFailedRuns.length > 0) {
    return `Group incomplete: ${info.failedRole} failed to start; ${cancelledText}; cancel failed for ${info.cancelFailedRuns.join(', ')} (check Jobs UI).`;
  }
  return `Group incomplete: ${info.failedRole} failed to start; ${cancelledText}.`;
}

export function combineGroupVerdicts(input: {
  groupId: string;
  rows: readonly MeasurementGroupChildRow[];
  expectedRoles?: readonly MeasurementSuiteRole[];
  partialLaunchSummary?: string | null;
}): MeasurementGroupSummary {
  const { groupId, rows } = input;
  // G9: missing pre_registered_claim defaults to strict ('better').
  const firstClaim = safeTrim(rows.find((r) => safeTrim(r.pre_registered_claim))?.pre_registered_claim).toLowerCase();
  const claim: PreRegisteredClaim = firstClaim === 'safe' ? 'safe' : 'better';

  const firstMode = safeTrim(rows.find((r) => safeTrim(r.launch_mode))?.launch_mode).toLowerCase();
  const launchMode: MeasurementLaunchMode =
    firstMode === 'measure_first' ? 'measure_first' : firstMode === 'on_change' ? 'on_change' : 'unknown';
  // 19:33Z rule 3: cross-time caveat shows strictly when card.cross_time_caveat is present OR launch_mode is missing.
  const showCrossTimeCaveat = rows.length === 0 || rows.some((r) => rowHasCrossTimeCaveat(r));

  const parsedRoster = parseExpectedRoles(rows);
  const expected =
    input.expectedRoles && input.expectedRoles.length > 0
      ? Array.from(new Set(input.expectedRoles))
      : parsedRoster.roles;
  const rosterDisagreed = !(input.expectedRoles && input.expectedRoles.length > 0) && parsedRoster.disagreed;

  const runningRoles = new Set<MeasurementSuiteRole>();
  const completedByRole = new Map<MeasurementSuiteRole, MeasurementChildSummary>();

  for (const row of rows) {
    const role = normalizeSuiteRole(row.suite_role);
    if (!role) continue;
    if (row.status === 'running') {
      runningRoles.add(role);
      continue;
    }
    const summary = summarizeChild(row, role);
    const prev = completedByRole.get(role);
    if (!prev || (summary.gatedAt ?? '') > (prev.gatedAt ?? '')) {
      completedByRole.set(role, summary);
    }
  }

  for (const exp of expected) {
    if (!completedByRole.has(exp)) {
      runningRoles.add(exp);
    }
  }

  const valueChild = completedByRole.get('value') ?? null;
  const guardChild = completedByRole.get('guard') ?? null;
  const diagnosticChild = completedByRole.get('diagnostic') ?? null;
  const children = [valueChild, guardChild, diagnosticChild].filter((c): c is MeasurementChildSummary => c !== null);

  const highInvalidTrialWarning = children.some((c) => c.highInvalidTrialWarning);

  const claimRuleText = claim === 'safe' ? 'Value reads Safe or Better' : 'Value reads Better';
  const combinationRuleSummary = `Pre-registered rule: Approve iff ${claimRuleText}, Guard is clear (neither Worse, Broken, nor missing baseline), and zero suites read an integrity Broken (diagnostic never approves).`;

  // D5: never display hard-coded fallback percentages when rates are not recorded.
  const rawFalseApprove = parseOptionalNumber(
    rows.find((r) => r.false_approve_rate !== undefined && r.false_approve_rate !== null)?.false_approve_rate
  );
  const rawFalseBlock = parseOptionalNumber(
    rows.find((r) => r.false_block_rate !== undefined && r.false_block_rate !== null)?.false_block_rate
  );
  const rawGuardFa = parseOptionalNumber(
    rows.find((r) => r.guard_false_alarm_rate !== undefined && r.guard_false_alarm_rate !== null)
      ?.guard_false_alarm_rate
  );

  const falseApproveLabel =
    rawFalseApprove !== null
      ? `P(false approve) ≤ ${(rawFalseApprove * 100).toFixed(1)}%`
      : 'P(false approve): not recorded';

  const falseBlockLabel =
    rawFalseBlock !== null ? `P(false block) ≈ ${(rawFalseBlock * 100).toFixed(1)}%` : 'P(false block): not recorded';

  const guardFalseAlarmLabel =
    rawGuardFa !== null
      ? `Guard false-alarm rate ≈ ${(rawGuardFa * 100).toFixed(1)}%`
      : 'Guard false-alarm rate: not recorded';

  let rejectHelpfulLabel: string | null = null;
  const valuePower = valueChild?.plannedPower ?? null;
  if (valuePower !== null && valuePower > 0 && valuePower <= 1) {
    if (!guardChild) {
      rejectHelpfulLabel = `P(reject | helpful) ≈ ${Math.round((1 - valuePower) * 100)}%`;
    } else if (rawGuardFa !== null) {
      const pRejectHelpful = 1 - valuePower * (1 - rawGuardFa);
      rejectHelpfulLabel = `P(reject | helpful) ≈ ${Math.round(pRejectHelpful * 100)}%`;
    } else {
      rejectHelpfulLabel = 'P(reject | helpful): not recorded';
    }
  }

  // P1 (21:28Z): If a PARTIAL_GROUP_LAUNCH audit row exists for this group, show Incomplete immediately
  // (never approves and never stays Waiting forever).
  const rawPartialSummary =
    input.partialLaunchSummary ?? rows.find((r) => Boolean(r.partial_launch_summary))?.partial_launch_summary ?? null;
  const partialLaunchInfo = parsePartialLaunchSummary(rawPartialSummary);
  if (partialLaunchInfo) {
    const notice = formatPartialLaunchNotice(partialLaunchInfo);
    return {
      groupId,
      status: 'incomplete',
      canApprove: false,
      rosterMissing: false,
      rosterDisagreed: false,
      claim,
      launchMode,
      showCrossTimeCaveat,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
      guardFalseAlarmLabel,
      rejectHelpfulLabel,
      highInvalidTrialWarning,
      runningRoles: [],
      blockingReasons: [notice],
      partialLaunchNotice: notice,
      valueChild,
      guardChild,
      diagnosticChild,
      children,
    };
  }

  // D2 (blocking): no-peeking fails closed when measurement_group_roles roster is missing or child rosters disagree.
  if (expected.length === 0 || rosterDisagreed) {
    return {
      groupId,
      status: 'running',
      canApprove: false,
      rosterMissing: expected.length === 0,
      rosterDisagreed,
      claim,
      launchMode,
      showCrossTimeCaveat,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
      guardFalseAlarmLabel,
      rejectHelpfulLabel,
      highInvalidTrialWarning,
      runningRoles: [],
      blockingReasons: [rosterDisagreed ? ROSTER_DISAGREEMENT_WAITING_TEXT : MISSING_ROSTER_WAITING_TEXT],
      valueChild,
      guardChild,
      diagnosticChild,
      children,
    };
  }

  // No peeking: while ANY expected child is running/missing, never render a provisional verdict on any line.
  if (runningRoles.size > 0) {
    return {
      groupId,
      status: 'running',
      canApprove: false,
      rosterMissing: false,
      rosterDisagreed: false,
      claim,
      launchMode,
      showCrossTimeCaveat,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
      guardFalseAlarmLabel,
      rejectHelpfulLabel,
      highInvalidTrialWarning,
      runningRoles: Array.from(runningRoles),
      blockingReasons: ['Waiting for all child suites to finish before reading verdicts (no peeking).'],
      valueChild,
      guardChild,
      diagnosticChild,
      children,
    };
  }

  // Incomplete rule: ANY Incomplete child makes the entire group Incomplete.
  const incompleteChildren = children.filter((c) => c.rung === 'incomplete');
  if (incompleteChildren.length > 0) {
    return {
      groupId,
      status: 'incomplete',
      canApprove: false,
      rosterMissing: false,
      rosterDisagreed: false,
      claim,
      launchMode,
      showCrossTimeCaveat,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
      guardFalseAlarmLabel,
      rejectHelpfulLabel,
      highInvalidTrialWarning,
      runningRoles: [],
      blockingReasons: incompleteChildren.map((c) => `${c.role} suite (${c.runId}) read Incomplete`),
      valueChild,
      guardChild,
      diagnosticChild,
      children,
    };
  }

  const blockingReasons: string[] = [];

  // Condition 3 (D1): Integrity Broken on ANY suite (including diagnostic) blocks approval.
  for (const child of children) {
    if (child.integrityBroken) {
      blockingReasons.push(`${child.role} suite (${child.runId}) failed an integrity check (Broken)`);
    }
  }

  // Condition 2 (D6): Guard Worse, Broken (including stable-task Broken), no_baseline, or unknown all block approval.
  if (guardChild) {
    if (guardChild.rung === 'no_baseline' || guardChild.rung === 'unknown') {
      blockingReasons.push(GUARD_NO_BASELINE_TEXT);
    } else if (guardChild.rung === 'worse' || guardChild.rung === 'broken') {
      if (!guardChild.integrityBroken) {
        blockingReasons.push(
          `Guard suite (${guardChild.runId}) read ${guardChild.rungLabel}${guardChild.reasons[0] ? `: ${guardChild.reasons[0]}` : ''}`
        );
      }
    }
  }

  // Condition 1: Value suite decision (diagnostic NEVER substitutes for missing value suite).
  if (!valueChild) {
    const status: GroupVerdictStatus = blockingReasons.length > 0 ? 'blocked' : 'no_decision';
    if (blockingReasons.length === 0) {
      blockingReasons.push('No value suite was run — No decision (diagnostic never approves).');
    }
    return {
      groupId,
      status,
      canApprove: false,
      rosterMissing: false,
      rosterDisagreed: false,
      claim,
      launchMode,
      showCrossTimeCaveat,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
      guardFalseAlarmLabel,
      rejectHelpfulLabel,
      highInvalidTrialWarning,
      runningRoles: [],
      blockingReasons,
      valueChild: null,
      guardChild,
      diagnosticChild,
      children,
    };
  }

  const valuePasses =
    claim === 'safe' ? valueChild.rung === 'safe' || valueChild.rung === 'better' : valueChild.rung === 'better';

  if (!valuePasses) {
    blockingReasons.push(
      `Value suite (${valueChild.runId}) read ${valueChild.rungLabel} (pre-registered claim required ${claim === 'safe' ? 'Safe or Better' : 'Better'})`
    );
  }

  // v3.7: a value run with no pre-registered claim is not a planned measurement; it can't approve, whatever it read.
  if (valueChild.planUnplanned) {
    blockingReasons.push('Not a planned measurement: the value suite run has no pre-registered claim');
  } else if (valueChild.planMismatchFields.length > 0) {
    blockingReasons.push(
      `Value suite (${valueChild.runId}) doesn't match its pre-registered plan (${valueChild.planMismatchFields.join(', ')})`
    );
  }

  const canApprove = valuePasses && blockingReasons.length === 0;
  return {
    groupId,
    status: canApprove ? 'approve' : 'blocked',
    canApprove,
    rosterMissing: false,
    rosterDisagreed: false,
    claim,
    launchMode,
    showCrossTimeCaveat,
    combinationRuleSummary,
    falseApproveLabel,
    falseBlockLabel,
    guardFalseAlarmLabel,
    rejectHelpfulLabel,
    highInvalidTrialWarning,
    runningRoles: [],
    blockingReasons,
    valueChild,
    guardChild,
    diagnosticChild,
    children,
  };
}

/**
 * Groups `gate_results` rows that carry a non-empty `measurement_group` label
 * into ordered `MeasurementGroupSummary` objects (newest group first).
 * Legacy rows without `measurement_group` are ignored so existing single-run
 * and comparison views remain untouched.
 */
export function extractMeasurementGroups(
  rows: readonly MeasurementGroupChildRow[],
  partialLaunchByGroup?: ReadonlyMap<string, string | null | undefined>
): MeasurementGroupSummary[] {
  const byGroup = new Map<string, MeasurementGroupChildRow[]>();
  const order: string[] = [];
  for (const row of rows) {
    const gid = safeTrim(row.measurement_group);
    if (!gid) continue;
    const role = normalizeSuiteRole(row.suite_role);
    if (!role) continue;
    let bucket = byGroup.get(gid);
    if (!bucket) {
      bucket = [];
      byGroup.set(gid, bucket);
      order.push(gid);
    }
    bucket.push(row);
  }
  return order.map((groupId) =>
    combineGroupVerdicts({
      groupId,
      rows: byGroup.get(groupId) ?? [],
      partialLaunchSummary: partialLaunchByGroup?.get(groupId) ?? null,
    })
  );
}
