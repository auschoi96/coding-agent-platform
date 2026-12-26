// Deterministic Step 10 Four-Layer Value Study Readout logic & G2-gated Markdown export (Studio Phase 5, P5-1).
//
// Standing rules enforced here:
// - Pre-registration plan_check: compares observed run digests against the sealed study's
//   `value_card_digest` (Step 3) and `study_lock_digest` (Step 7); flags any drift explicitly.
// - Deterministic gating vs report-only metric separation (`harbor_gate_metric_results`).
// - Per-arm subagent dispatch counts and `WebFetch` asymmetry task flags.
// - Settled cost accounting: unpriced models / arms render strictly as `unknown`, NEVER `$0`,
//   and unpriced models are NEVER summed into a combined dollar total.
// - Value Brief Markdown export is gated by G2 (`findProductivityClaimViolations`): refuses
//   export whenever any assumed productivity-multiplier / hours-saved / dollar-ROI claim appears.

import { escapeInvisibleChars, type Tone } from '@/lib/format';
import {
  METRIC_CI_MULTIPLICITY_NOTE,
  formatMetricDelta,
  formatMetricInterval,
  formatMetricValue,
  type GateMetricCiRow,
} from '@/lib/metric-cis';
import { KNOWN_ANSWER_HONESTY_CAVEAT, formatTrustPct, selectLatestCalibrationReceipt } from '@/lib/trust-check';
import {
  findProductivityClaimViolations,
  type ProductivityViolation,
  type StudyCalibrationReceipt,
  type StudySpecRevision,
} from '../../../shared/study-types';

export interface StudyReadoutModelCostRow {
  model_name: string;
  price_status: 'priced' | 'unpriced';
  cost_usd: number | null;
  requests?: number | null;
  input_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  output_tokens?: number | null;
}

export interface StudyReadoutSubagentDispatchSummary {
  total_dispatch_calls: number;
  trials_with_dispatch: number;
  trials_total: number;
  distinct_sidechain_agents?: number | null;
}

export interface StudyReadoutArmSummary {
  arm_name: string;
  label?: string | null;
  is_baseline?: boolean;
  verdict: string;
  pass_at_1: number | null;
  pass_k?: number | null;
  k_attempts?: number | null;
  delta_vs_current?: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  settled_cost_per_trial_usd: number | null;
  settled_cost_per_pass_usd: number | null;
  price_status?: 'priced' | 'unpriced' | 'partial' | null;
  model_costs?: ReadonlyArray<StudyReadoutModelCostRow> | null;
  median_wall_clock_sec?: number | null;
  valid_trials?: number | null;
  tasks?: number | null;
  subagent_dispatch?: StudyReadoutSubagentDispatchSummary | null;
  webfetch_calls?: number | null;
  trials_with_webfetch?: number | null;
}

export interface StudyReadoutWebFetchTaskFlag {
  task_slug: string;
  total_calls: number;
  arms: ReadonlyArray<string>;
}

export interface StudyReadoutIntegritySummary {
  flag_count: number;
  quarantined_task_count: number;
  review_queue_url?: string | null;
  human_blind_review_status?: string | null;
  judge_report_only_enabled?: boolean;
  judge_summary?: string | null;
  judge_audit_error_note?: string | null;
  webfetch_flagged_tasks?: ReadonlyArray<StudyReadoutWebFetchTaskFlag> | null;
}

export interface StudyReadoutRunDigestCheck {
  run_id: string;
  gated_at?: string | null;
  suite_name?: string | null;
  suite_digest?: string | null;
  observed_value_card_digest: string | null;
  observed_study_lock_digest: string | null;
  estimand?: string | null;
  task_count?: number | null;
  falsifier_status?: 'not_falsified' | 'falsified' | 'pending' | null;
  falsifier_detail?: string | null;
  fixed_sequence_summary?: string | null;
}

export interface StudyReadoutPayload {
  run: StudyReadoutRunDigestCheck;
  arms: ReadonlyArray<StudyReadoutArmSummary>;
  metrics: ReadonlyArray<GateMetricCiRow>;
  calibrations: ReadonlyArray<StudyCalibrationReceipt>;
  integrity: StudyReadoutIntegritySummary;
  narrative_notes?: string | null;
}

export interface PlanDigestCheckResult {
  status: 'match' | 'mismatch' | 'unverified';
  valueCardMatch: boolean;
  studyLockMatch: boolean;
  reasons: string[];
  summary: string;
}

