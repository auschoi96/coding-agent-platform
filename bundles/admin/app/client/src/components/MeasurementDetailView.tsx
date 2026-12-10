import { Link } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { ArrowLeft, Award, FlaskConical, RefreshCw } from 'lucide-react';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { ChecksByArmMatrix } from '@/components/ChecksByArmMatrix';
import {
  PassHatKAndMovementStrip,
  StudyRunSwitcher,
  TasksDifferentResultCard,
  WhatElseChangedCard,
  type StudyRunSwitchOption,
} from '@/components/MeasurementR1Sections';
import { KitStat, KitStatStrip } from '@/components/kit';
import { ExternalLink, StatusBadge, SwrBadge } from '@/components/ui';
import { McpReplayIncompleteBadge, McpReplayPanel } from '@/components/McpReplayPanel';
import {
  BaselineIncompleteBadge,
  BaselineIncompleteCallout,
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  IntegrityRunFlagsPanel,
  ReviewProvenancePill,
} from '@/components/Wp38AuditPanels';
import {
  MLFLOW_RUN_LINK_LABEL,
  resolveIntegrityReviewIncomplete,
  type IntegrityRunFlagRow,
  type IntegrityRunFlagsState,
} from '@/lib/wp38-display';
import {
  ago,
  costPerPass,
  count,
  durationSec,
  escapeInvisibleChars,
  gateVerdict,
  isNonVerdictRung,
  n,
  pct,
  reasonLines,
  shortModel,
  utc,
  type Tone,
} from '@/lib/format';
import { resolveIncompleteReason } from '@/lib/verdict-reasons';
import { parseCostBasis } from '@/lib/cost-basis';
import { formatMetricCiSummary, metricToneClass, type GateMetricCiRow } from '@/lib/metric-cis';
import { formatPassingPendingIntegrityNote } from '@/lib/evals-study';
import type { ChecksMatrixArmInput } from '@/lib/checks-matrix';
import {
  buildReliabilityIntegritySentence,
  buildWhatElseChangedSections,
  computePassHatK,
  computeTaskComparison,
  parseTaskMovementLabel,
  type ArmTelemetryRow,
  type RunTaskRateRow,
} from '@/lib/measurement-r1';
import { formatSignedPtsOneDecimal, isLegacyWeightedBasis, LEGACY_WEIGHTED_BASIS_LABEL } from '@/lib/value-headline';
import { formatFallbackCardNotice } from '../../../shared/fallback-card';
import { formatCardTestedReadable, formatInvalidAttemptsNotice } from '../../../shared/invalid-attempts';
import {
  getSuppressedReplayEffectFigureText,
  INCOMPLETE_SUPPRESSED_FIGURE_TEXT,
  shouldSuppressReplayEffectFigure,
} from '../../../shared/mcp-replay';
import type { MeasurementGroupSummary } from '../../../shared/measurement-group';
import {
  formatFaithfulnessSetupLine,
  formatFaithfulnessUnavailableLine,
  parseFaithfulnessLabel,
} from '@/lib/value-statement';
import { UNSURE_CAUTION_THRESHOLD, type ReviewSummaryResponse } from '../../../shared/review-types';
import {
  isShakedownVariant,
  PILOT_NO_AUTO_DROP_NOTE,
  summarizePilotTaskReadout,
  type PilotTaskRateSqlRow,
} from '../../../shared/pilot-shakedown';
import { parseDatabricksEvalRunId } from '../../../shared/action-types';

export interface RejudgeUiState {
  phase: 'submitting' | 'running' | 'refreshing' | 'succeeded' | 'error';
  databricksRunId?: number;
  repairId?: number | null;
  runPageUrl?: string | null;
  statusLabel?: string;
  newVerdictLabel?: string | null;
  error?: string | null;
  nextAction?: string | null;
}

export interface MeasurementDetailRow {
  run_id: string;
  mlflow_run_id?: string | null;
  harness: string | null;
  model: string | null;
  variant: string | null;
  suite: string | null;
  trigger: string | null;
  verdict: string | null;
  reasons: string | readonly unknown[] | null;
  mde: number | null;
  pass_at_1: number | null;
  baseline_pass_at_1: number | null;
  delta: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  tasks?: number | null;
  stable_tasks_broken?: readonly unknown[] | number | null;
  valid_trials: number | null;
  excluded_trials: number | null;
  est_list_cost_per_success: number | null;
  gated_at: string | null;
  card_verdict: string | null;
  card_better: string | null;
  card_costs_more: string | null;
  card_margin: string | null;
  card_broken?: string | null;
  card_broken_kinds?: string | null;
  card_incomplete_kinds?: string | null;
  card_review_provenance?: string | null;
  card_mcp_replay?: string | null;
  card_fallback?: string | null;
  card_tested?: string | null;
  card_informative_tasks?: string | null;
  card_total_tokens_per_trial?: string | null;
  card_tool_calls_per_trial?: string | null;
  card_task_movement?: string | null;
  card_cost_basis?: string | null;
  card_cost_priced?: string | null;
  card_cost_left_out?: string | null;
  card_cost_left_out_reason?: string | null;
  card_price_list_version?: string | null;
  card_faithfulness?: string | null;
  card_comparison?: string | null;
  card_arm?: string | null;
  pass_at_1_basis?: string | null;
  measurement_group?: string | null;
  suite_role?: string | null;
}

