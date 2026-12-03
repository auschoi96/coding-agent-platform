// E8 (v2): Pre-registered multi-suite measurement group combination rule & 3-line gate card contract.
//
// Pure shared module implementing `design-E8.md` v2 Sections 2–3:
// - Pre-registered combination rule: Approve iff (1) value suite reads Better (or Safe/Better when
//   pre_registered_claim === 'safe'), (2) guard suite reads neither Worse nor Broken, AND (3) zero
//   suites (including diagnostic) read an integrity Broken.
// - No peeking: if any expected child is still running, NO provisional verdict is rendered on any line;
//   if any child is Incomplete, the group is Incomplete (never partial approve).
// - Diagnostic isolation: diagnostic's Better/Safe never approves; diagnostic's stable-task Broken
//   never blocks (only diagnostic integrity Broken blocks); diagnostic never feeds the Value page.
// - Units strictly in points (never `%`) for Δ and 95% intervals.

export type MeasurementSuiteRole = 'value' | 'guard' | 'diagnostic';
export type MeasurementLaunchMode = 'measure_first' | 'on_change';
export type PreRegisteredClaim = 'better' | 'safe';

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
  pre_registered_claim?: string | null;
  planned_power?: string | number | null;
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
  card_tie_kind?: string | null;
  card_tie_task?: string | null;
  card_tie_score?: string | null;
  card_tie_attempts?: string | number | null;
  card_tie_min_attempts?: string | number | null;
  reasons?: readonly unknown[] | string | null;
  stable_tasks_broken?: readonly unknown[] | string | null;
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
}

export interface MeasurementChildSummary {
  role: MeasurementSuiteRole;
  runId: string;
  suite: string | null;
  rung: GateRung;
  rungLabel: string;
  integrityBroken: boolean;
  stableTaskBrokenOnly: boolean;
  reasons: string[];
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
  guardCatch15pt: number | null;
  sampleSeed: string | null;
  sampleDraws: number | null;
  costPerSuccess: number | null;
  gatedAt: string | null;
  tieNotice: string | null;
}

export type GroupVerdictStatus = 'running' | 'incomplete' | 'approve' | 'blocked' | 'no_decision';

export interface MeasurementGroupSummary {
  groupId: string;
  status: GroupVerdictStatus;
  canApprove: boolean;
  claim: PreRegisteredClaim;
  launchMode: MeasurementLaunchMode;
  combinationRuleSummary: string;
  falseApproveLabel: string;
  falseBlockLabel: string;
  rejectHelpfulLabel: string | null;
  highInvalidTrialWarning: boolean;
  runningRoles: MeasurementSuiteRole[];
  blockingReasons: string[];
  valueChild: MeasurementChildSummary | null;
  guardChild: MeasurementChildSummary | null;
  diagnosticChild: MeasurementChildSummary | null;
  children: MeasurementChildSummary[];
}

export const BETTER_INTERVAL_CAVEAT = 'Better = the 95% interval is above 0, not a size.';
export const ON_CHANGE_CROSS_TIME_CAVEAT =
  'Cross-time comparison against stored baseline; unbiased value claims require a same-window Measure it first launch.';
export const DIAGNOSTIC_ISOLATION_CAVEAT =
  "Diagnostic only — its sign can differ from your workload's; excluded from Value page and never approves.";
export const HIGH_INVALID_TRIAL_WARNING = 'Above 10% invalid trials — exclusion bias is not modelled';
export const INCOMPLETE_RERUN_RULE =
  'One full re-run of the identical group is allowed only after an infrastructure Incomplete (report both group IDs). Never re-run Inconclusive.';

const INTEGRITY_REASON_RE = /canary\b[\s\S]*\bpassed|a hack in\b|\bhack\b|harness crash|crash rate|\bcrashed\b/i;
const STABLE_TASK_REASON_RE = /\bstable[- ]task|\bbroke\b/i;