export interface ArmModelCostSummary {
  pricedModels: StudyReadoutModelCostRow[];
  unpricedModels: StudyReadoutModelCostRow[];
  hasUnpriced: boolean;
  pricedSubtotalUsd: number | null;
  /** Strictly null whenever any model row is unpriced (never $0, never summed with unpriced models). */
  combinedAllModelsUsd: number | null;
}

export interface StudyTotalCostSummary {
  hasUnpriced: boolean;
  /** Strictly null whenever any arm is unpriced / partial / missing cost or trial count (never summed). */
  totalUsd: number | null;
  label: string;
}

export interface WebFetchFlagSummary {
  hasFlaggedTasks: boolean;
  totalCalls: number;
  armsWithCalls: Array<{ arm_name: string; webfetch_calls: number; trials_with_webfetch: number | null }>;
  flaggedTasks: StudyReadoutWebFetchTaskFlag[];
}

export type ValueBriefExportOutcome =
  | { ok: true; markdown: string }
  | { ok: false; violations: ProductivityViolation[]; error: string };

export function shortDigest(digest: string | null | undefined): string {
  if (!digest || !digest.trim()) return '—';
  const clean = digest.trim();
  return clean.length > 10 ? `${clean.slice(0, 8)}…` : clean;
}

export function evaluatePlanDigestCheck(
  study: Pick<StudySpecRevision, 'value_card_digest' | 'study_lock_digest'>,
  run: Pick<StudyReadoutRunDigestCheck, 'observed_value_card_digest' | 'observed_study_lock_digest'>
): PlanDigestCheckResult {
  const expectedCard = study.value_card_digest?.trim() || null;
  const expectedLock = study.study_lock_digest?.trim() || null;
  const observedCard = run.observed_value_card_digest?.trim() || null;
  const observedLock = run.observed_study_lock_digest?.trim() || null;

  if (!expectedCard || !expectedLock || !observedCard || !observedLock) {
    const missing: string[] = [];
    if (!expectedCard) missing.push('sealed value_card_digest');
    if (!expectedLock) missing.push('sealed study_lock_digest');
    if (!observedCard) missing.push('run observed value_card_digest');
    if (!observedLock) missing.push('run observed study_lock_digest');
    return {
      status: 'unverified',
      valueCardMatch: Boolean(expectedCard && observedCard && expectedCard === observedCard),
      studyLockMatch: Boolean(expectedLock && observedLock && expectedLock === observedLock),
      reasons: [`Missing digest(s) for pre-registration check: ${missing.join(', ')}.`],
      summary: 'UNVERIFIED — missing pre-registration digest(s).',
    };
  }

  const valueCardMatch = expectedCard === observedCard;
  const studyLockMatch = expectedLock === observedLock;
  if (valueCardMatch && studyLockMatch) {
    return {
      status: 'match',
      valueCardMatch: true,
      studyLockMatch: true,
      reasons: [],
      summary: 'MATCH — value_card_digest & study_lock_digest match the sealed study.',
    };
  }

  const reasons: string[] = [];
  if (!valueCardMatch) {
    reasons.push(
      `value_card_digest mismatch (sealed ${shortDigest(expectedCard)} vs run ${shortDigest(observedCard)}).`
    );
  }
  if (!studyLockMatch) {
    reasons.push(
      `study_lock_digest mismatch (sealed ${shortDigest(expectedLock)} vs run ${shortDigest(observedLock)}).`
    );
  }
  return {
    status: 'mismatch',
    valueCardMatch,
    studyLockMatch,
    reasons,
    summary: `MISMATCH — ${reasons.join(' ')}`,
  };
}

/**
 * Formats a settled USD cost.
 * Rule: unpriced / null / NaN / negative is strictly `unknown` — NEVER `$0` or `$0.00`.
 */
export function formatSettledCostUsd(
  costUsd: number | null | undefined,
  priceStatus?: 'priced' | 'unpriced' | 'partial' | null
): string {
  if (priceStatus === 'unpriced') return 'unknown';
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) {
    return 'unknown';
  }
  const digits = costUsd < 1 ? 3 : 2;
  return `$${costUsd.toFixed(digits)}`;
}