export interface MeasurementDetailViewProps {
  row: MeasurementDetailRow;
  measurementGroup?: MeasurementGroupSummary | null;
  reviewStatus?: ReviewSummaryResponse | null;
  reviewQueuesHref?: string | null;
  mlflowRunHref?: string | null;
  integrityFlags?: IntegrityRunFlagsState | null;
  resolveIntegrityFlagHref?: (row: IntegrityRunFlagRow) => { href: string; isExactItem: boolean } | null;
  latency?: ArmTelemetryRow | null;
  metrics?: ReadonlyArray<{ metric_name: string; avg_score: number; trial_count: number }>;
  metricCis?: readonly GateMetricCiRow[];
  pilotTaskRates?: ReadonlyArray<PilotTaskRateSqlRow>;
  /** R1 study run switcher options (e.g. Sonnet / Opus runs within the same study). */
  studyRunOptions?: readonly StudyRunSwitchOption[];
  onSelectStudyRun?: (runId: string) => void;
  /** Optional paired reference arm (for 2-arm comparisons in the R1 view). */
  referenceRow?: MeasurementDetailRow | null;
  referenceLatency?: ArmTelemetryRow | null;
  referenceMetrics?: ReadonlyArray<{ metric_name: string; avg_score: number; trial_count: number }>;
  /** All arms in this measurement (2 or 3+ arms) for the Kit §9.4 Checks by arm matrix. */
  measurementArms?: readonly ChecksMatrixArmInput[];
  /** Aggregate per-task pass rates for this run and its reference arm (pass^k, task movement, different-result table). */
  runTaskRates?: readonly RunTaskRateRow[];
  referenceTaskRates?: readonly RunTaskRateRow[];
  /** Count of passing trials in this run awaiting integrity review (Austin R3 narrow owner rule #3). */
  passingPendingIntegrityCount?: number | null;
  asOf?: string | null;
  refreshing?: boolean;
  promotable: boolean;
  canMeasureAgain: boolean;
  rejudgeState?: RejudgeUiState | null;
  onBack: () => void;
  onMeasureAgain: () => void;
  onProposeChange: () => void;
  onRejudge?: () => void;
}

function formatPtsLabel(pts: number): string {
  const rounded = Math.round(pts);
  if (rounded > 0) return `+${rounded}`;
  return String(rounded);
}

function formatSignedPtsDelta(delta: number | null | undefined): string | null {
  const x = n(delta);
  if (x === null) return null;
  const pts = Math.round(x * 100);
  if (pts > 0) return `+${pts} pts`;
  if (pts < 0) return `−${Math.abs(pts)} pts`;
  return '0 pts';
}

function buildGroupLeadSummary(group: MeasurementGroupSummary): {
  statusLabel: string;
  tone: Tone;
  headline: string;
} {
  let statusLabel: string;
  let tone: Tone;
  let detail: string | null = null;

  switch (group.status) {
    case 'approve':
      statusLabel = 'Approve-eligible';
      tone = 'good';
      detail = 'meets pre-registered approval rule';
      break;
    case 'blocked':
      statusLabel = 'Blocked';
      tone = 'bad';
      if (
        group.guardChild &&
        (group.guardChild.rung === 'worse' ||
          group.guardChild.rung === 'broken' ||
          group.guardChild.rung === 'no_baseline' ||
          group.guardChild.rung === 'unknown')
      ) {
        detail = `guard reads ${group.guardChild.rungLabel}`;
      } else if (group.diagnosticChild?.integrityBroken) {
        detail = `diagnostic reads ${group.diagnosticChild.rungLabel}`;
      } else if (group.valueChild && (group.valueChild.rung === 'worse' || group.valueChild.rung === 'broken')) {
        detail = `value reads ${group.valueChild.rungLabel}`;
      } else if (group.blockingReasons.length > 0) {
        detail = group.blockingReasons[0];
      }
      break;
    case 'incomplete': {
      statusLabel = 'Incomplete';
      tone = 'neutral';
      detail = group.partialLaunchNotice ?? 'incomplete child suite';
      break;
    }
    case 'running':
      statusLabel = 'Waiting';
      tone = 'neutral';
      detail =
        group.runningRoles.length > 0 ? `waiting for ${group.runningRoles.join(', ')}` : 'waiting for group roster';
      break;
    case 'no_decision':
      statusLabel = 'No decision';
      tone = 'warn';
      detail = group.valueChild ? `value reads ${group.valueChild.rungLabel}` : 'no value suite recorded';
      break;
  }

  const safeGroupId = escapeInvisibleChars(group.groupId);
  const headline = detail
    ? `Part of ${safeGroupId}: ${statusLabel} (${escapeInvisibleChars(detail)}).`
    : `Part of ${safeGroupId}: ${statusLabel}.`;

  return { statusLabel, tone, headline };
}

function verdictHeadline(rung: string): string {
  switch (rung) {
    case 'better':
    case 'improvement':
      return 'Measured better than baseline.';
    case 'safe':
      return 'Safe to ship. Not proven better.';
    case 'no_breakage':
      return 'No breakage detected.';
    case 'inconclusive':
      return 'Inconclusive — cannot confirm safety yet.';
    case 'worse':
    case 'regression':
      return 'Worse than baseline.';
    case 'broken':
      return 'Broken — blocked from approval.';
    case 'incomplete':
      return 'Incomplete — cannot be approved yet.';
    case 'no_baseline':
      return 'No baseline to compare against yet.';
    default:
      return 'Evaluation verdict recorded.';
  }
}

const PLANNED_TRIALS_RE = /(\d+)\s+of\s+(\d+)\s+planned\s+trials\s+are\s+valid/i;

function extractPlannedTrialsSummary(reasons: readonly string[]): string | null {
  for (const line of reasons) {
    const m = PLANNED_TRIALS_RE.exec(line);
    if (m) return `${m[1]} of ${m[2]} planned trials valid`;
  }
  return null;
}