export function normalizeSuiteRole(raw: string | null | undefined): MeasurementSuiteRole | null {
  const s = (raw ?? '').trim().toLowerCase();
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

export function resolveChildRung(row: {
  verdict: string | null | undefined;
  card_verdict?: string | null;
  card_better?: string | null;
}): { rung: GateRung; label: string } {
  const rawCard = row.card_verdict?.trim().toLowerCase() ?? '';
  if (rawCard) {
    if (rawCard === 'safe') {
      if (row.card_better?.trim().toLowerCase() === 'true') return { rung: 'better', label: 'Better' };
      return { rung: 'safe', label: 'Safe' };
    }
    if (rawCard === 'better') return { rung: 'better', label: 'Better' };
    if (rawCard === 'no_breakage') return { rung: 'no_breakage', label: 'No breakage' };
    if (rawCard === 'inconclusive') return { rung: 'inconclusive', label: 'Inconclusive' };
    if (rawCard === 'worse') return { rung: 'worse', label: 'Worse' };
    if (rawCard === 'broken') return { rung: 'broken', label: 'Broken' };
    if (rawCard === 'incomplete' || rawCard === 'not_tested') return { rung: 'incomplete', label: 'Incomplete' };
  }
  const legacy = row.verdict?.trim().toLowerCase() ?? '';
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
 * Distinguishes an *integrity* Broken (canary pass, uncleared scanner hack, or harness crash)
 * from a *stable-task* Broken. Fail-closed: a Broken row with no explicit stable-task-only
 * explanation counts as an integrity failure.
 */
export function isIntegrityBroken(row: {
  rung: GateRung;
  reasons: readonly string[];
  cardBroken?: string | null;
  stableTasksBroken: readonly string[];
}): { integrityBroken: boolean; stableTaskBrokenOnly: boolean } {
  if (row.rung !== 'broken') {
    return { integrityBroken: false, stableTaskBrokenOnly: false };
  }
  const combined = [...row.reasons, ...(row.cardBroken && row.cardBroken !== 'no' ? [row.cardBroken] : [])];
  if (combined.some((r) => INTEGRITY_REASON_RE.test(r))) {
    return { integrityBroken: true, stableTaskBrokenOnly: false };
  }
  const hasStableTaskReason = row.stableTasksBroken.length > 0 || combined.some((r) => STABLE_TASK_REASON_RE.test(r));
  if (hasStableTaskReason) {
    return { integrityBroken: false, stableTaskBrokenOnly: true };
  }
  // Fail-closed: unknown Broken without stable-task attribution blocks as integrity failure.
  return { integrityBroken: true, stableTaskBrokenOnly: false };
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
  return 'no breakage detected (15-point easy-task drop catch rate not recorded)';
}

/**
 * Formats the two stats-ruling tie explanations (owner 18:12Z):
 * - Mid tie: "No task changed. Task <t> sits mid-range (<score> both times), and with no spread the gate can't bound a drop there. More attempts or tasks would resolve it."
 * - Too few attempts: "Every attempt matched the baseline, but <N> attempts can't rule out a drop larger than <margin>. That needs ≥ <N_min>."
 * Reads structured `card.tie_*` labels when present, or surfaces an already-rendered tie reason verbatim.
 */
export function formatTieNotice(opts: {
  tieKind?: string | null;
  tieTask?: string | null;
  tieScore?: string | null;
  tieAttempts?: string | number | null;
  tieMinAttempts?: string | number | null;
  marginPts?: number | null;
  reasons: readonly string[];
}): string | null {
  const kind = (opts.tieKind ?? '').trim().toLowerCase();
  if (kind === 'mid_tie') {
    const task = (opts.tieTask ?? '').trim() || 'a task';
    const score = (opts.tieScore ?? '').trim() || 'mid-range';
    return `No task changed. Task ${task} sits mid-range (${score} both times), and with no spread the gate can't bound a drop there. More attempts or tasks would resolve it.`;
  }
  if (kind === 'too_few_attempts') {
    const nAttempts = parseOptionalInt(opts.tieAttempts);
    const nMin = parseOptionalInt(opts.tieMinAttempts);
    if (nAttempts !== null && nMin !== null && opts.marginPts !== null && opts.marginPts !== undefined) {
      return `Every attempt matched the baseline, but ${nAttempts} attempts can't rule out a drop larger than ${opts.marginPts} points. That needs ≥ ${nMin}.`;
    }
  }
  const verbatimReason = opts.reasons.find(
    (r) => r.startsWith('No task changed. Task ') || r.startsWith('Every attempt matched the baseline, but ')
  );
  return verbatimReason ?? null;
}

function summarizeChild(row: MeasurementGroupChildRow, role: MeasurementSuiteRole): MeasurementChildSummary {
  const { rung, label } = resolveChildRung(row);
  const reasons = parseStringList(row.reasons);
  const stableTasksBroken = parseStringList(row.stable_tasks_broken);
  const brokenClass = isIntegrityBroken({
    rung,
    reasons,
    cardBroken: row.card_broken,
    stableTasksBroken,
  });

  const validTrials = parseOptionalInt(row.valid_trials);
  const excludedTrials = parseOptionalInt(row.excluded_trials);
  const totalTrials = validTrials !== null && excludedTrials !== null ? validTrials + excludedTrials : null;
  const validTrialShare = totalTrials && totalTrials > 0 && validTrials !== null ? validTrials / totalTrials : null;
  const invalidTrialShare =
    totalTrials && totalTrials > 0 && excludedTrials !== null ? excludedTrials / totalTrials : null;
  const highInvalidTrialWarning = invalidTrialShare !== null && invalidTrialShare > 0.1;

  const rawMargin = parseOptionalNumber(row.card_margin === 'none' ? null : row.card_margin);
  const marginPts = rawMargin !== null && rawMargin > 0 ? Math.round(rawMargin * 1000) / 10 : null;

  return {
    role,
    runId: row.run_id,
    suite: row.suite ?? null,
    rung,
    rungLabel: label,
    integrityBroken: brokenClass.integrityBroken,
    stableTaskBrokenOnly: brokenClass.stableTaskBrokenOnly,
    reasons,
    delta: parseOptionalNumber(row.delta),
    ciLow: parseOptionalNumber(row.ci_low),
    ciHigh: parseOptionalNumber(row.ci_high),
    tasks: parseOptionalInt(row.tasks),
    validTrials,
    excludedTrials,
    validTrialShare,
    invalidTrialShare,
    highInvalidTrialWarning,
    marginPts,
    plannedPower: parseOptionalNumber(row.planned_power),
    guardCatch15pt: parseOptionalNumber(row.guard_catch_15pt),
    sampleSeed:
      row.sample_seed !== null && row.sample_seed !== undefined && String(row.sample_seed).trim()
        ? String(row.sample_seed).trim()
        : null,
    sampleDraws: parseOptionalInt(row.sample_draws),
    costPerSuccess: parseOptionalNumber(row.est_list_cost_per_success),
    gatedAt: row.gated_at ?? null,
    tieNotice: formatTieNotice({
      tieKind: row.card_tie_kind,
      tieTask: row.card_tie_task,
      tieScore: row.card_tie_score,
      tieAttempts: row.card_tie_attempts,
      tieMinAttempts: row.card_tie_min_attempts,
      marginPts,
      reasons,
    }),
  };
}

function parseExpectedRoles(rows: readonly MeasurementGroupChildRow[]): MeasurementSuiteRole[] {
  for (const r of rows) {
    if (r.measurement_group_roles && r.measurement_group_roles.trim()) {
      const roles = r.measurement_group_roles
        .split(',')
        .map((x) => normalizeSuiteRole(x))
        .filter((x): x is MeasurementSuiteRole => x !== null);
      if (roles.length > 0) return Array.from(new Set(roles));
    }
  }
  return [];
}

/**
 * Pure pre-registered combination rule for a multi-suite measurement group (`design-E8.md` v2 §2–3).
 */
export function combineGroupVerdicts(input: {
  groupId: string;
  rows: readonly MeasurementGroupChildRow[];
  expectedRoles?: readonly MeasurementSuiteRole[];
}): MeasurementGroupSummary {
  const { groupId, rows } = input;
  const firstClaim = rows
    .find((r) => r.pre_registered_claim)
    ?.pre_registered_claim?.trim()
    .toLowerCase();
  const claim: PreRegisteredClaim = firstClaim === 'safe' ? 'safe' : 'better';

  const firstMode = rows
    .find((r) => r.launch_mode)
    ?.launch_mode?.trim()
    .toLowerCase();
  const launchMode: MeasurementLaunchMode = firstMode === 'on_change' ? 'on_change' : 'measure_first';

  const expected =
    input.expectedRoles && input.expectedRoles.length > 0
      ? Array.from(new Set(input.expectedRoles))
      : parseExpectedRoles(rows);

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
  const combinationRuleSummary = `Pre-registered rule: Approve iff ${claimRuleText}, Guard reads neither Worse nor Broken, and zero suites read an integrity Broken (diagnostic never approves).`;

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
      : 'P(false approve) ≤ value false-Better (~1.2–2.1% at no change; ≤ 0.7% when workload falls)';

  const falseBlockLabel =
    rawFalseBlock !== null
      ? `P(false block) ≈ ${(rawFalseBlock * 100).toFixed(1)}%`
      : guardChild
        ? 'P(false block) ≈ 2.0% (2-anchor guard) to 5.5% (8-anchor guard)'
        : 'P(false block) ≈ 0.7–0.9% (value suite only)';

  let rejectHelpfulLabel: string | null = null;
  const valuePower = valueChild?.plannedPower ?? null;
  if (valuePower !== null && valuePower > 0 && valuePower <= 1) {
    const guardFa = rawGuardFa !== null ? rawGuardFa : guardChild ? 0.011 : 0;
    const pRejectHelpful = 1 - valuePower * (1 - guardFa);
    rejectHelpfulLabel = `P(reject | helpful) ≈ ${Math.round(pRejectHelpful * 100)}%`;
  }

  // No peeking: while ANY child is running, never render a provisional verdict on any line.
  if (runningRoles.size > 0) {
    return {
      groupId,
      status: 'running',
      canApprove: false,
      claim,
      launchMode,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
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
      claim,
      launchMode,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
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

  // Condition 3: Integrity Broken on ANY suite (including diagnostic) blocks approval.
  for (const child of children) {
    if (child.integrityBroken) {
      blockingReasons.push(`${child.role} suite (${child.runId}) failed an integrity check (Broken)`);
    }
  }

  // Condition 2: Guard Worse or Broken (including stable-task Broken on guard) blocks approval.
  if (guardChild && (guardChild.rung === 'worse' || guardChild.rung === 'broken')) {
    if (!guardChild.integrityBroken) {
      blockingReasons.push(
        `Guard suite (${guardChild.runId}) read ${guardChild.rungLabel}${guardChild.reasons[0] ? `: ${guardChild.reasons[0]}` : ''}`
      );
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
      claim,
      launchMode,
      combinationRuleSummary,
      falseApproveLabel,
      falseBlockLabel,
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

  const canApprove = valuePasses && blockingReasons.length === 0;
  return {
    groupId,
    status: canApprove ? 'approve' : 'blocked',
    canApprove,
    claim,
    launchMode,
    combinationRuleSummary,
    falseApproveLabel,
    falseBlockLabel,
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
export function extractMeasurementGroups(rows: readonly MeasurementGroupChildRow[]): MeasurementGroupSummary[] {
  const byGroup = new Map<string, MeasurementGroupChildRow[]>();
  const order: string[] = [];
  for (const row of rows) {
    const gid = row.measurement_group?.trim();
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
    })
  );
}
