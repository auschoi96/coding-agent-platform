// WP5.2: One-page Value Statement export model and D6 gating (`value-proof-plan.md` §1, D6, §6 WP5.2).
//
// Rules:
// - Offered ONLY when D6 holds: rows 1-3 of the plan's §1 table have evidence, and row 4 shows "pending" or "confirmed".
// - Source every field from existing gate rows and labels. No invented claim wording.
// - Unknown fields explicitly say "not measured yet" or "not recorded", never blank or 0.

import { costPerPass, count, escapeInvisibleChars, gateVerdict, n, pct, shortModel, utc } from '@/lib/format';
import { hasRecordedSampleSeed, isLegacyWeightedBasis, LEGACY_WEIGHTED_BASIS_LABEL } from '@/lib/value-headline';
import {
  formatDeltaInPoints,
  ON_CHANGE_CROSS_TIME_CAVEAT,
  rowHasCrossTimeCaveat,
} from '../../../shared/measurement-group';
import { shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';
import {
  evaluateSafeValueClaimEligibility,
  parseInformativeTasksLabel,
  SAMPLED_TASKS_INTERVAL_SCOPE_NOTE,
} from '../../../shared/claim-eligibility';

export const NOT_MEASURED_YET = 'not measured yet';
export const NOT_RECORDED = 'not recorded';
export const NO_AGREEMENT_THRESHOLD_EXCLUSION = 'No agreement threshold was pre-registered.';
export const PASS_RATE_ONLY_EXCLUSION =
  'A measure your business defined itself: this uses pass rate on tests generated from your sessions; no measure owner or definition is recorded.';
export const SAMPLED_TASKS_INTERVAL_EXCLUSION =
  'All work across the organization beyond the sampled tasks: the printed 95% interval estimates the pass-rate difference on the sampled tasks in this suite (task-clustered across those tasks), not all unsampled work — on mostly-easy workloads, coverage for all work can fall below 95% at small suite sizes.';

const STARTER_SUITE_RE = /^(?:smoke|starter|canary|calibrated|core|default)(?:[-_].*)?$/i;

export interface ValueStatementGateRow {
  suite: string | null;
  suite_slug: string;
  suite_digest?: string | null;
  run_id: string;
  harness?: string | null;
  model?: string | null;
  variant?: string | null;
  verdict: string;
  pass_at_1: number;
  baseline_pass_at_1: number | null;
  delta: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  mde?: number | null;
  est_list_cost_per_success?: number | null;
  gated_at: string;
  valid_trials?: number | null;
  tasks?: number | null;
  suite_role?: string | null;
  launch_mode?: string | null;
  card_cross_time_caveat?: string | null;
  sample_seed?: string | null;
  sample_draws?: string | number | null;
  planned_power?: string | number | null;
  pre_registered_claim?: string | null;
  card_margin?: string | null;
  card_verdict: string | null;
  card_better?: string | null;
  card_costs_more?: string | null;
  /** WP2.1 `card.faithfulness` label (absent until WP2.1 writes it). */
  card_faithfulness?: string | null;
  /** `card.informative_tasks` label from `gate.py` (`"<m> of <n>"`). */
  card_informative_tasks?: string | null;
  /** Row pass_at_1 provenance (`unweighted` vs `weighted_legacy` for pre-switch append-only rows). */
  pass_at_1_basis?: string | null;
  /** Optional metadata supplied by future labels or test fixtures. */
  measure_name?: string | null;
  measure_owner?: string | null;
  measure_definition_source?: string | null;
  sample_frame?: string | null;
  sampled_sessions?: number | null;
  eligible_sessions?: number | null;
  judge_used?: boolean | null;
  judge_version?: string | null;
  judge_error?: string | null;
  rollout_status?: 'pending' | 'confirmed' | null;
  rollout_summary?: string | null;
  extra_exclusions?: readonly string[] | null;
}

export interface ValueStatementD6Check {
  eligible: boolean;
  disabledReason: string | null;
  rows: {
    row1Defined: { ok: boolean; label: string; detail: string };
    row2Faithful: { ok: boolean; label: string; detail: string };
    row3MeasuredMove: { ok: boolean; label: string; detail: string };
    row4Rollout: { status: 'pending' | 'confirmed'; label: string; detail: string };
  };
}

export interface ParsedFaithfulnessRatio {
  num: number;
  denom: number;
}

export interface ParsedFaithfulnessCi {
  low: string;
  high: string;
}

export type ParsedFaithfulnessCutoff = 'accept' | 'strict' | 'mismatch';

export interface ParsedFaithfulnessLevels {
  asIs: number;
  smallFixes: number;
  rework: number;
  wrong: number;
}

export interface ParsedFaithfulnessSetup {
  setup: string;
  sampled: number;
  human: number;
  unsure: number;
  unanswered: number;
  automated: number;
  fp: ParsedFaithfulnessRatio;
  fpCi: ParsedFaithfulnessCi | null;
  fn: ParsedFaithfulnessRatio;
  fnCi: ParsedFaithfulnessCi | null;
  /** True when fn is 0/0 specifically because the setup had no failing attempts to check. */
  fnNoFailingAttempts: boolean;
  /** True iff human > 0, fp has n > 0 with CI, and either fn has m > 0 with CI or fnNoFailingAttempts holds. */
  measured: boolean;
  /** Optional Design-E8 v3.8 pre-registered cutoff (`accept`, `strict`, or `mismatch`). */
  cutoff?: ParsedFaithfulnessCutoff | null;
  /** Optional Design-E8 v3.8 4-level distribution (`as_is / small_fixes / rework / wrong`). */
  levels?: ParsedFaithfulnessLevels | null;
  /** Optional Design-E8 v3.8 count of legacy binary `yes` answers excluded under `strict`. */
  unmapped?: number;
}

export interface ParsedFaithfulnessLabel {
  valid: boolean;
  /** D6 row 2: true iff at least one setup parsed and EVERY setup is measured. */
  met: boolean;
  setups: ParsedFaithfulnessSetup[];
  /** Design-E8 v3.8 whole-label unavailable reason (`faithfulness=unavailable:<reason>`). */
  unavailableReason?: string;
}

const UNAVAILABLE_FAITHFULNESS_RE = /^faithfulness=unavailable:([A-Za-z0-9_.-]+)$/;

const UNAVAILABLE_REASON_COPY: Readonly<Record<string, string>> = {
  hmac_secret_missing: "the review key isn't set up",
};

export function formatFaithfulnessUnavailableReason(reason: string): string {
  const key = reason.trim().toLowerCase();
  return UNAVAILABLE_REASON_COPY[key] ?? reason.trim().replace(/_/g, ' ');
}

export function formatFaithfulnessUnavailableLine(reason: string): string {
  return `Grader agreement unavailable (${formatFaithfulnessUnavailableReason(reason)}).`;
}

export interface ValueStatementFaithfulnessLine {
  setup: string;
  measured: boolean;
  line: string;
}

export interface ValueStatementDocument {
  title: string;
  generatedForRunId: string;
  gatedAtUtc: string;
  targetSummary: string;
  suiteLabel: string;
  otherSuitesNote: string | null;
  d6: ValueStatementD6Check;
  measure: {
    name: string;
    owner: string;
    definitionSource: string;
    /** True when no separate business measure definition is recorded and we fell back to the generated suite path. */
    definitionFromSuiteFallback: boolean;
  };
  sample: {
    frame: string;
    seed: string;
    shareCovered: string;
    sizeSummary: string;
    informativeTasks: string;
  };
  verdict: {
    label: string;
    rung: string;
    preRegisteredClaim: string;
    deltaAndInterval: string;
    intervalScope: string;
    passRateComparison: string;
    plannedDetectionChance: string;
    costPerSolvedTask: string;
  };
  graderReviewerAgreement: string;
  graderReviewerAgreementSetups: ValueStatementFaithfulnessLine[];
  judge: {
    used: boolean | null;
    version: string;
    error: string;
    summary: string;
  };
  rollout: {
    status: 'pending' | 'confirmed';
    statusLabel: 'Pending' | 'Confirmed';
    detail: string;
  };
  notCovered: string[];
  signOff: {
    ownerLine: string;
    reviewerLine: string;
    signatureLine: string;
  };
}

function cleanText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'null' || lower === NOT_MEASURED_YET || lower === NOT_RECORDED) return null;
  return trimmed;
}