export function buildVerdictExplanation(opts: {
  rung: string;
  ciLowPts: number | null;
  ciHighPts: number | null;
  marginPts: number | null;
  reasons: string[];
}): string {
  const { rung, ciLowPts, ciHighPts, marginPts, reasons } = opts;
  if (rung === 'incomplete') {
    if (reasons.length > 0) return reasons[0];
    return INCOMPLETE_SUPPRESSED_FIGURE_TEXT;
  }
  if (ciLowPts !== null && ciHighPts !== null) {
    const lowStr = formatPtsLabel(ciLowPts);
    const highStr = formatPtsLabel(ciHighPts);
    if (rung === 'safe' && marginPts !== null) {
      const roundedMargin = Math.round(marginPts);
      if (ciHighPts >= 0) {
        return `Pass rate did not drop beyond the ${roundedMargin}-point safety margin. The 95% interval spans ${lowStr} to ${highStr} points, which includes zero.`;
      }
      return `Pass rate did not drop beyond the ${roundedMargin}-point safety margin. The 95% interval spans ${lowStr} to ${highStr} points: below zero, but not as low as the ${roundedMargin}-point margin.`;
    }
    if (rung === 'better' || rung === 'improvement') {
      return `The 95% interval spans ${lowStr} to ${highStr} points, staying entirely above zero.`;
    }
    if (rung === 'worse' || rung === 'regression') {
      return `The 95% interval spans ${lowStr} to ${highStr} points, falling below the allowed safety threshold.`;
    }
    if (rung === 'inconclusive' && marginPts !== null) {
      return `The 95% interval spans ${lowStr} to ${highStr} points, which still crosses the -${Math.round(marginPts)}-point safety margin.`;
    }
    return `The 95% interval spans ${lowStr} to ${highStr} points.`;
  }
  if (reasons.length > 0) return reasons[0];
  return 'Inspect the gate details and trial counts below for full context.';
}

function MeasurementIntervalFigure({
  ciLow,
  ciHigh,
  margin,
}: {
  ciLow: number | null;
  ciHigh: number | null;
  margin: number | null;
}) {
  if (ciLow === null || ciHigh === null || !Number.isFinite(ciLow) || !Number.isFinite(ciHigh)) {
    return (
      <div
        data-testid="measurement-interval-missing"
        className="rounded-lg border border-rule bg-muted/25 px-4 py-3 text-xs text-muted-foreground"
      >
        No 95% confidence interval recorded for this run.
      </div>
    );
  }

  const lowPts = ciLow * 100;
  const highPts = ciHigh * 100;
  const marginPts = margin !== null && Number.isFinite(margin) && margin > 0 ? margin * 100 : null;

  const maxAbs = Math.max(20, Math.ceil(Math.max(Math.abs(lowPts), Math.abs(highPts), marginPts ?? 0) / 10) * 10);
  const toPct = (pts: number) => Math.max(0, Math.min(100, ((pts + maxAbs) / (2 * maxAbs)) * 100));

  const barLeft = toPct(Math.min(lowPts, highPts));
  const barRight = toPct(Math.max(lowPts, highPts));
  const barWidth = Math.max(2, barRight - barLeft);
  const zeroPos = toPct(0);
  const marginPos = marginPts !== null ? toPct(-marginPts) : null;

  return (
    <div data-testid="measurement-interval-chart" className="space-y-2 min-w-0">
      <div className="text-xs font-medium text-muted-foreground">Change in pass rate, candidate minus current</div>

      {/* Endpoint labels above bar */}
      <div className="relative h-5 text-xs font-mono font-medium text-foreground tabular-nums">
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${barLeft}%` }}>
          {formatPtsLabel(lowPts)}
        </span>
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${barRight}%` }}>
          {formatPtsLabel(highPts)}
        </span>
      </div>

      {/* Track with safety margin tick, zero tick, and interval bar */}
      <div className="relative h-7 rounded-md border border-rule bg-muted/40 overflow-hidden">
        {marginPos !== null && (
          <div
            aria-hidden="true"
            className="absolute inset-y-0 border-l-2 border-dashed border-destructive"
            style={{ left: `${marginPos}%` }}
          />
        )}
        <div aria-hidden="true" className="absolute inset-y-0 w-px bg-foreground" style={{ left: `${zeroPos}%` }} />
        <div
          aria-label={`95% confidence interval ${formatPtsLabel(lowPts)} to ${formatPtsLabel(highPts)} points`}
          className="absolute top-1.5 bottom-1.5 rounded-full bg-primary"
          style={{ left: `${barLeft}%`, width: `${barWidth}%` }}
        />
      </div>

      {/* Axis ticks below track */}
      <div className="relative h-5 text-xs font-mono text-muted-foreground tabular-nums">
        <span className="absolute left-0">-{maxAbs}</span>
        {marginPos !== null && marginPts !== null && (
          <span
            className="absolute -translate-x-1/2 whitespace-nowrap text-destructive font-sans font-medium"
            style={{ left: `${marginPos}%` }}
          >
            -{Math.round(marginPts)} margin
          </span>
        )}
        <span className="absolute -translate-x-1/2 text-foreground" style={{ left: `${zeroPos}%` }}>
          0
        </span>
        <span className="absolute right-0">+{maxAbs}</span>
      </div>
    </div>
  );
}

/**
 * Kit §9.4 Measurement detail view (`board-evals-measurement.png`):
 * - `< All measurements` back button, plain title, Measure again (outline) + Propose this change (navy).
 * - Verdict card: chips + plain sentence + paragraph on left; 95% interval range bar on right.
 * - Three-stat strip (Tasks run, Valid trials, Excluded trials).
 * - Real gate reasons, latency, list cost, and report-only metrics.
 */