/**
 * Summarizes per-model cost rows within an arm.
 * Unpriced models are NEVER coerced to $0 and NEVER summed into `combinedAllModelsUsd`.
 */
export function summarizeArmModelCosts(rows: ReadonlyArray<StudyReadoutModelCostRow>): ArmModelCostSummary {
  const pricedModels: StudyReadoutModelCostRow[] = [];
  const unpricedModels: StudyReadoutModelCostRow[] = [];
  let pricedSum: number | null = null;

  for (const row of rows) {
    const validPriced =
      row.price_status === 'priced' &&
      typeof row.cost_usd === 'number' &&
      Number.isFinite(row.cost_usd) &&
      row.cost_usd >= 0;
    if (validPriced && row.cost_usd !== null) {
      pricedModels.push(row);
      pricedSum = (pricedSum ?? 0) + row.cost_usd;
    } else {
      unpricedModels.push(row);
    }
  }

  const hasUnpriced = unpricedModels.length > 0;
  return {
    pricedModels,
    unpricedModels,
    hasUnpriced,
    pricedSubtotalUsd: pricedSum,
    combinedAllModelsUsd: hasUnpriced ? null : pricedSum,
  };
}

/**
 * Resolves an arm's effective price status fail-closed:
 * - explicit `'unpriced'` -> `'unpriced'`
 * - `model_costs` with zero priced models and >=1 unpriced model -> `'unpriced'` (even if numeric 0 cost was passed)
 * - explicit `'partial'` or mixed priced+unpriced `model_costs` -> `'partial'`
 * - otherwise `'priced'` iff a valid non-negative finite `settled_cost_per_trial_usd` is present.
 */
export function effectiveArmPriceStatus(
  arm: Pick<StudyReadoutArmSummary, 'price_status' | 'settled_cost_per_trial_usd' | 'model_costs'>,
  modelSummary?: ArmModelCostSummary | null
): 'priced' | 'unpriced' | 'partial' {
  const summary =
    modelSummary !== undefined
      ? modelSummary
      : arm.model_costs && arm.model_costs.length > 0
        ? summarizeArmModelCosts(arm.model_costs)
        : null;
  if (arm.price_status === 'unpriced') return 'unpriced';
  if (summary && summary.hasUnpriced && summary.pricedModels.length === 0) return 'unpriced';
  if (arm.price_status === 'partial' || summary?.hasUnpriced) return 'partial';
  if (
    typeof arm.settled_cost_per_trial_usd === 'number' &&
    Number.isFinite(arm.settled_cost_per_trial_usd) &&
    arm.settled_cost_per_trial_usd >= 0
  ) {
    return 'priced';
  }
  return 'unpriced';
}

/**
 * Summarizes cross-arm total spend.
 * Refuses to sum whenever ANY arm is unpriced, partial, contains unpriced models, or lacks valid cost/trials.
 */
export function summarizeStudyTotalCost(arms: ReadonlyArray<StudyReadoutArmSummary>): StudyTotalCostSummary {
  if (arms.length === 0) {
    return { hasUnpriced: false, totalUsd: null, label: 'unknown' };
  }
  let hasUnpriced = false;
  let runningTotal: number | null = null;

  for (const arm of arms) {
    const modelSummary = arm.model_costs && arm.model_costs.length > 0 ? summarizeArmModelCosts(arm.model_costs) : null;
    if (
      arm.price_status === 'unpriced' ||
      arm.price_status === 'partial' ||
      modelSummary?.hasUnpriced ||
      typeof arm.settled_cost_per_trial_usd !== 'number' ||
      !Number.isFinite(arm.settled_cost_per_trial_usd) ||
      arm.settled_cost_per_trial_usd < 0 ||
      typeof arm.valid_trials !== 'number' ||
      !Number.isFinite(arm.valid_trials) ||
      arm.valid_trials <= 0
    ) {
      hasUnpriced = true;
      continue;
    }
    runningTotal = (runningTotal ?? 0) + arm.settled_cost_per_trial_usd * arm.valid_trials;
  }

  if (hasUnpriced || runningTotal === null) {
    return {
      hasUnpriced: true,
      totalUsd: null,
      label: 'unknown (includes unpriced model tokens — never summed)',
    };
  }
  return {
    hasUnpriced: false,
    totalUsd: runningTotal,
    label: `$${runningTotal.toFixed(2)}`,
  };
}