function parsePositiveInt(raw: string | number | null | undefined): number | null {
  const num = n(raw);
  return num !== null && Number.isInteger(num) && num > 0 ? num : null;
}

function parseNonNegativeIntToken(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const val = Number(raw);
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function parseRatioToken(raw: string | undefined): { valid: boolean; value: ParsedFaithfulnessRatio | null } {
  if (raw === undefined) return { valid: false, value: null };
  const m = /^(\d+)\/(\d+)$/.exec(raw);
  if (!m) return { valid: false, value: null };
  const num = Number(m[1]);
  const denom = Number(m[2]);
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(denom) || denom < 0 || num > denom) {
    return { valid: false, value: null };
  }
  return { valid: true, value: { num, denom } };
}

function parseCiToken(raw: string | undefined): { valid: boolean; value: ParsedFaithfulnessCi | null } {
  if (raw === undefined) return { valid: false, value: null };
  if (raw.toLowerCase() === 'na') return { valid: true, value: null };
  const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(raw);
  if (!m) return { valid: false, value: null };
  const lowNum = Number(m[1]);
  const highNum = Number(m[2]);
  if (!Number.isFinite(lowNum) || !Number.isFinite(highNum) || lowNum < 0 || highNum < lowNum) {
    return { valid: false, value: null };
  }
  return { valid: true, value: { low: m[1], high: m[2] } };
}

/**
 * Parses WP2.1 `card.faithfulness` (`faithfulness.label_of`, design-E8 v3.5 §1b):
 * per-setup groups joined by " | ", each with `;`-separated keys:
 * `setup;sampled;human;unsure;unanswered;automated;fp=x/n;fp_ci=lo-hi|na;fn=y/m;fn_ci=lo-hi|na`.
 *
 * Producer emits `0/0` with `na` CI for cells with no answers (never `fp=na` or `fn=na`).
 * Fails closed on malformed tokens.
 * D6 row 2 ("Grader agreement measured") is met when EVERY setup has `human > 0`, a measured
 * `fp` (`n > 0` with CI), and either a measured `fn` (`m > 0` with CI) or `fn=0/0` when the
 * setup had no failing attempts to check (`unanswered === 0 && unsure === 0 && sampled === fp.denom`).
 */