export function MeasurementDetailView({
  row,
  measurementGroup = null,
  reviewStatus = null,
  reviewQueuesHref = null,
  mlflowRunHref = null,
  integrityFlags = null,
  resolveIntegrityFlagHref,
  latency,
  metrics = [],
  metricCis = [],
  pilotTaskRates = [],
  studyRunOptions = [],
  onSelectStudyRun,
  referenceRow = null,
  referenceLatency = null,
  referenceMetrics = [],
  measurementArms,
  runTaskRates = [],
  referenceTaskRates = [],
  passingPendingIntegrityCount = null,
  asOf = null,
  refreshing = false,
  promotable,
  canMeasureAgain,
  rejudgeState = null,
  onBack,
  onMeasureAgain,
  onProposeChange,
  onRejudge,
}: MeasurementDetailViewProps) {
  const v = gateVerdict(row);
  const reasons = reasonLines(row.reasons);
  const suiteLabel = (row.suite ?? '').replace(/^suites\//, '') || 'default suite';
  const modelLabel = shortModel(row.model);
  const ciLow = n(row.ci_low);
  const ciHigh = n(row.ci_high);
  const margin = n(row.card_margin);
  const legacyWeighted = isLegacyWeightedBasis(row.pass_at_1_basis);
  const deltaPtsLabel = formatSignedPtsDelta(row.delta);

  const title = row.variant ? `${modelLabel} (${row.variant}) on ${suiteLabel}` : `${modelLabel} on ${suiteLabel}`;

  const groupLead = measurementGroup ? buildGroupLeadSummary(measurementGroup) : null;
  const fallbackGroupId =
    !groupLead && row.measurement_group?.trim() ? escapeInvisibleChars(row.measurement_group.trim()) : null;
  const childRole =
    measurementGroup?.children.find((c) => c.runId === row.run_id)?.role ??
    (row.suite_role?.trim() ? row.suite_role.trim() : null);
  const isPilotRun = isShakedownVariant(row.variant);
  const pilotReadout = isPilotRun
    ? summarizePilotTaskReadout(pilotTaskRates, {
        selectedRunId: row.run_id,
        comparisonId: row.card_comparison ?? null,
      })
    : null;
  const canPropose = !isPilotRun && promotable && (!measurementGroup || measurementGroup.canApprove);

  const suppressReplayOnly = shouldSuppressReplayEffectFigure(row.card_mcp_replay, row.card_incomplete_kinds);
  const fallbackNotice = formatFallbackCardNotice(row.card_fallback, row.card_incomplete_kinds);
  const invalidAttemptsNotice = formatInvalidAttemptsNotice(row.card_tested);
  const suppressedEffectText = getSuppressedReplayEffectFigureText(
    row.card_mcp_replay,
    row.card_incomplete_kinds,
    v.rung
  );
  const suppressEffect = suppressedEffectText !== null;
  const plannedTrialsSummary = formatCardTestedReadable(row.card_tested) ?? extractPlannedTrialsSummary(reasons);
  const headline = verdictHeadline(v.rung);
  const pendingFlagCount =
    integrityFlags?.status === 'ready'
      ? integrityFlags.rows.filter((f) => {
          const raw = f.answered;
          return (
            raw !== true &&
            raw !== 1 &&
            String(raw ?? '')
              .trim()
              .toLowerCase() !== 'true'
          );
        }).length
      : null;
  const incompleteResolution = resolveIncompleteReason({
    rung: v.rung,
    verdict: row.verdict,
    card_incomplete_kinds: row.card_incomplete_kinds,
    card_review_provenance: row.card_review_provenance,
    card_mcp_replay: row.card_mcp_replay,
    card_tested: row.card_tested,
    reasons: row.reasons,
    valid_trials: row.valid_trials,
    excluded_trials: row.excluded_trials,
    pendingIntegrityCount: pendingFlagCount,
  });
  const explanation = buildVerdictExplanation({
    rung: v.rung,
    ciLowPts: suppressEffect || ciLow === null ? null : ciLow * 100,
    ciHighPts: suppressEffect || ciHigh === null ? null : ciHigh * 100,
    marginPts: margin !== null ? margin * 100 : null,
    reasons,
  });

  const stableBrokenCount = Array.isArray(row.stable_tasks_broken)
    ? row.stable_tasks_broken.length
    : typeof row.stable_tasks_broken === 'number' && Number.isFinite(row.stable_tasks_broken)
      ? row.stable_tasks_broken
      : 0;

  // Fable R1 derived summaries (reading gate labels when present, else falling back descriptively to harbor_trials aggregates).
  const hasTwoArms = Boolean(referenceRow && referenceRow.run_id !== row.run_id);
  const refArmLabel = referenceRow?.variant?.trim() || referenceRow?.card_arm?.trim() || 'raw model';
  const candArmLabel = row.variant?.trim() || row.card_arm?.trim() || shortModel(row.model);
  const candPassHatK = computePassHatK(runTaskRates);
  const refPassHatK = computePassHatK(referenceTaskRates);
  const taskComp = computeTaskComparison(referenceTaskRates, runTaskRates);
  const gateTaskMovement = parseTaskMovementLabel(row.card_task_movement, suppressEffect);
  const taskMovement = gateTaskMovement ?? (hasTwoArms ? taskComp.movement : null);
  const passingPendingNote = formatPassingPendingIntegrityNote(passingPendingIntegrityCount);
  const hasR1ExtendedTelemetry =
    Boolean(hasTwoArms) ||
    runTaskRates.length > 0 ||
    referenceTaskRates.length > 0 ||
    n(latency?.agent_p50_sec) !== null ||
    n(latency?.avg_total_tokens) !== null ||
    n(latency?.avg_agent_steps) !== null ||
    (n(latency?.command_calls_sum) ?? 0) > 0 ||
    (n(latency?.tool_calls_sum) ?? 0) > 0 ||
    Boolean(row.card_total_tokens_per_trial) ||
    Boolean(row.card_tool_calls_per_trial);
  const candCostBasis = parseCostBasis(row);
  const whatElse = hasR1ExtendedTelemetry
    ? buildWhatElseChangedSections({
        refLabel: refArmLabel,
        candLabel: candArmLabel,
        comparisonWithheld: suppressEffect,
        refMetrics: referenceMetrics,
        candMetrics: metrics,
        refTelemetry: referenceLatency,
        candTelemetry: latency ?? null,
        refPassHatK,
        candPassHatK,
        refCardTotalTokens: referenceRow?.card_total_tokens_per_trial,
        candCardTotalTokens: row.card_total_tokens_per_trial,
        refCardToolCalls: referenceRow?.card_tool_calls_per_trial,
        candCardToolCalls: row.card_tool_calls_per_trial,
        refCostPerPass: referenceRow?.est_list_cost_per_success,
        candCostPerPass: row.est_list_cost_per_success,
        refCostBasis: referenceRow,
        candCostBasis: row,
      })
    : null;
  const reliabilityInfo = buildReliabilityIntegritySentence({
    excludedTrials: row.excluded_trials,
    cardReviewProvenance: row.card_review_provenance,
    hasFallback: Boolean(fallbackNotice),
    passingPendingIntegrityCount,
  });
  const canRejudge = v.rung === 'incomplete' && Boolean(onRejudge) && parseDatabricksEvalRunId(row.run_id) !== null;
  const rejudgeBusy =
    rejudgeState?.phase === 'submitting' || rejudgeState?.phase === 'running' || rejudgeState?.phase === 'refreshing';

  return (
    <div className="min-w-0 max-w-full space-y-5" data-testid="measurement-detail-view">
      <div>
        <button
          type="button"
          onClick={onBack}
          data-testid="measurement-detail-back"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>All measurements</span>
        </button>
      </div>

      {/* Header: plain title + Measure again (outline) + Propose this change (navy) */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2 className="text-xl font-semibold tracking-tight text-foreground break-words">{title}</h2>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>
              Harness <span className="font-medium text-foreground">{row.harness ?? '—'}</span>
            </span>
            <span>
              Run <span className="font-mono text-foreground">{row.run_id}</span>
            </span>
            {mlflowRunHref && (
              <span data-testid="measurement-detail-mlflow-link">
                <ExternalLink href={mlflowRunHref}>{MLFLOW_RUN_LINK_LABEL}</ExternalLink>
              </span>
            )}
            {row.gated_at && <span title={utc(row.gated_at)}>Gated {ago(row.gated_at)}</span>}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {onSelectStudyRun && studyRunOptions.length >= 2 && (
            <StudyRunSwitcher options={studyRunOptions} onSelectRun={onSelectStudyRun} />
          )}
          {canRejudge && onRejudge && (
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={rejudgeBusy}
              data-testid="measurement-detail-rejudge"
              onClick={onRejudge}
            >
              <RefreshCw className={`size-3.5 mr-1.5 ${rejudgeBusy ? 'animate-spin' : ''}`} aria-hidden="true" />
              {rejudgeBusy ? 'Re-judging…' : 'Re-judge'}
            </Button>
          )}
          {canMeasureAgain && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="measurement-detail-measure-again"
              onClick={onMeasureAgain}
            >
              <FlaskConical className="size-3.5 mr-1.5" aria-hidden="true" />
              Measure again
            </Button>
          )}
          {canPropose && (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="measurement-detail-propose"
              onClick={onProposeChange}
            >
              <Award className="size-3.5 mr-1.5" aria-hidden="true" />
              Propose this change
            </Button>
          )}
        </div>
      </div>

      {/* Re-judge status banner */}
      {rejudgeState && (
        <div
          data-testid="measurement-detail-rejudge-status"
          className={
            rejudgeState.phase === 'error'
              ? 'rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-foreground space-y-1'
              : rejudgeState.phase === 'succeeded'
                ? 'rounded-lg border border-success-line bg-success-subtle px-4 py-3 text-xs text-foreground space-y-1'
                : 'rounded-lg border border-border bg-muted/35 px-4 py-3 text-xs text-foreground space-y-1'
          }
        >
          {rejudgeState.phase === 'submitting' && (
            <p className="font-medium">Starting gate-only repair for {row.run_id}…</p>
          )}
          {rejudgeState.phase === 'running' && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">
                Re-judging gate task{rejudgeState.statusLabel ? ` (${rejudgeState.statusLabel})` : ''}…
              </span>
              {rejudgeState.runPageUrl && <ExternalLink href={rejudgeState.runPageUrl}>View Job run</ExternalLink>}
            </div>
          )}
          {rejudgeState.phase === 'refreshing' && (
            <p className="font-medium">Gate task finished — loading updated verdict…</p>
          )}
          {rejudgeState.phase === 'succeeded' && (
            <p className="font-medium" data-testid="measurement-detail-rejudge-verdict">
              Re-judged: new verdict is {rejudgeState.newVerdictLabel ?? v.label}.
            </p>
          )}
          {rejudgeState.phase === 'error' && (
            <>
              <p className="font-medium text-destructive">{rejudgeState.error ?? 'Re-judge failed.'}</p>
              {rejudgeState.nextAction && <p className="text-muted-foreground">{rejudgeState.nextAction}</p>}
            </>
          )}
        </div>
      )}

      {/* Verdict & interval figure card */}
      <section className="rounded-xl border border-border bg-card p-5 space-y-4">
        {groupLead ? (
          <div
            data-testid="measurement-detail-group-status"
            className="flex flex-wrap items-center gap-2.5 border-b border-rule pb-3"
          >
            <StatusBadge tone={groupLead.tone} icon={isNonVerdictRung(measurementGroup?.status) ? 'clock' : 'default'}>
              {groupLead.statusLabel}
            </StatusBadge>
            <p className="text-sm font-semibold text-foreground break-words">{groupLead.headline}</p>
          </div>
        ) : fallbackGroupId ? (
          <div
            data-testid="measurement-detail-group-status"
            className="flex flex-wrap items-center gap-2.5 border-b border-rule pb-3"
          >
            <StatusBadge tone="neutral">Group member</StatusBadge>
            <p className="text-sm font-semibold text-foreground break-words">
              Part of {fallbackGroupId}: group status not loaded yet.
            </p>
          </div>
        ) : null}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
          <div className="lg:col-span-6 space-y-2.5 min-w-0">
            {(groupLead || fallbackGroupId) && (
              <div className="text-xs font-medium text-muted-foreground" data-testid="measurement-detail-child-label">
                Child suite verdict{childRole ? ` (${childRole} suite)` : ''}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone={v.tone} icon={v.isVerdict ? 'default' : 'clock'}>
                {v.label}
              </StatusBadge>
              {isPilotRun && (
                <Badge variant="outline" className="text-xs" data-testid="measurement-detail-pilot-badge">
                  Pilot (discarded)
                </Badge>
              )}
              <IntegrityReviewIncompleteBadge cardIncompleteKinds={row.card_incomplete_kinds} rung={v.rung} />
              <BaselineIncompleteBadge cardIncompleteKinds={row.card_incomplete_kinds} rung={v.rung} />
              <McpReplayIncompleteBadge
                cardMcpReplay={row.card_mcp_replay}
                cardIncompleteKinds={row.card_incomplete_kinds}
                rung={v.rung}
              />
              {v.rung === 'safe' && (
                <Badge variant="outline" className="text-xs">
                  Not a proven gain
                </Badge>
              )}
              {!suppressEffect && v.costsMore && <StatusBadge tone="warn">Costs more</StatusBadge>}
              {fallbackNotice && <StatusBadge tone={fallbackNotice.tone}>{fallbackNotice.badge}</StatusBadge>}
              {invalidAttemptsNotice?.flagged && <StatusBadge tone="warn">{invalidAttemptsNotice.badge}</StatusBadge>}
            </div>
            {row.card_review_provenance && (
              <div>
                <ReviewProvenancePill provenance={row.card_review_provenance} />
              </div>
            )}
            {(() => {
              const parsed = parseFaithfulnessLabel(row.card_faithfulness);
              if (!parsed.valid) return null;
              if (parsed.unavailableReason) {
                return (
                  <div
                    data-testid="measurement-detail-faithfulness"
                    className="space-y-1 text-xs text-muted-foreground"
                  >
                    <p className="leading-relaxed">{formatFaithfulnessUnavailableLine(parsed.unavailableReason)}</p>
                  </div>
                );
              }
              if (parsed.setups.length === 0) return null;
              return (
                <div data-testid="measurement-detail-faithfulness" className="space-y-1 text-xs text-muted-foreground">
                  {parsed.setups.map((s) => (
                    <p key={s.setup} className="leading-relaxed">
                      <span className="font-medium text-foreground">{escapeInvisibleChars(s.setup)}:</span>{' '}
                      {formatFaithfulnessSetupLine(s)}
                    </p>
                  ))}
                </div>
              );
            })()}
            {reviewStatus && reviewStatus.isReviewer && reviewStatus.needsMoreAnswers > 0 && (
              <div
                data-testid="measurement-detail-review-prompt"
                className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
              >
                <span>
                  Grader agreement: needs {count(reviewStatus.needsMoreAnswers)} more{' '}
                  {reviewStatus.needsMoreAnswers === 1 ? 'answer' : 'answers'}
                </span>
                <Link
                  to={`/review?queue=${encodeURIComponent(reviewStatus.queue)}`}
                  className="font-medium text-link underline-offset-4 hover:underline"
                >
                  Open faithfulness review
                </Link>
              </div>
            )}
            {reviewStatus?.unsureRate &&
              reviewStatus.unsureRate.total > 0 &&
              reviewStatus.unsureRate.unsure / reviewStatus.unsureRate.total > UNSURE_CAUTION_THRESHOLD && (
                <div
                  data-testid="measurement-detail-unsure-caution"
                  className="rounded-md border border-warning-line bg-warning-subtle px-3 py-1.5 text-xs text-foreground"
                >
                  Reviewers were unsure on {count(reviewStatus.unsureRate.unsure)} of{' '}
                  {count(reviewStatus.unsureRate.total)}: the requests may be too vague to judge
                </div>
              )}
            <IntegrityReviewIncompleteCallout
              cardIncompleteKinds={row.card_incomplete_kinds}
              rung={v.rung}
              reviewQueuesHref={reviewQueuesHref}
            />
            <IntegrityRunFlagsPanel
              state={integrityFlags}
              showWhenEmpty={resolveIntegrityReviewIncomplete(row.card_incomplete_kinds, v.rung) !== null}
              resolveItemHref={
                resolveIntegrityFlagHref ??
                (reviewQueuesHref ? () => ({ href: reviewQueuesHref, isExactItem: false }) : undefined)
              }
            />
            <BaselineIncompleteCallout cardIncompleteKinds={row.card_incomplete_kinds} rung={v.rung} />
            {fallbackNotice && (
              <div
                data-testid="measurement-detail-fallback-callout"
                className={
                  fallbackNotice.tone === 'bad'
                    ? 'rounded-md border border-destructive/40 bg-destructive/5 px-3 py-1.5 text-xs text-foreground'
                    : 'rounded-md border border-warning-line bg-warning-subtle px-3 py-1.5 text-xs text-foreground'
                }
              >
                {fallbackNotice.summary}
              </div>
            )}
            {invalidAttemptsNotice && (
              <div
                data-testid="measurement-detail-invalid-attempts-callout"
                className={
                  invalidAttemptsNotice.flagged
                    ? 'rounded-md border border-warning-line bg-warning-subtle px-3 py-1.5 text-xs text-foreground'
                    : 'rounded-md border border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground'
                }
              >
                {invalidAttemptsNotice.summary}
              </div>
            )}
            <McpReplayPanel
              cardMcpReplay={row.card_mcp_replay}
              cardIncompleteKinds={row.card_incomplete_kinds}
              rung={v.rung}
              verdictLabel={v.label}
            />
            <h3 className="text-lg font-semibold leading-snug text-foreground">{headline}</h3>
            {incompleteResolution && (
              <div
                data-testid="incomplete-next-step"
                data-incomplete-kind={incompleteResolution.kind}
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground space-y-1"
              >
                <p className="leading-relaxed">
                  <span className="font-semibold">Next step:</span> {incompleteResolution.nextStep}
                </p>
                {incompleteResolution.action.kind === 'review_queue' && reviewQueuesHref && (
                  <div>
                    <ExternalLink href={reviewQueuesHref}>{incompleteResolution.action.label}</ExternalLink>
                  </div>
                )}
              </div>
            )}
            {!suppressReplayOnly && (
              <p className="text-xs leading-relaxed text-muted-foreground break-words">{explanation}</p>
            )}
            {passingPendingNote && (
              <p data-testid="detail-passing-pending-integrity" className="text-xs font-medium text-warning-foreground">
                {passingPendingNote}
              </p>
            )}
          </div>

          <div className="lg:col-span-6 min-w-0">
            {suppressedEffectText !== null ? (
              <div
                data-testid="measurement-interval-suppressed"
                className="rounded-lg border border-border bg-muted/30 p-5 text-xs text-muted-foreground"
              >
                {suppressedEffectText}
              </div>
            ) : (
              <MeasurementIntervalFigure ciLow={ciLow} ciHigh={ciHigh} margin={margin} />
            )}
          </div>
        </div>

        {!suppressReplayOnly && (
          <PassHatKAndMovementStrip
            candPassHatK={candPassHatK}
            refPassHatK={refPassHatK}
            refLabel={refArmLabel}
            movement={taskMovement}
            comparisonWithheld={suppressEffect}
          />
        )}

        <AttemptsExplainerBlock
          testId="measurement-detail-attempts-explainer"
          input={{
            tasks: row.tasks,
            validTrials: row.valid_trials,
            basePassRate: row.baseline_pass_at_1 ?? row.pass_at_1,
            measuredCiLow: ciLow,
            measuredCiHigh: ciHigh,
            measuredMde: row.mde,
            margin,
            cardInformativeTasks: row.card_informative_tasks,
            reasons: row.reasons,
            suppressMeasuredEffect: suppressEffect,
          }}
        />
      </section>

      {/* Three-stat strip */}
      <KitStatStrip>
        <KitStat
          label="Tasks run"
          value={row.tasks !== null && row.tasks !== undefined ? count(row.tasks) : undefined}
          unknown={row.tasks === null || row.tasks === undefined}
          comparison={stableBrokenCount > 0 ? `${count(stableBrokenCount)} stable broken` : undefined}
          tone={stableBrokenCount > 0 ? 'bad' : 'neutral'}
        />
        <KitStat
          label="Valid trials"
          value={count(row.valid_trials)}
          comparison={
            suppressEffect
              ? (plannedTrialsSummary ?? undefined)
              : legacyWeighted
                ? row.delta !== null
                  ? `pass@1 ${pct(row.pass_at_1)} (${LEGACY_WEIGHTED_BASIS_LABEL}); Delta ${formatSignedPtsOneDecimal(row.delta)} (per-task mean)`
                  : row.pass_at_1 !== null
                    ? `pass@1 ${pct(row.pass_at_1)} (${LEGACY_WEIGHTED_BASIS_LABEL})`
                    : undefined
                : row.pass_at_1 !== null
                  ? deltaPtsLabel !== null
                    ? `pass@1 ${pct(row.pass_at_1)}, ${deltaPtsLabel} vs baseline`
                    : `pass@1 ${pct(row.pass_at_1)}`
                  : undefined
          }
        />
        <KitStat
          label="Excluded trials"
          value={count(row.excluded_trials)}
          tone={(row.excluded_trials ?? 0) > 0 ? 'warn' : 'neutral'}
          comparison={
            suppressEffect
              ? (suppressedEffectText ?? undefined)
              : candCostBasis.summary && row.est_list_cost_per_success !== null
                ? `Cost / pass: ${costPerPass(row.est_list_cost_per_success)} (${candCostBasis.summary})`
                : `Est. list cost / pass: ${costPerPass(row.est_list_cost_per_success)}`
          }
        />
      </KitStatStrip>

      {/* Fable R1: What else changed (Checks -> Efficiency -> Behavior + single Reliability sentence) & Tasks with a different result */}
      {whatElse && !suppressReplayOnly && (
        <WhatElseChangedCard
          refLabel={refArmLabel}
          candLabel={candArmLabel}
          hasTwoArms={hasTwoArms}
          checks={whatElse.checks}
          efficiency={whatElse.efficiency}
          behavior={whatElse.behavior}
          reliabilitySentence={reliabilityInfo.sentence}
          reliabilityClean={reliabilityInfo.isClean}
          reviewQueuesHref={reviewQueuesHref}
          comparisonWithheld={suppressEffect}
        />
      )}

      {!suppressReplayOnly &&
        (() => {
          const matrixArms: readonly ChecksMatrixArmInput[] =
            measurementArms && measurementArms.length > 0
              ? measurementArms
              : hasTwoArms && referenceRow
                ? [
                    { runId: referenceRow.run_id, label: refArmLabel, isReference: true, metrics: referenceMetrics },
                    { runId: row.run_id, label: candArmLabel, isReference: false, metrics },
                  ]
                : [];
          return matrixArms.length >= 2 ? (
            <ChecksByArmMatrix
              id="checks"
              arms={matrixArms}
              comparisonWithheld={suppressEffect}
              metricCis={metricCis}
              asOf={asOf}
              refreshing={refreshing}
            />
          ) : null;
        })()}

      {!suppressReplayOnly && taskComp.allTasks.length > 0 && (
        <TasksDifferentResultCard
          refLabel={refArmLabel}
          candLabel={candArmLabel}
          allTasks={taskComp.allTasks}
          differentTasks={taskComp.differentTasks}
          comparisonWithheld={suppressEffect}
          mlflowRunHref={mlflowRunHref}
        />
      )}

      {/* Post-pilot per-task readout (discarded shakedown runs only; advisory only, zero auto-drop) */}
      {isPilotRun && pilotReadout && (
        <section data-testid="pilot-task-readout" className="rounded-xl border border-border bg-card p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-3">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">Pilot per-task readout (discarded)</h3>
              <p className="text-xs text-muted-foreground" data-testid="pilot-no-auto-drop-note">
                {PILOT_NO_AUTO_DROP_NOTE} Discarded shakedown runs are excluded from rolling and accepted baselines.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {pilotReadout.acedCount > 0 && (
                <StatusBadge tone="warn">{count(pilotReadout.acedCount)} aced by every arm</StatusBadge>
              )}
              {pilotReadout.failedCount > 0 && (
                <StatusBadge tone="warn">{count(pilotReadout.failedCount)} failed by every arm</StatusBadge>
              )}
            </div>
          </div>

          {pilotReadout.tasks.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="pilot-task-readout-empty">
              No valid per-task pilot trials recorded yet.
            </p>
          ) : (
            <div className="w-full overflow-x-auto">
              <table className="w-full border-collapse text-xs" data-testid="pilot-task-readout-table">
                <thead>
                  <tr className="border-b border-rule bg-muted/35 text-left text-muted-foreground">
                    <th className="px-3 py-2 font-medium">Task</th>
                    {pilotReadout.arms.map((arm) => (
                      <th key={arm} className="px-3 py-2 text-right font-mono font-medium whitespace-nowrap">
                        {escapeInvisibleChars(arm)}
                      </th>
                    ))}
                    <th className="px-3 py-2 font-medium whitespace-nowrap">Advisory</th>
                  </tr>
                </thead>
                <tbody>
                  {pilotReadout.tasks.map((task) => (
                    <tr
                      key={task.taskName}
                      data-testid={`pilot-task-row-${task.taskName}`}
                      className="border-b border-border/60 last:border-b-0"
                    >
                      <td className="px-3 py-2 font-mono text-foreground break-all">
                        {escapeInvisibleChars(task.taskName)}
                      </td>
                      {pilotReadout.arms.map((arm) => {
                        const stat = task.byArm[arm];
                        return (
                          <td
                            key={arm}
                            className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap text-foreground"
                          >
                            {stat && stat.passRate !== null
                              ? `${pct(stat.passRate)} (${stat.passCount}/${stat.trialCount})`
                              : '—'}
                          </td>
                        );
                      })}
                      <td className="px-3 py-2 whitespace-nowrap">
                        {task.flagLabel ? (
                          <StatusBadge tone="warn">{task.flagLabel}</StatusBadge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Real latency, custom metrics, and gate reasons */}
      <section className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-3">
          <h3 className="text-sm font-semibold text-foreground">Measurement details</h3>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>
              Latency (p50 / p95):{' '}
              <span className="font-mono text-foreground">
                {latency ? `${durationSec(latency.p50_sec)} / ${durationSec(latency.p95_sec)}` : '—'}
              </span>
            </span>
            <span
              data-testid="measurement-detail-cost-basis"
              title={suppressEffect ? (suppressedEffectText ?? undefined) : (candCostBasis.tooltip ?? undefined)}
            >
              {candCostBasis.kind === 'legacy' ? 'List cost / solved task: ' : 'Cost / solved task: '}
              <span className="font-mono text-foreground">
                {suppressEffect ? '—' : costPerPass(row.est_list_cost_per_success)}
              </span>
              {!suppressEffect && row.est_list_cost_per_success !== null && candCostBasis.summary && (
                <span className="ml-1 text-muted-foreground">({candCostBasis.summary})</span>
              )}
            </span>
          </div>
        </div>

        {!suppressEffect && metricCis.length > 0 ? (
          <div data-testid="measurement-detail-metric-cis" className="space-y-2">
            <div className="text-xs font-medium text-foreground">Custom metrics — paired 95% CIs (report-only)</div>
            <ul className="divide-y divide-rule rounded-lg border border-border/80 bg-muted/20">
              {metricCis.map((mc) => {
                const summary = formatMetricCiSummary(mc);
                return (
                  <li
                    key={mc.metric_name}
                    data-testid={`measurement-metric-ci-${mc.metric_name}`}
                    className="flex flex-wrap items-start justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-medium text-foreground">
                          metric.{escapeInvisibleChars(mc.metric_name)}
                        </span>
                        {summary.kindBadge && (
                          <span title={summary.kindBadgeTooltip ?? undefined}>
                            <Badge variant="outline" className="text-[10.5px]">
                              {summary.kindBadge}
                            </Badge>
                          </span>
                        )}
                        {summary.directionHint && (
                          <span className="text-[11px] text-muted-foreground">{summary.directionHint}</span>
                        )}
                        {summary.provenanceNote && (
                          <span
                            data-testid="measurement-metric-provenance"
                            className="text-[11px] text-warning-foreground"
                          >
                            {summary.provenanceNote}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {summary.sampleText} · {summary.multiplicityNote}
                      </div>
                    </div>
                    <div className="shrink-0 text-right space-y-0.5 tabular-nums">
                      {summary.beforeAfterText && (
                        <div className="font-medium text-foreground">{summary.beforeAfterText}</div>
                      )}
                      <div className={`font-mono text-[11px] ${metricToneClass(summary.tone)}`}>
                        {summary.effectText}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : (
          !suppressEffect &&
          metrics.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-foreground">Custom metrics (report-only)</div>
              <div className="flex flex-wrap gap-2">
                {metrics.map((m) => (
                  <Badge key={m.metric_name} variant="outline" className="font-mono text-xs">
                    metric.{m.metric_name}: {pct(m.avg_score)} (n={m.trial_count})
                  </Badge>
                ))}
              </div>
            </div>
          )
        )}

        {reasons.length > 0 || (!suppressEffect && v.costsMore) ? (
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-foreground">Gate notes</div>
            <ul className="list-disc pl-5 space-y-1 text-xs text-muted-foreground">
              {reasons.map((line) => (
                <li key={line} className="break-words">
                  {line}
                </li>
              ))}
              {!suppressEffect && v.costsMore && <li className="break-words">{v.costsMore}</li>}
            </ul>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">No additional gate warnings or notes recorded for this run.</p>
        )}

        <div
          data-testid="measurement-detail-source-footer"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-3 text-xs text-muted-foreground"
        >
          <span className="truncate">Source: cap_evals.harbor_gate_results, cap_evals.harbor_trials</span>
          <SwrBadge asOf={asOf} refreshing={refreshing} />
        </div>
      </section>
    </div>
  );
}