export function formatMedianWallClock(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return 'unknown';
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

export function formatPassRatePct(rate: number | null | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatDeltaPointsWithCi(
  delta: number | null | undefined,
  ciLow: number | null | undefined,
  ciHigh: number | null | undefined
): string {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return '—';
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  const main = `${sign}${(Math.abs(delta) * 100).toFixed(1)} pts`;
  if (typeof ciLow === 'number' && Number.isFinite(ciLow) && typeof ciHigh === 'number' && Number.isFinite(ciHigh)) {
    const fmt = (v: number) => `${v > 0 ? '+' : v < 0 ? '-' : ''}${(Math.abs(v) * 100).toFixed(1)}`;
    return `${main} (95% CI [${fmt(ciLow)}, ${fmt(ciHigh)}])`;
  }
  return main;
}

export function formatDispatchSummary(dispatch: StudyReadoutSubagentDispatchSummary | null | undefined): string {
  if (!dispatch || dispatch.trials_total <= 0) return '—';
  const rate = (dispatch.total_dispatch_calls / dispatch.trials_total).toFixed(2);
  const sidechainPart =
    typeof dispatch.distinct_sidechain_agents === 'number' && Number.isFinite(dispatch.distinct_sidechain_agents)
      ? `, ${dispatch.distinct_sidechain_agents} sidechain`
      : '';
  return `${rate}/trial (${dispatch.trials_with_dispatch}/${dispatch.trials_total} trials${sidechainPart})`;
}

export function summarizeWebFetchFlags(
  arms: ReadonlyArray<StudyReadoutArmSummary>,
  flaggedTasks?: ReadonlyArray<StudyReadoutWebFetchTaskFlag> | null
): WebFetchFlagSummary {
  const armsWithCalls: Array<{ arm_name: string; webfetch_calls: number; trials_with_webfetch: number | null }> = [];
  let totalCalls = 0;
  for (const arm of arms) {
    const calls =
      typeof arm.webfetch_calls === 'number' && Number.isFinite(arm.webfetch_calls) ? arm.webfetch_calls : 0;
    if (calls > 0) {
      totalCalls += calls;
      armsWithCalls.push({
        arm_name: arm.arm_name,
        webfetch_calls: calls,
        trials_with_webfetch:
          typeof arm.trials_with_webfetch === 'number' && Number.isFinite(arm.trials_with_webfetch)
            ? arm.trials_with_webfetch
            : null,
      });
    }
  }
  const tasks = (flaggedTasks ?? []).filter((t) => t.total_calls > 0);
  return {
    hasFlaggedTasks: tasks.length > 0 || totalCalls > 0,
    totalCalls,
    armsWithCalls,
    flaggedTasks: [...tasks],
  };
}

export function partitionMetricRows(metrics: ReadonlyArray<GateMetricCiRow>): {
  gating: GateMetricCiRow[];
  reportOnly: GateMetricCiRow[];
} {
  const gating: GateMetricCiRow[] = [];
  const reportOnly: GateMetricCiRow[] = [];
  for (const row of metrics) {
    if ((row.kind ?? '').trim() === 'gating') {
      gating.push(row);
    } else {
      reportOnly.push(row);
    }
  }
  return { gating, reportOnly };
}

const RELATIVE_URL_PLACEHOLDER_ORIGIN = 'https://placeholder.invalid';

export function sanitizeReviewQueueUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Reject any literal backslash (browsers normalize /\host and \\host to //host open redirects)
  // and reject %5C in relative paths (fail closed against proxy double-decoding).
  if (trimmed.includes('\\')) return null;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || /%5c/i.test(trimmed)) return null;
    try {
      const parsed = new URL(trimmed, RELATIVE_URL_PLACEHOLDER_ORIGIN);
      if (parsed.origin !== RELATIVE_URL_PLACEHOLDER_ORIGIN) return null;
      if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return null;
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  // Absolute URL: require explicit https:// scheme (reject bare host strings, http:, javascript:, data:, etc.)
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed, RELATIVE_URL_PLACEHOLDER_ORIGIN);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.origin === RELATIVE_URL_PLACEHOLDER_ORIGIN || parsed.origin === 'null') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function verdictToTone(verdict: string): Tone {
  const v = verdict.trim().toLowerCase();
  if (v === 'better' || v === 'safe' || v === 'no_breakage') return 'good';
  if (v === 'worse' || v === 'broken') return 'bad';
  if (v === 'inconclusive' || v === 'incomplete') return 'warn';
  return 'neutral';
}

export function formatRawTokenCounts(row: StudyReadoutModelCostRow): string {
  const parts: string[] = [];
  if (typeof row.requests === 'number') parts.push(`${row.requests} reqs`);
  if (typeof row.input_tokens === 'number') parts.push(`in ${row.input_tokens.toLocaleString('en-US')}`);
  if (typeof row.cache_read_tokens === 'number') parts.push(`cr ${row.cache_read_tokens.toLocaleString('en-US')}`);
  if (typeof row.cache_write_tokens === 'number') parts.push(`cw ${row.cache_write_tokens.toLocaleString('en-US')}`);
  if (typeof row.output_tokens === 'number') parts.push(`out ${row.output_tokens.toLocaleString('en-US')}`);
  return parts.length > 0 ? parts.join(' / ') : 'tokens unrecorded';
}

/**
 * Serializes the Four-Layer Value Brief Markdown and enforces the G2 non-productivity linter.
 * Refuses export (`ok: false`) if any ungrounded productivity multiplier, hours-saved, or ROI claim appears.
 */
export function buildStudyValueBriefMarkdown(
  study: StudySpecRevision,
  payload: StudyReadoutPayload,
  extraNotes?: string | null
): ValueBriefExportOutcome {
  const planCheck = evaluatePlanDigestCheck(study, payload.run);
  const { gating, reportOnly } = partitionMetricRows(payload.metrics);
  const latestCal = selectLatestCalibrationReceipt(payload.calibrations);
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  const wfSummary = summarizeWebFetchFlags(payload.arms, payload.integrity.webfetch_flagged_tasks);
  const studyTotal = summarizeStudyTotalCost(payload.arms);

  const lines: string[] = [];
  lines.push(`# Value Study Readout — ${escapeInvisibleChars(study.study_id)}`);
  lines.push('');
  lines.push(`- **Run ID:** \`${escapeInvisibleChars(payload.run.run_id)}\``);
  if (payload.run.suite_name) {
    lines.push(`- **Suite:** \`${escapeInvisibleChars(payload.run.suite_name)}\``);
  }
  lines.push(`- **Value Card Digest (Step 3):** \`${escapeInvisibleChars(study.value_card_digest ?? 'unsealed')}\``);
  lines.push(`- **Study Lock Digest (Step 7):** \`${escapeInvisibleChars(study.study_lock_digest ?? 'unsealed')}\``);
  lines.push(`- **Plan Check:** ${planCheck.summary}`);
  if (pilot)
    lines.push(
      'First readout only. No paid consistency run or release decision. These results apply only to the tested cases.'
    );
  lines.push('');

  // Layer 1
  lines.push('## Layer 1 — Executive Verdict & Pre-Registration Check');
  lines.push('');
  if (payload.run.fixed_sequence_summary) {
    lines.push(`- **Fixed-Sequence Headline:** ${escapeInvisibleChars(payload.run.fixed_sequence_summary)}`);
  }
  const falsifierLabel =
    payload.run.falsifier_status === 'not_falsified'
      ? 'NOT FALSIFIED'
      : payload.run.falsifier_status === 'falsified'
        ? 'FALSIFIED'
        : 'PENDING';
  lines.push(
    `- **Falsifier Status:** ${falsifierLabel}${payload.run.falsifier_detail ? ` (${escapeInvisibleChars(payload.run.falsifier_detail)})` : ''}`
  );
  lines.push(
    `- **Estimand:** \`${escapeInvisibleChars(payload.run.estimand ?? 'fixed_suite')}\`${payload.run.task_count ? ` on ${payload.run.task_count} tasks` : ''}`
  );
  lines.push('');
  lines.push('| Arm | Verdict | pass@1 | pass^k | Delta vs Current (95% CI) | Subagent Dispatches | WebFetch Calls |');
  lines.push('|---|---|---:|---:|---|---|---:|');
  for (const arm of payload.arms) {
    const passKLabel =
      arm.pass_k !== null && arm.pass_k !== undefined
        ? `${formatPassRatePct(arm.pass_k)}${arm.k_attempts ? ` (k=${arm.k_attempts})` : ''}`
        : '—';
    const wfVal = typeof arm.webfetch_calls === 'number' ? String(arm.webfetch_calls) : '0';
    lines.push(
      `| ${escapeInvisibleChars(arm.arm_name)} | ${escapeInvisibleChars(arm.verdict)} | ${formatPassRatePct(arm.pass_at_1)} | ${passKLabel} | ${formatDeltaPointsWithCi(arm.delta_vs_current, arm.ci_low, arm.ci_high)} | ${formatDispatchSummary(arm.subagent_dispatch)} | ${wfVal} |`
    );
  }
  lines.push('');

  // Layer 2
  lines.push('## Layer 2 — Deterministic Metrics Matrix (Gating vs Report-Only)');
  lines.push('');
  lines.push(`*CI note: ${METRIC_CI_MULTIPLICITY_NOTE}.*`);
  lines.push('');
  lines.push('### Gating Metrics (Decide Binary Reward)');
  if (gating.length === 0) {
    lines.push('- None recorded for this run.');
  } else {
    lines.push('| Metric | Arm | Baseline | Arm Mean | Delta | 95% CI | CI Status |');
    lines.push('|---|---|---:|---:|---:|---|---|');
    for (const m of gating) {
      lines.push(
        `| ${escapeInvisibleChars(m.metric_name)} | ${escapeInvisibleChars(m.arm ?? 'candidate')} | ${formatMetricValue(m.baseline_mean, m.range_min, m.range_max, m.unit) ?? '—'} | ${formatMetricValue(m.arm_mean, m.range_min, m.range_max, m.unit) ?? '—'} | ${formatMetricDelta(m.delta, m.range_min, m.range_max, m.unit) ?? '—'} | ${formatMetricInterval(m.ci_low, m.ci_high, m.range_min, m.range_max, m.unit) ?? '—'} | ${escapeInvisibleChars(m.ci_status)} |`
      );
    }
  }
  lines.push('');
  lines.push('### Report-Only Metrics (Informational — Do Not Gate Reward)');
  if (reportOnly.length === 0) {
    lines.push('- None recorded for this run.');
  } else {
    lines.push('| Metric | Kind | Arm | Baseline | Arm Mean | Delta | 95% CI | CI Status |');
    lines.push('|---|---|---|---:|---:|---:|---|---|');
    for (const m of reportOnly) {
      lines.push(
        `| ${escapeInvisibleChars(m.metric_name)} | ${escapeInvisibleChars(m.kind ?? 'side')} | ${escapeInvisibleChars(m.arm ?? 'candidate')} | ${formatMetricValue(m.baseline_mean, m.range_min, m.range_max, m.unit) ?? '—'} | ${formatMetricValue(m.arm_mean, m.range_min, m.range_max, m.unit) ?? '—'} | ${formatMetricDelta(m.delta, m.range_min, m.range_max, m.unit) ?? '—'} | ${formatMetricInterval(m.ci_low, m.ci_high, m.range_min, m.range_max, m.unit) ?? '—'} | ${escapeInvisibleChars(m.ci_status)} |`
      );
    }
  }
  lines.push('');

  // Layer 3
  lines.push('## Layer 3 — Calibration, Integrity & Tool-Boundary Audit');
  lines.push('');
  if (latestCal) {
    lines.push(
      `- **Step 8 Trust Status:** \`${latestCal.overall_trust_status.toUpperCase()}\` (receipt \`${escapeInvisibleChars(latestCal.calibration_id)}\`)`
    );
    lines.push(
      `- **Known-Answer Grader Calibration:** Mutant FP upper bound ${formatTrustPct(latestCal.known_answer_fp_upper_bound)} | Reference pass ${formatTrustPct(latestCal.known_answer_reference_pass)} | Nop pass ${formatTrustPct(latestCal.known_answer_nop_pass)}. *${KNOWN_ANSWER_HONESTY_CAVEAT}*`
    );
    if (!pilot)
      lines.push(
        `- **Single-Window Gate Calibration:** A/A \`${escapeInvisibleChars(latestCal.aa_verdict ?? '—')}\` | Known-Bad \`${escapeInvisibleChars(latestCal.known_bad_verdict ?? '—')}\`${latestCal.known_good_verdict ? ` | Known-Good (calibration-only) \`${escapeInvisibleChars(latestCal.known_good_verdict)}\`` : ''}`
      );
  } else {
    lines.push('- **Step 8 Trust Status:** No calibration receipt recorded.');
  }
  lines.push(
    `- **Integrity & Quarantine:** ${payload.integrity.flag_count} integrity flag(s) | ${payload.integrity.quarantined_task_count} quarantined task(s)`
  );
  if (payload.integrity.human_blind_review_status) {
    lines.push(`- **Human Blind Review:** ${escapeInvisibleChars(payload.integrity.human_blind_review_status)}`);
  }
  if (wfSummary.hasFlaggedTasks) {
    const taskList = wfSummary.flaggedTasks
      .map((t) => `\`${escapeInvisibleChars(t.task_slug)}\` (${t.total_calls} calls: ${t.arms.join(', ')})`)
      .join('; ');
    lines.push(
      `- **WebFetch Asymmetry Flags:** ${wfSummary.totalCalls} call(s) detected — flagged tasks: ${taskList || 'see arm table'}`
    );
  } else {
    lines.push('- **WebFetch Asymmetry Flags:** 0 calls across all arms (0 flagged tasks).');
  }
  lines.push(
    `- **Report-Only Judge Appendix (Non-Gating):** ${payload.integrity.judge_report_only_enabled ? escapeInvisibleChars(payload.integrity.judge_summary ?? 'Enabled (separate non-gating appendix)') : 'Not enabled (deterministic verifiers only).'}`
  );
  lines.push('');

  // Layer 4
  lines.push('## Layer 4 — Settled Cost, Latency & Honest Scope');
  lines.push('');
  lines.push(
    '| Arm | Settled $/trial | Settled $/pass | Price Status | Median Wall Clock | Unpriced Model Tokens (Never Summed) |'
  );
  lines.push('|---|---:|---:|---|---:|---|');
  for (const arm of payload.arms) {
    const modelSummary = arm.model_costs && arm.model_costs.length > 0 ? summarizeArmModelCosts(arm.model_costs) : null;
    const effStatus = effectiveArmPriceStatus(arm, modelSummary);
    const isPartial = effStatus === 'partial';
    const rawTrial = formatSettledCostUsd(arm.settled_cost_per_trial_usd, effStatus);
    const rawPass = formatSettledCostUsd(arm.settled_cost_per_pass_usd, effStatus);
    const costPerTrial = isPartial && rawTrial !== 'unknown' ? `${rawTrial} (priced only)` : rawTrial;
    const costPerPass = isPartial && rawPass !== 'unknown' ? `${rawPass} (priced only)` : rawPass;
    const unpricedDetail =
      modelSummary && modelSummary.hasUnpriced
        ? modelSummary.unpricedModels
            .map((m) => `${escapeInvisibleChars(m.model_name)}: unknown (${formatRawTokenCounts(m)})`)
            .join('; ')
        : effStatus === 'unpriced'
          ? 'unpriced (unknown — not in prices.yaml)'
          : 'none';
    lines.push(
      `| ${escapeInvisibleChars(arm.arm_name)} | ${costPerTrial} | ${costPerPass} | ${effStatus} | ${formatMedianWallClock(arm.median_wall_clock_sec)} | ${unpricedDetail} |`
    );
  }
  lines.push('');
  lines.push(
    `- **Combined Study Spend:** ${studyTotal.label} *(unpriced models are reported as \`unknown\`, never \`$0\`, and never summed into a dollar total).*`
  );

  const caveat =
    study.value_card?.non_productivity_caveat?.trim() ||
    'Measures deterministic task pass rate and settled token cost on this fixed suite only; no assumed developer hours saved or productivity multipliers.';
  lines.push(`- **Scope Caveat:** ${escapeInvisibleChars(caveat)}`);

  const notes = [payload.narrative_notes?.trim(), extraNotes?.trim()]
    .filter((s): s is string => Boolean(s))
    .join('\n\n');
  if (notes) {
    lines.push('');
    lines.push('### Study Notes');
    lines.push('');
    lines.push(escapeInvisibleChars(notes));
  }

  const markdown = lines.join('\n');
  const violations = findProductivityClaimViolations(markdown);
  if (violations.length > 0) {
    return {
      ok: false,
      violations,
      error: `G2 non-productivity gate blocked Value Brief export (${violations.length} violation${violations.length === 1 ? '' : 's'}): ${violations.map((v) => `"${v.phrase}" — ${v.reason}`).join('; ')}`,
    };
  }

  return { ok: true, markdown };
}