export function parseFaithfulnessLabel(raw: string | null | undefined): ParsedFaithfulnessLabel {
  const cleaned = cleanText(raw);
  if (!cleaned) return { valid: false, met: false, setups: [] };

  // Design-E8 v3.8 whole-label unavailable form (`faithfulness=unavailable:<reason>`, e.g. `hmac_secret_missing`).
  const unavailableMatch = UNAVAILABLE_FAITHFULNESS_RE.exec(cleaned);
  if (unavailableMatch) {
    return { valid: true, met: false, setups: [], unavailableReason: unavailableMatch[1] };
  }

  const groups = cleaned.split('|').map((g) => g.trim());
  if (groups.length === 0 || groups.some((g) => g === '')) {
    return { valid: false, met: false, setups: [] };
  }

  const setups: ParsedFaithfulnessSetup[] = [];
  for (const group of groups) {
    const kv = new Map<string, string>();
    for (const part of group.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) return { valid: false, met: false, setups: [] };
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) return { valid: false, met: false, setups: [] };
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (!key || !val) return { valid: false, met: false, setups: [] };
      kv.set(key, val);
    }

    const setup = kv.get('setup');
    const sampled = parseNonNegativeIntToken(kv.get('sampled'));
    const human = parseNonNegativeIntToken(kv.get('human'));
    const unsure = parseNonNegativeIntToken(kv.get('unsure'));
    const unanswered = parseNonNegativeIntToken(kv.get('unanswered'));
    const automated = parseNonNegativeIntToken(kv.get('automated'));
    const fpRes = parseRatioToken(kv.get('fp'));
    const fpCiRes = parseCiToken(kv.get('fp_ci'));
    const fnRes = parseRatioToken(kv.get('fn'));
    const fnCiRes = parseCiToken(kv.get('fn_ci'));

    if (
      !setup ||
      sampled === null ||
      human === null ||
      unsure === null ||
      unanswered === null ||
      automated === null ||
      !fpRes.valid ||
      !fpRes.value ||
      !fpCiRes.valid ||
      !fnRes.valid ||
      !fnRes.value ||
      !fnCiRes.valid
    ) {
      return { valid: false, met: false, setups: [] };
    }

    const fp = fpRes.value;
    const fn = fnRes.value;
    const fpMeasured = fp.denom > 0 && fpCiRes.value !== null;
    const fnMeasured = fn.denom > 0 && fnCiRes.value !== null;
    const fnNoFailingAttempts =
      fn.denom === 0 && fp.denom > 0 && unanswered === 0 && unsure === 0 && automated === 0 && sampled === fp.denom;

    // Optional Design-E8 v3.8 4-level & cutoff extension (`;cutoff=...;levels=a/b/c/d[;unmapped=M]`).
    let cutoff: ParsedFaithfulnessCutoff | null = null;
    const rawCutoff = kv.get('cutoff');
    if (rawCutoff !== undefined) {
      if (rawCutoff === 'accept' || rawCutoff === 'strict' || rawCutoff === 'mismatch') {
        cutoff = rawCutoff;
      } else {
        return { valid: false, met: false, setups: [] };
      }
    }

    let levels: ParsedFaithfulnessLevels | null = null;
    const rawLevels = kv.get('levels');
    if (rawLevels !== undefined) {
      const m = /^(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(rawLevels);
      if (!m) return { valid: false, met: false, setups: [] };
      levels = {
        asIs: Number(m[1]),
        smallFixes: Number(m[2]),
        rework: Number(m[3]),
        wrong: Number(m[4]),
      };
    }

    let unmapped = 0;
    const rawUnmapped = kv.get('unmapped');
    if (rawUnmapped !== undefined) {
      const parsedUnmapped = parseNonNegativeIntToken(rawUnmapped);
      if (parsedUnmapped === null) return { valid: false, met: false, setups: [] };
      unmapped = parsedUnmapped;
    }

    const measured = human > 0 && fpMeasured && (fnMeasured || fnNoFailingAttempts) && cutoff !== 'mismatch';

    setups.push({
      setup,
      sampled,
      human,
      unsure,
      unanswered,
      automated,
      fp,
      fpCi: fpCiRes.value,
      fn,
      fnCi: fnCiRes.value,
      fnNoFailingAttempts,
      measured,
      ...(cutoff !== null ? { cutoff } : {}),
      ...(levels !== null ? { levels } : {}),
      ...(unmapped > 0 ? { unmapped } : {}),
    });
  }

  return {
    valid: true,
    met: setups.length > 0 && setups.every((s) => s.measured),
    setups,
  };
}

export function formatFaithfulnessLevelsSuffix(s: ParsedFaithfulnessSetup): string {
  const parts: string[] = [];
  if (s.cutoff === 'accept') parts.push('accept cutoff');
  else if (s.cutoff === 'strict') parts.push('strict cutoff');
  else if (s.cutoff === 'mismatch') parts.push('cutoff mismatch');
  if (s.levels) {
    parts.push(
      `levels: Yes as is ${count(s.levels.asIs)}, small fixes ${count(s.levels.smallFixes)}, rework ${count(s.levels.rework)}, wrong ${count(s.levels.wrong)}`
    );
  }
  if (s.unmapped && s.unmapped > 0) {
    parts.push(`${count(s.unmapped)} unmapped legacy yes`);
  }
  return parts.length > 0 ? ` (${parts.join('; ')})` : '';
}

export function formatFaithfulnessSetupLine(s: ParsedFaithfulnessSetup): string {
  const answerWord = s.human === 1 ? 'answer' : 'answers';
  const suffix = formatFaithfulnessLevelsSuffix(s);
  if (s.cutoff === 'mismatch') {
    return `Grader vs reviewer: hidden because the measurement cutoff does not match the pre-registered plan (${count(s.human)} human ${answerWord})${suffix}`;
  }
  if (s.measured && s.fpCi) {
    const fnPart =
      s.fn.denom > 0 && s.fnCi
        ? `false fails ${s.fn.num}/${s.fn.denom} (95% CI ${s.fnCi.low}–${s.fnCi.high})`
        : 'false fails: no failing attempts to check';
    return `Grader vs reviewer: false passes ${s.fp.num}/${s.fp.denom} (95% CI ${s.fpCi.low}–${s.fpCi.high}), ${fnPart}, from ${count(s.human)} human ${answerWord}${suffix}`;
  }
  if (s.fp.denom > 0 && s.fpCi) {
    return `Grader vs reviewer: false passes ${s.fp.num}/${s.fp.denom} (95% CI ${s.fpCi.low}–${s.fpCi.high}), false fails ${NOT_MEASURED_YET} (${s.fn.num}/${s.fn.denom}), from ${count(s.human)} human ${answerWord}${suffix}`;
  }
  return `Grader vs reviewer: ${NOT_MEASURED_YET} (from ${count(s.human)} human ${answerWord})${suffix}`;
}

function isStarterSuiteRow(row: Pick<ValueStatementGateRow, 'suite' | 'suite_slug'>): boolean {
  const slug = (row.suite_slug || (row.suite ?? '').replace(/^suites\//, '').replace(/\.ya?ml$/i, '')).trim();
  return slug !== '' && STARTER_SUITE_RE.test(slug);
}

/**
 * Picks the latest gated value-suite row per suite (anti-cherry-picking), preferring seeded non-starter suites,
 * and counts how many other seeded non-starter value suites exist besides the chosen one.
 */
export function selectValueStatementSelection(rows: readonly ValueStatementGateRow[]): {
  primaryRow: ValueStatementGateRow | null;
  otherSeededSuitesCount: number;
} {
  const valueRows = rows.filter((r) => (r.suite_role ?? '').trim().toLowerCase() === 'value');
  if (valueRows.length === 0) return { primaryRow: null, otherSeededSuitesCount: 0 };

  // Keep strictly the latest gated row per suite (never cherry-pick an older run).
  const latestBySuite = new Map<string, ValueStatementGateRow>();
  for (const r of valueRows) {
    const key = (r.suite ?? r.suite_slug).trim();
    const prev = latestBySuite.get(key);
    if (!prev || r.gated_at.localeCompare(prev.gated_at) > 0) {
      latestBySuite.set(key, r);
    }
  }

  const latestList = Array.from(latestBySuite.values()).sort((a, b) => b.gated_at.localeCompare(a.gated_at));
  const seededNonStarters = latestList.filter((r) => !isStarterSuiteRow(r) && hasRecordedSampleSeed(r.sample_seed));
  if (seededNonStarters.length > 0) {
    return {
      primaryRow: seededNonStarters[0],
      otherSeededSuitesCount: seededNonStarters.length - 1,
    };
  }
  const nonStarter = latestList.find((r) => !isStarterSuiteRow(r));
  return {
    primaryRow: nonStarter ?? latestList[0] ?? null,
    otherSeededSuitesCount: 0,
  };
}

export function selectPrimaryValueStatementRow(rows: readonly ValueStatementGateRow[]): ValueStatementGateRow | null {
  return selectValueStatementSelection(rows).primaryRow;
}

const ROW1_LABEL = '1. Tasks drawn from your own sessions (recorded sample)';

/**
 * Evaluates plan Decision D6 (Milestone A, option a):
 * - Row 1: tasks drawn from your own sessions (recorded sample) -> non-starter `suite_role: value` suite with `hasRecordedSampleSeed`.
 * - Row 2: graders measure that definition faithfully -> WP2.1 `card.faithfulness` recorded.
 * - Row 3: change moved the measure beyond chance -> gated verdict satisfies the pre-registered claim
 *   (`Better`, or `Safe`/`Better` when `pre_registered_claim === 'safe'`) with finite `delta`, `ci_low`, `ci_high`.
 * - Row 4: real-work rollout -> shown as `pending` or `confirmed` (never blocks D6).
 */
export function evaluateValueStatementD6(
  row: ValueStatementGateRow | null,
  options?: { loading?: boolean; failed?: boolean }
): ValueStatementD6Check {
  if (options?.failed) {
    return {
      eligible: false,
      disabledReason: 'Value evaluation status is unavailable right now.',
      rows: {
        row1Defined: { ok: false, label: ROW1_LABEL, detail: NOT_MEASURED_YET },
        row2Faithful: { ok: false, label: '2. Grader agreement measured', detail: NOT_MEASURED_YET },
        row3MeasuredMove: { ok: false, label: '3. Change moved the measure beyond chance', detail: NOT_MEASURED_YET },
        row4Rollout: { status: 'pending', label: '4. Move shows up in real work', detail: 'Not run yet' },
      },
    };
  }

  if (options?.loading && !row) {
    return {
      eligible: false,
      disabledReason: 'Checking for measured value suites…',
      rows: {
        row1Defined: { ok: false, label: ROW1_LABEL, detail: NOT_MEASURED_YET },
        row2Faithful: { ok: false, label: '2. Grader agreement measured', detail: NOT_MEASURED_YET },
        row3MeasuredMove: { ok: false, label: '3. Change moved the measure beyond chance', detail: NOT_MEASURED_YET },
        row4Rollout: { status: 'pending', label: '4. Move shows up in real work', detail: 'Not run yet' },
      },
    };
  }

  if (!row || (row.suite_role ?? '').trim().toLowerCase() !== 'value' || isStarterSuiteRow(row)) {
    return {
      eligible: false,
      disabledReason: 'No measured value suite with a recorded sample yet.',
      rows: {
        row1Defined: {
          ok: false,
          label: ROW1_LABEL,
          detail: 'No measured value suite with a recorded sample yet.',
        },
        row2Faithful: { ok: false, label: '2. Grader agreement measured', detail: NOT_MEASURED_YET },
        row3MeasuredMove: { ok: false, label: '3. Change moved the measure beyond chance', detail: NOT_MEASURED_YET },
        row4Rollout: { status: 'pending', label: '4. Move shows up in real work', detail: 'Not run yet' },
      },
    };
  }

  const row1Ok = hasRecordedSampleSeed(row.sample_seed);
  const seed = row1Ok ? row.sample_seed!.trim() : null;
  const suiteDisplay = (row.suite ?? row.suite_slug).replace(/^suites\//, '') || row.suite_slug;
  const row1Detail = row1Ok ? `${suiteDisplay} (seed ${seed})` : 'Value suite has no recorded sample seed yet.';

  const parsedFaithfulness = parseFaithfulnessLabel(row.card_faithfulness);
  const row2Ok = parsedFaithfulness.met;
  const row2Detail = parsedFaithfulness.unavailableReason
    ? formatFaithfulnessUnavailableLine(parsedFaithfulness.unavailableReason)
    : parsedFaithfulness.valid
      ? parsedFaithfulness.setups.length === 1
        ? formatFaithfulnessSetupLine(parsedFaithfulness.setups[0])
        : parsedFaithfulness.setups.map((s) => `${s.setup}: ${formatFaithfulnessSetupLine(s)}`).join('; ')
      : NOT_MEASURED_YET;

  const v = gateVerdict(row);
  const claim = (row.pre_registered_claim ?? '').trim().toLowerCase() === 'safe' ? 'safe' : 'better';
  const hasInterval =
    row.delta !== null &&
    row.delta !== undefined &&
    Number.isFinite(row.delta) &&
    row.ci_low !== null &&
    row.ci_low !== undefined &&
    Number.isFinite(row.ci_low) &&
    row.ci_high !== null &&
    row.ci_high !== undefined &&
    Number.isFinite(row.ci_high);
  const rungMeetsClaim = claim === 'safe' ? v.rung === 'safe' || v.rung === 'better' : v.rung === 'better';
  const safeGate = evaluateSafeValueClaimEligibility({
    rung: v.rung,
    claim,
    cardInformativeTasks: row.card_informative_tasks,
  });
  const safeBlockedByInformativeCount = rungMeetsClaim && hasInterval && v.rung === 'safe' && !safeGate.allowed;
  const row3Ok = rungMeetsClaim && hasInterval && !safeBlockedByInformativeCount;
  const deltaText = formatDeltaInPoints(row.delta ?? null, row.ci_low ?? null, row.ci_high ?? null);
  const informativeSuffix =
    v.rung === 'safe' && safeGate.informativeTasks !== null && safeGate.totalTasks !== null
      ? `; ${count(safeGate.informativeTasks)} of ${count(safeGate.totalTasks)} informative tasks`
      : '';
  const row3Detail = row3Ok
    ? `${v.label} (${deltaText}${informativeSuffix})`
    : !hasInterval
      ? `Latest verdict (${v.label}) has no 95% interval recorded.`
      : safeBlockedByInformativeCount && safeGate.reason
        ? safeGate.reason
        : `Latest value suite verdict is ${v.label} (does not meet the pre-registered ${claim === 'safe' ? 'Safe or Better' : 'Better'} claim).`;

  const rolloutStatus: 'pending' | 'confirmed' = row.rollout_status === 'confirmed' ? 'confirmed' : 'pending';
  const rawRolloutSummary = cleanText(row.rollout_summary);
  const rolloutDetail =
    rolloutStatus === 'confirmed' ? (rawRolloutSummary ?? 'Confirmed') : (rawRolloutSummary ?? 'Not run yet');

  const eligible = row1Ok && row2Ok && row3Ok;
  let disabledReason: string | null = null;
  if (!row1Ok) {
    disabledReason = 'No recorded sample seed yet.';
  } else if (!row2Ok) {
    disabledReason = parsedFaithfulness.unavailableReason
      ? formatFaithfulnessUnavailableLine(parsedFaithfulness.unavailableReason)
      : 'Needs grader agreement.';
  } else if (!row3Ok) {
    disabledReason = row3Detail;
  }

  return {
    eligible,
    disabledReason,
    rows: {
      row1Defined: { ok: row1Ok, label: ROW1_LABEL, detail: row1Detail },
      row2Faithful: { ok: row2Ok, label: '2. Grader agreement measured', detail: row2Detail },
      row3MeasuredMove: { ok: row3Ok, label: '3. Change moved the measure beyond chance', detail: row3Detail },
      row4Rollout: { status: rolloutStatus, label: '4. Move shows up in real work', detail: rolloutDetail },
    },
  };
}

/**
 * Builds the complete one-page Value Statement strictly from existing gate rows and labels.
 * Every unknown field explicitly says "not measured yet" or "not recorded", never blank or 0.
 */
export function buildValueStatement(
  row: ValueStatementGateRow,
  options?: { otherSeededSuitesCount?: number }
): ValueStatementDocument {
  const d6 = evaluateValueStatementD6(row);
  const v = gateVerdict(row);
  const suiteLabel = (row.suite ?? row.suite_slug).replace(/^suites\//, '') || NOT_MEASURED_YET;

  const measureName = cleanText(row.measure_name) ?? 'Pass rate (pass@1)';
  const rawMeasureOwner = cleanText(row.measure_owner);
  const measureOwner = rawMeasureOwner ?? NOT_RECORDED;
  const rawDefSource = cleanText(row.measure_definition_source);
  const rawSuitePath = cleanText(row.suite);
  const digestPart = cleanText(row.suite_digest) ? `, digest ${cleanText(row.suite_digest)!.slice(0, 12)}` : '';
  const definitionFromSuiteFallback = rawDefSource === null && rawSuitePath !== null;
  const definitionSource =
    rawDefSource ?? (rawSuitePath ? `Tests generated from your sessions (${rawSuitePath}${digestPart})` : NOT_RECORDED);

  const seed = hasRecordedSampleSeed(row.sample_seed) ? row.sample_seed!.trim() : null;
  const draws = parsePositiveInt(row.sample_draws);
  const seedText = seed ? (draws ? `${seed} (${draws} ${draws === 1 ? 'draw' : 'draws'})` : seed) : NOT_RECORDED;

  const frameText = cleanText(row.sample_frame) ?? NOT_RECORDED;

  let shareCovered = NOT_MEASURED_YET;
  if (
    typeof row.sampled_sessions === 'number' &&
    typeof row.eligible_sessions === 'number' &&
    Number.isFinite(row.sampled_sessions) &&
    Number.isFinite(row.eligible_sessions) &&
    row.eligible_sessions > 0 &&
    row.sampled_sessions >= 0
  ) {
    const sharePct = ((row.sampled_sessions / row.eligible_sessions) * 100).toFixed(1);
    shareCovered = `${count(row.sampled_sessions)} of ${count(row.eligible_sessions)} eligible sessions (${sharePct}%)`;
  }

  const tasksNum = parsePositiveInt(row.tasks);
  const trialsNum = parsePositiveInt(row.valid_trials);
  const sizeSummary =
    tasksNum !== null && trialsNum !== null
      ? `${count(tasksNum)} ${tasksNum === 1 ? 'task' : 'tasks'}, ${count(trialsNum)} valid ${trialsNum === 1 ? 'trial' : 'trials'}`
      : tasksNum !== null
        ? `${count(tasksNum)} ${tasksNum === 1 ? 'task' : 'tasks'}`
        : trialsNum !== null
          ? `${count(trialsNum)} valid ${trialsNum === 1 ? 'trial' : 'trials'}`
          : NOT_MEASURED_YET;
  const parsedInformative = parseInformativeTasksLabel(row.card_informative_tasks);
  const informativeTasks = parsedInformative
    ? `${count(parsedInformative.informative)} of ${count(parsedInformative.total)}`
    : NOT_RECORDED;

  const suppressEffect = shouldSuppressReplayEffectFigure(null, null, v.rung);
  const deltaAndInterval = suppressEffect
    ? NOT_MEASURED_YET
    : (formatDeltaInPoints(row.delta ?? null, row.ci_low ?? null, row.ci_high ?? null) ?? NOT_MEASURED_YET);

  const hasCurrentPass = !suppressEffect && typeof row.pass_at_1 === 'number' && Number.isFinite(row.pass_at_1);
  const hasBaselinePass =
    !suppressEffect &&
    row.baseline_pass_at_1 !== null &&
    row.baseline_pass_at_1 !== undefined &&
    Number.isFinite(row.baseline_pass_at_1);
  const isLegacyWeighted = isLegacyWeightedBasis(row.pass_at_1_basis);
  const passRateComparison =
    hasCurrentPass && hasBaselinePass
      ? isLegacyWeighted
        ? `${pct(row.pass_at_1)} vs ${pct(row.baseline_pass_at_1)} baseline (${LEGACY_WEIGHTED_BASIS_LABEL}; delta and interval use unweighted per-task mean)`
        : `${pct(row.pass_at_1)} vs ${pct(row.baseline_pass_at_1)} baseline`
      : hasCurrentPass
        ? isLegacyWeighted
          ? `${pct(row.pass_at_1)} (${LEGACY_WEIGHTED_BASIS_LABEL}; baseline ${NOT_MEASURED_YET})`
          : `${pct(row.pass_at_1)} (baseline ${NOT_MEASURED_YET})`
        : NOT_MEASURED_YET;

  const powerVal = n(row.planned_power);
  const plannedDetectionChance =
    powerVal !== null && powerVal > 0 && powerVal <= 1 ? `${Math.round(powerVal * 100)}%` : NOT_MEASURED_YET;

  const costPerSolvedTask =
    !suppressEffect &&
    row.est_list_cost_per_success !== null &&
    row.est_list_cost_per_success !== undefined &&
    Number.isFinite(row.est_list_cost_per_success)
      ? `${costPerPass(row.est_list_cost_per_success)} list cost per solved task`
      : NOT_MEASURED_YET;

  const parsedFaithfulness = parseFaithfulnessLabel(row.card_faithfulness);
  const graderReviewerAgreementSetups: ValueStatementFaithfulnessLine[] = parsedFaithfulness.valid
    ? parsedFaithfulness.setups.map((s) => ({
        setup: s.setup,
        measured: s.measured,
        line: formatFaithfulnessSetupLine(s),
      }))
    : [];
  const graderReviewerAgreement = parsedFaithfulness.unavailableReason
    ? formatFaithfulnessUnavailableLine(parsedFaithfulness.unavailableReason)
    : graderReviewerAgreementSetups.length === 0
      ? NOT_MEASURED_YET
      : graderReviewerAgreementSetups.length === 1
        ? graderReviewerAgreementSetups[0].line
        : graderReviewerAgreementSetups.map((item) => `${item.setup}: ${item.line}`).join('; ');

  // H2: Print "not recorded" unless a gate label explicitly records judge_used (true/false) or judge_version.
  const judgeVersion = cleanText(row.judge_version);
  const judgeError = cleanText(row.judge_error);
  const judgeUsed: boolean | null =
    row.judge_used === true || judgeVersion !== null ? true : row.judge_used === false ? false : null;
  const judgeSummary =
    judgeUsed === true
      ? `Version: ${judgeVersion ?? NOT_RECORDED}; audited error: ${judgeError ?? NOT_MEASURED_YET}`
      : judgeUsed === false
        ? 'Not used (deterministic verifiers only)'
        : NOT_RECORDED;

  const rolloutStatus: 'pending' | 'confirmed' = row.rollout_status === 'confirmed' ? 'confirmed' : 'pending';
  const rolloutStatusLabel: 'Pending' | 'Confirmed' = rolloutStatus === 'confirmed' ? 'Confirmed' : 'Pending';
  const rolloutDetail =
    rolloutStatus === 'confirmed'
      ? (cleanText(row.rollout_summary) ?? 'Confirmed in live rollout split.')
      : (cleanText(row.rollout_summary) ?? 'Not run yet');

  // H3 (owner option a) + 4c should #1: include the unsourced-owner/definition exclusion only while unsourced,
  // so it never contradicts a real recorded owner and definition later.
  const notCovered: string[] = [];
  if (rawMeasureOwner === null && rawDefSource === null) {
    notCovered.push(PASS_RATE_ONLY_EXCLUSION);
  } else if (rawDefSource === null) {
    notCovered.push(
      'A measure your business defined itself: this uses pass rate on tests generated from your sessions; no separate measure definition is recorded.'
    );
  } else if (rawMeasureOwner === null) {
    notCovered.push('A recorded measure owner: no measure owner is recorded for this definition.');
  }
  notCovered.push('Work types, repositories, or requests outside the sampled suite frame.');
  notCovered.push(SAMPLED_TASKS_INTERVAL_EXCLUSION);
  if (rowHasCrossTimeCaveat({ card_cross_time_caveat: row.card_cross_time_caveat, launch_mode: row.launch_mode })) {
    notCovered.push(ON_CHANGE_CROSS_TIME_CAVEAT);
  }
  if (rolloutStatus !== 'confirmed') {
    notCovered.push(
      'Production session outcomes (live rollout confirmation is pending; this measures offline benchmark tasks only).'
    );
  }
  if (draws !== null && draws > 1) {
    notCovered.push(`Single-draw unbiasedness (${draws} sample draws recorded for this value suite).`);
  }
  if (v.costsMore) {
    notCovered.push(`Token/cost neutrality (${v.costsMore}).`);
  }
  if (row.est_list_cost_per_success === null || row.est_list_cost_per_success === undefined) {
    notCovered.push('Dollar cost per solved task (list pricing not recorded; unknown, not $0).');
  }
  notCovered.push(NO_AGREEMENT_THRESHOLD_EXCLUSION);
  if (!d6.rows.row2Faithful.ok) {
    notCovered.push(
      parsedFaithfulness.unavailableReason
        ? `Independent human grader-reviewer agreement (unavailable: ${formatFaithfulnessUnavailableReason(parsedFaithfulness.unavailableReason)}).`
        : 'Independent human grader-reviewer agreement (card.faithfulness is not measured yet).'
    );
  }
  for (const ex of row.extra_exclusions ?? []) {
    const cleaned = cleanText(ex);
    if (cleaned) notCovered.push(cleaned);
  }

  const targetParts = [
    cleanText(row.harness),
    cleanText(row.model) ? shortModel(row.model) : null,
    cleanText(row.variant),
  ].filter((x): x is string => x !== null);
  const targetSummary = targetParts.length > 0 ? targetParts.join(', ') : NOT_RECORDED;

  const preRegisteredClaim =
    (row.pre_registered_claim ?? '').trim().toLowerCase() === 'safe' ? 'Safe or Better' : 'Better';
  const extraCount =
    typeof options?.otherSeededSuitesCount === 'number' &&
    Number.isInteger(options.otherSeededSuitesCount) &&
    options.otherSeededSuitesCount > 0
      ? options.otherSeededSuitesCount
      : 0;
  const otherSuitesNote =
    extraCount > 0 ? `${count(extraCount)} other value ${extraCount === 1 ? 'suite' : 'suites'} not shown` : null;

  return {
    title: 'Value statement',
    generatedForRunId: row.run_id,
    gatedAtUtc: utc(row.gated_at),
    targetSummary,
    suiteLabel,
    otherSuitesNote,
    d6,
    measure: {
      name: measureName,
      owner: measureOwner,
      definitionSource,
      definitionFromSuiteFallback,
    },
    sample: {
      frame: frameText,
      seed: seedText,
      shareCovered,
      sizeSummary,
      informativeTasks,
    },
    verdict: {
      label: v.label,
      rung: v.rung,
      preRegisteredClaim,
      deltaAndInterval,
      intervalScope: SAMPLED_TASKS_INTERVAL_SCOPE_NOTE,
      passRateComparison,
      plannedDetectionChance,
      costPerSolvedTask,
    },
    graderReviewerAgreement,
    graderReviewerAgreementSetups,
    judge: {
      used: judgeUsed,
      version: judgeUsed === true ? (judgeVersion ?? NOT_RECORDED) : judgeUsed === false ? 'Not used' : NOT_RECORDED,
      error: judgeUsed === true ? (judgeError ?? NOT_MEASURED_YET) : judgeUsed === false ? 'Not used' : NOT_RECORDED,
      summary: judgeSummary,
    },
    rollout: {
      status: rolloutStatus,
      statusLabel: rolloutStatusLabel,
      detail: rolloutDetail,
    },
    notCovered,
    signOff: {
      ownerLine: `Owner: ${measureOwner}`,
      reviewerLine: 'Reviewed by: ____________________________   Date (UTC): ______________',
      signatureLine: 'Signed: _________________________________',
    },
  };
}

/**
 * Renders the one-page Value Statement as self-contained plain Markdown for download or copy,
 * matching the exact 8 numbered sections displayed on screen.
 */
export function formatValueStatementMarkdown(doc: ValueStatementDocument): string {
  const esc = (s: string) => escapeInvisibleChars(s);
  const lines: string[] = [
    `# ${esc(doc.title)}`,
    '',
    `- **Run:** \`${esc(doc.generatedForRunId)}\` (${esc(doc.gatedAtUtc)})`,
    `- **Setup:** ${esc(doc.targetSummary)}`,
    `- **Suite:** \`${esc(doc.suiteLabel)}\`${doc.otherSuitesNote ? ` (${esc(doc.otherSuitesNote)})` : ''}`,
    '',
    '## 1. Measure',
    `- **Measure:** ${esc(doc.measure.name)}`,
    `- **Owner:** ${esc(doc.measure.owner)}`,
    doc.measure.definitionFromSuiteFallback
      ? `- ${esc(doc.measure.definitionSource)}`
      : `- **Definition source:** ${esc(doc.measure.definitionSource)}`,
    '',
    '## 2. Sample',
    `- **Frame:** ${esc(doc.sample.frame)}`,
    `- **Seed:** ${esc(doc.sample.seed)}`,
    `- **Share of sessions covered:** ${esc(doc.sample.shareCovered)}`,
    `- **Tasks / trials:** ${esc(doc.sample.sizeSummary)}`,
    `- **Informative tasks:** ${esc(doc.sample.informativeTasks)}`,
    '',
    '## 3. Verdict',
    `- **Verdict:** ${esc(doc.verdict.label)} (pre-registered claim: ${esc(doc.verdict.preRegisteredClaim)})`,
    `- **Change and 95% interval (sampled tasks):** ${esc(doc.verdict.deltaAndInterval)}`,
    `- **Interval scope:** ${esc(doc.verdict.intervalScope)}`,
    `- **Pass rate:** ${esc(doc.verdict.passRateComparison)}`,
    `- **Planned detection chance:** ${esc(doc.verdict.plannedDetectionChance)}`,
    `- **Cost per solved task:** ${esc(doc.verdict.costPerSolvedTask)}`,
    '',
    '## 4. Grader-reviewer agreement',
    ...(doc.graderReviewerAgreementSetups.length > 0
      ? doc.graderReviewerAgreementSetups.map((item) => `- **${esc(item.setup)}:** ${esc(item.line)}`)
      : [`- **Agreement (\`card.faithfulness\`):** ${esc(doc.graderReviewerAgreement)}`]),
    '',
    '## 5. Judge',
    `- **Judge version and error:** ${esc(doc.judge.summary)}`,
    '',
    '## 6. Rollout result',
    `- **Status:** ${doc.rollout.statusLabel}`,
    `- **Detail:** ${esc(doc.rollout.detail)}`,
    '',
    '## 7. What this claim does not cover',
    ...doc.notCovered.map((item) => `- ${esc(item)}`),
    '',
    '## 8. Sign-off',
    `- ${esc(doc.signOff.ownerLine)}`,
    `- ${esc(doc.signOff.reviewerLine)}`,
    `- ${esc(doc.signOff.signatureLine)}`,
    '',
  ];
  return lines.join('\n');
}
