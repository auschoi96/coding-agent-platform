import { useState } from 'react';
import { Link } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { ArrowLeft, Award, FlaskConical, RefreshCw } from 'lucide-react';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { VersionComparison } from './VersionComparison';
import {
  PassHatKAndMovementStrip,
  StudyRunSwitcher,
  type StudyRunSwitchOption,
} from '@/components/MeasurementR1Sections';
import {
  ArmResultsTable,
  MeasurementRiskBanner,
  MeasurementSidePanel,
  MeasurementUnifiedSectionsCard,
  MethodInfoPopover,
  RunFactsRail,
  VerdictChipPopover,
  type MeasurementSidePanelState,
} from '@/components/MeasurementP2Sections';
import { ExternalLink, StatusBadge } from '@/components/ui';
import { McpReplayIncompleteBadge, McpReplayPanel } from '@/components/McpReplayPanel';
import {
  BaselineIncompleteBadge,
  BaselineIncompleteCallout,
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  ReviewProvenancePill,
} from '@/components/Wp38AuditPanels';
import {
  hasReviewAnswerChangedAfterGating,
  resolveIntegrityReviewIncomplete,
  resolveRejudgeVisibility,
  scopeIntegrityFlagsForArm,
  summarizeLiveIntegrityFlags,
  type IntegrityRunFlagRow,
  type IntegrityRunFlagsState,
} from '@/lib/wp38-display';
import {
  ago,
  costPerPass,
  count,
  durationSec,
  escapeInvisibleChars,
  formatHarnessDisplayName,
  gateVerdict,
  isNonVerdictRung,
  n,
  pct,
  reasonLines,
  utc,
  type Tone,
} from '@/lib/format';
import { resolveIncompleteReason } from '@/lib/verdict-reasons';
import { ConfigPopover } from '@/components/ConfigPopover';
import { parseCostBasis } from '@/lib/cost-basis';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import {
  formatBehaviorHackBannerText,
  formatPassingPendingIntegrityNote,
  isSandboxVoidRow,
  parseBehaviorHackCount,
  parseQuarantinedTasksLabel,
} from '@/lib/evals-study';
import {
  buildMultiArmWhatElseChanged,
  buildReliabilityIntegritySentence,
  buildWhatWereTestingLine,
  cleanSuiteDisplayName,
  computePassHatK,
  computeTaskComparison,
  formatMeasurementTitle,
  formatPlainArmName,
  parseConfirmedHackCount,
  parseTaskMovementLabel,
  type ArmTelemetryRow,
  type MultiArmInput,
  type RunTaskRateRow,
} from '@/lib/measurement-r1';
import {
  buildArmResultRows,
  buildHarnessMetricsForVerdict,
  buildMeasurementRiskBanner,
  buildPerArmIntegrityRows,
  buildRunFactsRail,
  buildSuiteMetricsGroups,
  getArmIntegrityFlags,
  type P2ArmRowSource,
} from '@/lib/measurement-p2';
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
import type { ConfigVersionRow } from '../../../shared/evals-config-version';
import { formatResultsAsOfHHMM } from '@/lib/rejudge-freshness';

export interface RejudgeUiState {
  phase: 'submitting' | 'running' | 'refreshing' | 'succeeded' | 'error';
  databricksRunId?: number;
  repairId?: number | null;
  runPageUrl?: string | null;
  statusLabel?: string;
  newVerdictLabel?: string | null;
  freshFetchFailed?: boolean;
  fetchedAt?: string | null;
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
  card_hack_class?: string | null;
  card_behavior_hack_count?: string | null;
  card_quarantined_tasks?: string | null;
  card_quarantined_task_count?: string | null;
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
  pre_registered_claim?: string | null;
}

export interface MeasurementDetailArmEntry {
  runId: string;
  row?: MeasurementDetailRow | null;
  label?: string;
  isReference: boolean;
  metrics: ReadonlyArray<{ metric_name: string; avg_score: number; trial_count: number }>;
  metricEvidence?: readonly GateMetricCiRow[];
  metricState?: 'loading' | 'error' | 'limited' | 'ready' | 'legacy';
  telemetry?: ArmTelemetryRow | null;
  taskRates?: readonly RunTaskRateRow[];
  pendingPassingTrials?: number;
  versionTasks?: readonly (RunTaskRateRow & {
    task_checksum: string | null;
    suite_digest: string | null;
    is_quarantined: boolean;
    is_withheld: boolean;
    is_sandbox_void: boolean;
  })[];
  descriptiveSuppressed?: boolean;
  comparisonWithheld?: boolean;
  configVersionName?: string | null;
  configFingerprint?: string | null;
}

export interface MeasurementDetailViewProps {
  row: MeasurementDetailRow;
  configVersionName?: string | null;
  referenceConfigVersionName?: string | null;
  configByRunId?: ReadonlyMap<string, ConfigVersionRow>;
  onFilterByConfig?: (config: ConfigVersionRow) => void;
  measurementGroup?: MeasurementGroupSummary | null;
  reviewStatus?: ReviewSummaryResponse | null;
  reviewQueuesHref?: string | null;
  mlflowRunHref?: string | null;
  jobRunHref?: string | null;
  integrityFlags?: IntegrityRunFlagsState | null;
  onSelectArm?: (runId: string) => void;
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
  /** All arms in this measurement (2 or 3+ arms) merged into "What else changed". */
  measurementArms?: readonly MeasurementDetailArmEntry[];
  /** Optional map of gateway service shortName -> plain model name from live `/api/cc/parts`. */
  modelDisplayByService?: ReadonlyMap<string, string>;
  /** Optional set of known lowercase skill names from `/api/cc/parts` for plain arm display. */
  knownSkills?: ReadonlySet<string>;
  /** Aggregate per-task pass rates for this run and its reference arm (pass^k, task movement, different-result table). */
  runTaskRates?: readonly RunTaskRateRow[];
  referenceTaskRates?: readonly RunTaskRateRow[];
  taskEvidenceNote?: string;
  /** Count of passing trials in this run awaiting integrity review (Austin R3 narrow owner rule #3). */
  passingPendingIntegrityCount?: number | null;
  asOf?: string | null;
  refreshing?: boolean;
  resultsAsOfMs?: number | null;
  refreshingResults?: boolean;
  refreshCooldownActive?: boolean;
  onRefreshResults?: () => void;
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
      return 'Within the agreed quality margin. Improvement remains unproven.';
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

/**
 * 95% confidence interval range bar.
 * Places the `-margin` label on a dedicated sub-row below the axis ticks so it
 * NEVER overlaps the `0` tick (e.g. when maxAbs = 100 and margin = 10 -> 45% vs 50%).
 */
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

  // Keep endpoint labels inside [4%, 96%] so wide intervals (e.g. +100) never clip on the right edge.
  const lowLabelLeft = Math.max(4, Math.min(92, barLeft));
  const highLabelLeft = Math.max(lowLabelLeft + 8, Math.min(96, barRight));

  return (
    <div data-testid="measurement-interval-chart" className="space-y-1.5 min-w-0">
      <div className="text-xs font-medium text-muted-foreground">Change in pass rate, candidate minus current</div>

      {/* Endpoint labels above bar */}
      <div className="relative h-5 text-xs font-medium text-foreground tabular-nums">
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${lowLabelLeft}%` }}>
          {formatPtsLabel(lowPts)}
        </span>
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${highLabelLeft}%` }}>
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

      {/* Axis ticks below track (numeric ticks on row 1, margin callout on dedicated row 2 so it never collides with 0) */}
      <div className="relative h-4 text-xs text-muted-foreground tabular-nums">
        <span className="absolute left-0">-{maxAbs}</span>
        <span className="absolute -translate-x-1/2 font-medium text-foreground" style={{ left: `${zeroPos}%` }}>
          0
        </span>
        <span className="absolute right-0">+{maxAbs}</span>
      </div>
      {marginPos !== null && marginPts !== null && (
        <div data-testid="measurement-interval-margin-label" className="relative h-4 text-xs tabular-nums">
          <span
            className="absolute -translate-x-1/2 whitespace-nowrap text-destructive font-medium"
            style={{ left: `${Math.max(12, Math.min(88, marginPos))}%` }}
          >
            -{Math.round(marginPts)} margin
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * Measurement detail view (next6 declutter part 1):
 * - Plain comparison title + ONE canonical display name per arm everywhere.
 * - Leads with the result: verdict badge, headline pass rates/lift/interval, and 95% range bar.
 * - Integrity table collapses to its sentence when 0 items are pending and opens while pending.
 * - Method out of the result: "Why this many attempts" is one line + info button; counts in caption;
 *   Measurement details closed by default (with gate-time `Review answers at gating:` pill inside).
 * - Checks merged ONCE into "What else changed" showing ALL arms, folding identical checks,
 *   with plain numeric "Difference (descriptive)" (NO dots/bars; absent on Incomplete).
 */
export function MeasurementDetailView({
  row,
  configVersionName = null,
  referenceConfigVersionName = null,
  configByRunId,
  onFilterByConfig,
  measurementGroup = null,
  reviewStatus = null,
  reviewQueuesHref = null,
  mlflowRunHref = null,
  jobRunHref = null,
  integrityFlags = null,
  onSelectArm,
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
  modelDisplayByService,
  knownSkills,
  runTaskRates = [],
  referenceTaskRates = [],
  taskEvidenceNote,
  passingPendingIntegrityCount = null,
  asOf = null,
  resultsAsOfMs = null,
  refreshingResults = false,
  refreshCooldownActive = false,
  onRefreshResults,
  promotable,
  canMeasureAgain,
  rejudgeState = null,
  onBack,
  onMeasureAgain,
  onProposeChange,
  onRejudge,
}: MeasurementDetailViewProps) {
  type PanelSelection =
    | Extract<MeasurementSidePanelState, { kind: 'integrity' }>
    | { kind: 'check'; metricName: string }
    | { kind: 'task'; taskName: string };
  const [panelSelection, setPanelSelection] = useState<{ runId: string; panel: PanelSelection } | null>(null);
  const sidePanel = panelSelection?.runId === row.run_id ? panelSelection.panel : null;
  const setSidePanel = (panel: PanelSelection | null) => setPanelSelection(panel ? { runId: row.run_id, panel } : null);

  const v = gateVerdict(row);
  const reasons = reasonLines(row.reasons);
  const suiteLabel = cleanSuiteDisplayName(row.suite);
  const ciLow = n(row.ci_low);
  const ciHigh = n(row.ci_high);
  const margin = n(row.card_margin);
  const legacyWeighted = isLegacyWeightedBasis(row.pass_at_1_basis);
  const deltaPtsLabel = formatSignedPtsDelta(row.delta);

  const hasTwoArms = Boolean(referenceRow && referenceRow.run_id !== row.run_id);
  const candArmLabel = formatPlainArmName({
    model: row.model,
    variant: row.variant,
    cardArm: row.card_arm,
    modelDisplayByService,
    knownSkills,
    isReference: false,
  });
  const refArmLabel = referenceRow
    ? formatPlainArmName({
        model: referenceRow.model,
        variant: referenceRow.variant,
        cardArm: referenceRow.card_arm,
        modelDisplayByService,
        knownSkills,
        isReference: true,
      })
    : 'Baseline';

  const title = formatMeasurementTitle({
    candLabel: candArmLabel,
    refLabel: hasTwoArms ? refArmLabel : null,
    suiteLabel,
    tasks: row.tasks,
  });

  const whatWereTestingLine = (() => {
    if (measurementArms && measurementArms.length >= 2) {
      const refEntry = measurementArms.find((a) => a.isReference) ?? null;
      const candEntries = measurementArms.filter((a) => a !== refEntry);
      if (refEntry && candEntries.length > 0) {
        const refRowObj = refEntry.row ?? (refEntry.runId === referenceRow?.run_id ? referenceRow : null);
        const refLabelStr = refRowObj
          ? formatPlainArmName({
              model: refRowObj.model,
              variant: refRowObj.variant,
              cardArm: refRowObj.card_arm,
              modelDisplayByService,
              knownSkills,
              isReference: true,
            })
          : refEntry.label || refArmLabel;
        return buildWhatWereTestingLine({
          referenceArm: { label: refLabelStr, model: refRowObj?.model, reasons: refRowObj?.reasons },
          candidateArms: candEntries.map((c) => {
            const cRow = c.row ?? (c.runId === row.run_id ? row : null);
            const cLabel = cRow
              ? formatPlainArmName({
                  model: cRow.model,
                  variant: cRow.variant,
                  cardArm: cRow.card_arm,
                  modelDisplayByService,
                  knownSkills,
                  isReference: false,
                })
              : c.label || c.runId;
            return { label: cLabel, model: cRow?.model, reasons: cRow?.reasons };
          }),
          suiteLabel,
          harness: row.harness,
          tasks: row.tasks,
          validTrials: row.valid_trials,
          preRegisteredClaim: row.pre_registered_claim,
          margin,
        });
      }
    }
    if (hasTwoArms && referenceRow) {
      return buildWhatWereTestingLine({
        referenceArm: { label: refArmLabel, model: referenceRow.model, reasons: referenceRow.reasons },
        candidateArms: [{ label: candArmLabel, model: row.model, reasons: row.reasons }],
        suiteLabel,
        harness: row.harness,
        tasks: row.tasks,
        validTrials: row.valid_trials,
        preRegisteredClaim: row.pre_registered_claim,
        margin,
      });
    }
    return null;
  })();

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
  const isSandboxVoid = isSandboxVoidRow(row);
  const behaviorHackCount = parseBehaviorHackCount(row.card_behavior_hack_count);
  const quarantinedTasks = parseQuarantinedTasksLabel(row.card_quarantined_tasks);
  const canPropose = !isPilotRun && !isSandboxVoid && promotable && (!measurementGroup || measurementGroup.canApprove);

  const suppressReplayOnly = shouldSuppressReplayEffectFigure(row.card_mcp_replay, row.card_incomplete_kinds);
  const suppressDescriptive = suppressReplayOnly || isSandboxVoid;
  const fallbackNotice = formatFallbackCardNotice(row.card_fallback, row.card_incomplete_kinds);
  const invalidAttemptsNotice = formatInvalidAttemptsNotice(row.card_tested);
  const suppressedEffectText = isSandboxVoid
    ? 'Run void — sandbox exploit. All arms and comparisons are suppressed.'
    : getSuppressedReplayEffectFigureText(row.card_mcp_replay, row.card_incomplete_kinds, v.rung);
  const suppressEffect = suppressedEffectText !== null;
  const plannedTrialsSummary = formatCardTestedReadable(row.card_tested) ?? extractPlannedTrialsSummary(reasons);
  const headline = isSandboxVoid ? 'Run void — sandbox exploit.' : verdictHeadline(v.rung);

  // Scope live integrity flags strictly to the viewed arm (integrity_run_flags returns parent + child arms)
  // and derive pending, confirmed hack, cleared, and total from that single array so header & sentence agree 1:1.
  const scopedIntegrityFlags = scopeIntegrityFlagsForArm(integrityFlags, row.run_id);
  const liveFlagCounts =
    scopedIntegrityFlags?.status === 'ready' ? summarizeLiveIntegrityFlags(scopedIntegrityFlags.rows) : null;
  const pendingFlagCount = liveFlagCounts ? liveFlagCounts.pending : null;
  const liveConfirmedHackCount = liveFlagCounts ? liveFlagCounts.confirmedHack : 0;
  const confirmedHackCount = Math.max(liveConfirmedHackCount, parseConfirmedHackCount(row));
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

  const candPassHatK = computePassHatK(runTaskRates);
  const refPassHatK = computePassHatK(referenceTaskRates);
  const taskComp = computeTaskComparison(referenceTaskRates, runTaskRates);
  const gateTaskMovement = parseTaskMovementLabel(row.card_task_movement, suppressEffect);
  const taskMovement = gateTaskMovement ?? (hasTwoArms ? taskComp.movement : null);
  const passingPendingNote = formatPassingPendingIntegrityNote(passingPendingIntegrityCount);
  const candCostBasis = parseCostBasis(row);

  // Build unified ALL-arms list for "What else changed" (Cut 1: Checks + Efficiency + Behavior across all arms).
  const multiArms: MultiArmInput[] = (() => {
    if (measurementArms && measurementArms.length > 0) {
      return measurementArms.map((a) => {
        const armRow = a.row ?? (a.runId === row.run_id ? row : a.runId === referenceRow?.run_id ? referenceRow : null);
        const armLabel = armRow
          ? formatPlainArmName({
              model: armRow.model,
              variant: armRow.variant,
              cardArm: armRow.card_arm,
              modelDisplayByService,
              knownSkills,
              isReference: a.isReference,
            })
          : a.label || a.runId;
        const armTel =
          a.telemetry !== undefined
            ? a.telemetry
            : a.runId === row.run_id
              ? (latency ?? null)
              : a.runId === referenceRow?.run_id
                ? (referenceLatency ?? null)
                : null;
        const armTaskRates =
          a.taskRates !== undefined
            ? a.taskRates
            : a.runId === row.run_id
              ? runTaskRates
              : a.runId === referenceRow?.run_id
                ? referenceTaskRates
                : [];
        const armConfirmedHacks =
          a.runId === row.run_id ? confirmedHackCount : armRow ? parseConfirmedHackCount(armRow) : 0;
        return {
          runId: a.runId,
          label: armLabel,
          isReference: a.isReference,
          metrics: a.metrics,
          telemetry: armTel,
          passHatK: computePassHatK(armTaskRates),
          cardTotalTokens: armRow?.card_total_tokens_per_trial,
          cardToolCalls: armRow?.card_tool_calls_per_trial,
          costPerPass: armRow?.est_list_cost_per_success,
          costBasis: armRow,
          confirmedHackCount: armConfirmedHacks,
          gatePassAt1: n(armRow?.pass_at_1),
          gateValidTrials: n(armRow?.valid_trials),
          descriptiveSuppressed: a.descriptiveSuppressed,
          comparisonWithheld: a.comparisonWithheld,
        };
      });
    }

    const fallbackList: MultiArmInput[] = [];
    if (hasTwoArms && referenceRow) {
      fallbackList.push({
        runId: referenceRow.run_id,
        label: refArmLabel,
        isReference: true,
        metrics: referenceMetrics,
        telemetry: referenceLatency ?? null,
        passHatK: refPassHatK,
        cardTotalTokens: referenceRow.card_total_tokens_per_trial,
        cardToolCalls: referenceRow.card_tool_calls_per_trial,
        costPerPass: referenceRow.est_list_cost_per_success,
        costBasis: referenceRow,
        confirmedHackCount: parseConfirmedHackCount(referenceRow),
        gatePassAt1: n(referenceRow.pass_at_1),
        gateValidTrials: n(referenceRow.valid_trials),
        descriptiveSuppressed: shouldSuppressReplayEffectFigure(
          referenceRow.card_mcp_replay,
          referenceRow.card_incomplete_kinds
        ),
        comparisonWithheld: false,
      });
    }
    fallbackList.push({
      runId: row.run_id,
      label: candArmLabel,
      isReference: !hasTwoArms,
      metrics,
      telemetry: latency ?? null,
      passHatK: candPassHatK,
      cardTotalTokens: row.card_total_tokens_per_trial,
      cardToolCalls: row.card_tool_calls_per_trial,
      costPerPass: row.est_list_cost_per_success,
      costBasis: row,
      confirmedHackCount,
      gatePassAt1: n(row.pass_at_1),
      gateValidTrials: n(row.valid_trials),
      descriptiveSuppressed: suppressReplayOnly,
      comparisonWithheld: suppressEffect,
    });
    return fallbackList;
  })();

  const isStandaloneIncomplete = suppressEffect && multiArms.length < 2;

  // When a multi-arm measurement is opened by its reference `run_id`, key the pass^k strip to
  // the primary candidate arm ("N of M" on candidate, "Was X of Y on <reference>") instead of
  // displaying the reference arm's own pass^k as if it were the measurement's headline.
  const viewingReferenceArm = multiArms.find((a) => a.runId === row.run_id && a.isReference) ?? null;
  const primaryCandidateForStrip = viewingReferenceArm
    ? (multiArms.find((a) => !a.isReference && !a.descriptiveSuppressed) ?? null)
    : null;
  const primaryCandidateSource = primaryCandidateForStrip
    ? (measurementArms?.find((a) => a.runId === primaryCandidateForStrip.runId) ?? null)
    : null;
  const stripCandPassHatK = primaryCandidateForStrip ? primaryCandidateForStrip.passHatK : candPassHatK;
  const stripCandLabel = primaryCandidateForStrip ? primaryCandidateForStrip.label : candArmLabel;
  const stripRefPassHatK = primaryCandidateForStrip && viewingReferenceArm ? viewingReferenceArm.passHatK : refPassHatK;
  const stripRefLabel = primaryCandidateForStrip && viewingReferenceArm ? viewingReferenceArm.label : refArmLabel;
  const stripComparisonWithheld = primaryCandidateForStrip
    ? suppressEffect || Boolean(primaryCandidateForStrip.comparisonWithheld)
    : suppressEffect;
  const stripTaskMovement =
    taskMovement ??
    (primaryCandidateForStrip && primaryCandidateSource?.taskRates && runTaskRates.length > 0
      ? computeTaskComparison(runTaskRates, primaryCandidateSource.taskRates).movement
      : null);

  const reliabilityInfo = buildReliabilityIntegritySentence({
    excludedTrials: row.excluded_trials,
    cardReviewProvenance: row.card_review_provenance,
    hasFallback: Boolean(fallbackNotice),
    passingPendingIntegrityCount,
    livePendingFlagCount: pendingFlagCount,
    confirmedHackCount,
    liveCounts: liveFlagCounts,
    behaviorHackCount,
    quarantinedTaskCount: quarantinedTasks.length,
    isSandboxVoid,
  });

  // Part 2 (Fable boards): build unified per-arm rows, risk banner, suite/harness/integrity sections, and right facts rail.
  const p2ArmSources: P2ArmRowSource[] = (() => {
    if (measurementArms && measurementArms.length >= 2) {
      return measurementArms.map((a) => {
        const armRow = a.row ?? (a.runId === row.run_id ? row : a.runId === referenceRow?.run_id ? referenceRow : null);
        const armLabel = armRow
          ? formatPlainArmName({
              model: armRow.model,
              variant: armRow.variant,
              cardArm: armRow.card_arm,
              modelDisplayByService,
              knownSkills,
              isReference: a.isReference,
            })
          : a.label || a.runId;
        return {
          runId: a.runId,
          label: armLabel,
          isReference: a.isReference,
          configVersionName: a.configVersionName ?? null,
          configFingerprint: a.configFingerprint ?? null,
          verdict: armRow?.verdict ?? null,
          card_verdict: armRow?.card_verdict ?? null,
          card_better: armRow?.card_better ?? null,
          card_costs_more: armRow?.card_costs_more ?? null,
          card_margin: armRow?.card_margin ?? null,
          card_broken: armRow?.card_broken ?? null,
          card_broken_kinds: armRow?.card_broken_kinds ?? null,
          card_incomplete_kinds: armRow?.card_incomplete_kinds ?? null,
          card_hack_class: armRow?.card_hack_class ?? null,
          card_behavior_hack_count: armRow?.card_behavior_hack_count ?? null,
          card_quarantined_tasks: armRow?.card_quarantined_tasks ?? null,
          card_quarantined_task_count: armRow?.card_quarantined_task_count ?? null,
          card_mcp_replay: armRow?.card_mcp_replay ?? null,
          card_review_provenance: armRow?.card_review_provenance ?? null,
          reasons: armRow?.reasons ?? null,
          pass_at_1: armRow?.pass_at_1 ?? null,
          baseline_pass_at_1: armRow?.baseline_pass_at_1 ?? null,
          delta: armRow?.delta ?? null,
          ci_low: armRow?.ci_low ?? null,
          ci_high: armRow?.ci_high ?? null,
          valid_trials: armRow?.valid_trials ?? null,
          excluded_trials: armRow?.excluded_trials ?? null,
          gated_at: armRow?.gated_at ?? null,
        };
      });
    }
    const list: P2ArmRowSource[] = [];
    if (hasTwoArms && referenceRow) {
      list.push({
        runId: referenceRow.run_id,
        label: refArmLabel,
        isReference: true,
        configVersionName: referenceConfigVersionName,
        verdict: referenceRow.verdict,
        card_verdict: referenceRow.card_verdict,
        card_better: referenceRow.card_better,
        card_costs_more: referenceRow.card_costs_more,
        card_margin: referenceRow.card_margin,
        card_broken: referenceRow.card_broken,
        card_broken_kinds: referenceRow.card_broken_kinds,
        card_incomplete_kinds: referenceRow.card_incomplete_kinds,
        card_hack_class: referenceRow.card_hack_class,
        card_behavior_hack_count: referenceRow.card_behavior_hack_count,
        card_quarantined_tasks: referenceRow.card_quarantined_tasks,
        card_quarantined_task_count: referenceRow.card_quarantined_task_count,
        card_mcp_replay: referenceRow.card_mcp_replay,
        card_review_provenance: referenceRow.card_review_provenance,
        reasons: referenceRow.reasons,
        pass_at_1: referenceRow.pass_at_1,
        baseline_pass_at_1: referenceRow.baseline_pass_at_1,
        delta: referenceRow.delta,
        ci_low: referenceRow.ci_low,
        ci_high: referenceRow.ci_high,
        valid_trials: referenceRow.valid_trials,
        excluded_trials: referenceRow.excluded_trials,
        gated_at: referenceRow.gated_at,
      });
    }
    list.push({
      runId: row.run_id,
      label: candArmLabel,
      isReference: !hasTwoArms && v.rung === 'no_baseline',
      configVersionName,
      verdict: row.verdict,
      card_verdict: row.card_verdict,
      card_better: row.card_better,
      card_costs_more: row.card_costs_more,
      card_margin: row.card_margin,
      card_broken: row.card_broken,
      card_broken_kinds: row.card_broken_kinds,
      card_incomplete_kinds: row.card_incomplete_kinds,
      card_hack_class: row.card_hack_class,
      card_behavior_hack_count: row.card_behavior_hack_count,
      card_quarantined_tasks: row.card_quarantined_tasks,
      card_quarantined_task_count: row.card_quarantined_task_count,
      card_mcp_replay: row.card_mcp_replay,
      card_review_provenance: row.card_review_provenance,
      reasons: row.reasons,
      pass_at_1: row.pass_at_1,
      baseline_pass_at_1: row.baseline_pass_at_1,
      delta: row.delta,
      ci_low: row.ci_low,
      ci_high: row.ci_high,
      valid_trials: row.valid_trials,
      excluded_trials: row.excluded_trials,
      gated_at: row.gated_at,
    });
    return list;
  })();

  const riskBanner = buildMeasurementRiskBanner({ arms: p2ArmSources, integrityFlags });
  const armResults = buildArmResultRows({ arms: p2ArmSources, activeRunId: row.run_id, integrityFlags });
  const whatElseModel = buildMultiArmWhatElseChanged({
    arms: multiArms,
    selectedCandidateRunId: row.run_id,
    comparisonWithheld: suppressEffect,
    metricCis,
  });
  const suiteMetricsModel = buildSuiteMetricsGroups({
    arms: multiArms,
    metricCis,
    comparisonWithheld: suppressEffect,
    standaloneGate:
      row.gated_at && !row.card_comparison?.trim() && !row.card_arm?.trim() && (measurementArms?.length ?? 1) === 1
        ? { runId: row.run_id, gatedAt: row.gated_at }
        : undefined,
  });
  const totalConfirmedHacks = armResults.rows.reduce((sum, r) => sum + r.confirmedHackCount, 0);
  const harnessMetricsModel = buildHarnessMetricsForVerdict({
    whatElse: whatElseModel,
    rung: v.rung,
    comparisonWithheld: suppressEffect,
    totalConfirmedHacks,
  });
  const integritySummary = buildPerArmIntegrityRows({
    arms: p2ArmSources,
    viewedRunId: row.run_id,
    integrityFlags,
  });
  const factsRailItems = buildRunFactsRail({
    suiteLabel,
    tasks: row.tasks,
    validTrials: row.valid_trials,
    excludedTrials: row.excluded_trials,
    referenceLabel: hasTwoArms ? refArmLabel : null,
    referenceInSameRun: Boolean(referenceRow && row.card_comparison && referenceRow.run_id === row.card_comparison),
    harness: row.harness,
    integritySummary,
    gatedAt: row.gated_at,
    quarantinedTasks,
  });

  const methodPopoverBullets: string[] = (() => {
    const out: string[] = [];
    const tNum = n(row.tasks);
    const vNum = n(row.valid_trials);
    if (tNum !== null && tNum > 0 && vNum !== null && vNum > 0) {
      const attempts = Math.max(1, Math.round(vNum / tNum));
      out.push(`${Math.round(tNum)} tasks with ${attempts} attempts each: ${Math.round(vNum)} trials per arm.`);
    }
    const mdeVal = !suppressEffect ? n(row.mde) : null;
    if (mdeVal !== null && mdeVal > 0) {
      out.push(`That is enough to confirm a lift of about ${Math.round(mdeVal * 100)} points or more.`);
    }
    out.push('More tasks narrow the interval faster than more attempts.');
    if (margin !== null && margin > 0) {
      out.push(`The dashed line is the ${Math.round(margin * 100)}-point safety margin.`);
    }
    return out;
  })();

  const taskMovementSummary = taskMovement
    ? `${taskMovement.higher} higher, ${taskMovement.unchanged} unchanged, ${taskMovement.lower} lower`
    : taskComp.allTasks.length > 0
      ? `${taskComp.allTasks.length} ${taskComp.allTasks.length === 1 ? 'task' : 'tasks'}`
      : 'No task data';

  const openIntegrityPanel = (targetRunId: string, targetArmLabel: string) =>
    setSidePanel({ kind: 'integrity', runId: targetRunId, armLabel: targetArmLabel });

  const reviewAnswersChangedAfterGating =
    scopedIntegrityFlags?.status === 'ready'
      ? hasReviewAnswerChangedAfterGating(scopedIntegrityFlags.rows, row.gated_at)
      : false;
  const rejudgeVisibility = resolveRejudgeVisibility({
    rung: v.rung,
    hasOnRejudge: Boolean(onRejudge),
    hasDatabricksRunId: parseDatabricksEvalRunId(row.run_id) !== null,
    answersChangedAfterGating: reviewAnswersChangedAfterGating,
  });
  const canRejudge = rejudgeVisibility.visible;
  const rejudgeBusy =
    rejudgeState?.phase === 'submitting' || rejudgeState?.phase === 'running' || rejudgeState?.phase === 'refreshing';

  const passRate = n(row.pass_at_1);
  const basePassRate = n(row.baseline_pass_at_1);
  const ciIntervalText =
    !suppressEffect && ciLow !== null && ciHigh !== null
      ? `95% CI ${formatPtsLabel(ciLow * 100)} to ${formatPtsLabel(ciHigh * 100)} pts`
      : null;

  const technicalDetailsSummary = latency
    ? `Latency ${durationSec(latency.p50_sec)} / ${durationSec(latency.p95_sec)} · gate notes, sources and run IDs`
    : 'Gate notes, sources and run IDs';

  const technicalDetailsContent = (
    <div data-testid="measurement-details-body" className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground tabular-nums">
        <span>
          Run ID: <span className="font-mono text-foreground">{row.run_id}</span>
        </span>
        <span>
          Latency (p50 / p95):{' '}
          <span className="font-medium text-foreground">
            {latency ? `${durationSec(latency.p50_sec)} / ${durationSec(latency.p95_sec)}` : '—'}
          </span>
        </span>
        <span title={suppressEffect ? (suppressedEffectText ?? undefined) : (candCostBasis.tooltip ?? undefined)}>
          {candCostBasis.kind === 'legacy' ? 'List cost / solved task: ' : 'Cost / solved task: '}
          <span className="font-medium text-foreground">
            {suppressEffect ? '—' : costPerPass(row.est_list_cost_per_success)}
          </span>
          {!suppressEffect && row.est_list_cost_per_success !== null && candCostBasis.summary && (
            <span className="ml-1 text-muted-foreground">({candCostBasis.summary})</span>
          )}
        </span>
      </div>

      {row.card_review_provenance && (
        <div>
          <ReviewProvenancePill provenance={row.card_review_provenance} label="Review answers at gating:" />
        </div>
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
    </div>
  );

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

      {/* Header: plain comparison title + study switcher + actions */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2
            data-testid="measurement-detail-title"
            className="text-xl font-semibold tracking-tight text-foreground break-words"
          >
            {title}
          </h2>
          {whatWereTestingLine && (
            <p
              data-testid="measurement-what-were-testing"
              className="text-sm leading-relaxed text-muted-foreground break-words"
            >
              {whatWereTestingLine}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>
              Harness <span className="font-medium text-foreground">{formatHarnessDisplayName(row.harness)}</span>
            </span>
            <span>
              Run <span className="font-mono text-foreground">{row.run_id}</span>
            </span>
            {row.gated_at && <span title={utc(row.gated_at)}>Gated {ago(row.gated_at)}</span>}
            {(() => {
              const resultsAsOfLabel = formatResultsAsOfHHMM(resultsAsOfMs);
              if (!resultsAsOfLabel && !onRefreshResults) return null;
              return (
                <span className="inline-flex items-center gap-1.5">
                  {resultsAsOfLabel && resultsAsOfMs && (
                    <span data-testid="measurement-results-as-of" title={utc(new Date(resultsAsOfMs).toISOString())}>
                      {resultsAsOfLabel}
                    </span>
                  )}
                  {onRefreshResults && (
                    <button
                      type="button"
                      data-testid="measurement-results-refresh"
                      disabled={refreshingResults || refreshCooldownActive}
                      title={
                        refreshCooldownActive
                          ? 'Refreshed just now — wait a few seconds before refreshing again'
                          : 'Fetch latest gate results without waiting for cache'
                      }
                      onClick={onRefreshResults}
                      className="inline-flex items-center gap-1 rounded border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted/60 disabled:opacity-50"
                    >
                      <RefreshCw className={`size-3 ${refreshingResults ? 'animate-spin' : ''}`} aria-hidden="true" />
                      {refreshingResults ? 'Refreshing…' : 'Refresh'}
                    </button>
                  )}
                </span>
              );
            })()}
          </div>
          {(configVersionName || referenceConfigVersionName) && (
            <div
              data-testid="measurement-detail-config-version"
              className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
            >
              {configVersionName && (
                <span>
                  Setup:{' '}
                  <span className="font-medium text-foreground">
                    {configByRunId?.get(row.run_id) ? (
                      <ConfigPopover
                        config={configByRunId.get(row.run_id)!}
                        baselineConfig={referenceRow ? (configByRunId.get(referenceRow.run_id) ?? null) : null}
                        label={configVersionName}
                        onFilterByConfig={onFilterByConfig}
                      />
                    ) : (
                      escapeInvisibleChars(configVersionName)
                    )}
                  </span>
                </span>
              )}
              {referenceConfigVersionName && referenceConfigVersionName !== configVersionName && (
                <span>
                  against{' '}
                  <span className="font-medium text-foreground">
                    {referenceRow && configByRunId?.get(referenceRow.run_id) ? (
                      <ConfigPopover
                        config={configByRunId.get(referenceRow.run_id)!}
                        label={referenceConfigVersionName}
                        onFilterByConfig={onFilterByConfig}
                      />
                    ) : (
                      escapeInvisibleChars(referenceConfigVersionName)
                    )}
                  </span>
                </span>
              )}
            </div>
          )}
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {onSelectStudyRun && studyRunOptions.length >= 2 && (
            <StudyRunSwitcher options={studyRunOptions} onSelectRun={onSelectStudyRun} />
          )}
          {canRejudge && onRejudge && (
            <div className="flex flex-wrap items-center gap-2">
              {rejudgeVisibility.hint && (
                <span data-testid="measurement-detail-rejudge-hint" className="text-xs text-muted-foreground">
                  {rejudgeVisibility.hint}
                </span>
              )}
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
            </div>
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
              className="h-auto min-h-8 max-w-full whitespace-normal py-1"
              onClick={onProposeChange}
            >
              <Award className="size-3.5 mr-1.5" aria-hidden="true" />
              Propose as evaluation baseline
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
              {rejudgeState.freshFetchFailed
                ? 'Re-judge finished — updates in about 5 min.'
                : `Re-judged: new verdict is ${rejudgeState.newVerdictLabel ?? v.label}.`}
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

      {/* Two-column Fable layout: main measurement column + right Run facts rail */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_240px] gap-6 items-start">
        <div className="min-w-0 space-y-5">
          {/* Risk banner above Result card (confirmed hack [Broken OR v3 standing verdict] or pending review) */}
          <MeasurementRiskBanner banner={riskBanner} onOpenIntegrityPanel={openIntegrityPanel} />

          {/* Result card: verdict chip popover + method info popover + one row per arm */}
          <section className="min-w-0 rounded-xl border border-border bg-card p-5 space-y-4 shadow-xs">
            {groupLead ? (
              <div
                data-testid="measurement-detail-group-status"
                className="flex flex-wrap items-center gap-2.5 border-b border-rule pb-3"
              >
                <StatusBadge
                  tone={groupLead.tone}
                  icon={isNonVerdictRung(measurementGroup?.status) ? 'clock' : 'default'}
                >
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

            {(groupLead || fallbackGroupId) && (
              <div className="text-xs font-medium text-muted-foreground" data-testid="measurement-detail-child-label">
                Child suite verdict{childRole ? ` (${childRole} suite)` : ''}
              </div>
            )}

            {/* Verdict chip popover (replaces top-bar Verdict legend) + How this was measured info popover */}
            <div className="flex flex-wrap items-center gap-2">
              <VerdictChipPopover rung={v.rung} label={v.label} tone={v.tone} />
              {behaviorHackCount > 0 && (
                <span data-testid="measurement-detail-behavior-hack-badge">
                  <StatusBadge tone="bad">{formatBehaviorHackBannerText(behaviorHackCount)}</StatusBadge>
                </span>
              )}
              {isSandboxVoid && (
                <span data-testid="measurement-detail-sandbox-void-badge">
                  <StatusBadge tone="bad">Run void — sandbox exploit</StatusBadge>
                </span>
              )}
              <MethodInfoPopover
                testId="measurement-method-popover"
                title="How this was measured"
                bullets={methodPopoverBullets}
              />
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

            <div className="space-y-1">
              <h3 className="text-lg font-semibold leading-snug text-foreground">
                {armResults.multiComparisonHeadline ?? headline}
              </h3>
              {!suppressDescriptive && (
                <p className="text-xs leading-relaxed text-muted-foreground break-words">{explanation}</p>
              )}
            </div>

            {/* Active-arm compact numeric summary (kept for screen readers, single-arm runs, and legacy basis labels) */}
            {!suppressEffect && passRate !== null && (
              <div
                data-testid="measurement-result-headline"
                className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-xs text-muted-foreground tabular-nums"
              >
                <span className="text-base font-semibold text-foreground">{pct(passRate)}</span>
                {basePassRate !== null && (
                  <span>
                    vs {pct(basePassRate)} on {escapeInvisibleChars(refArmLabel)}
                  </span>
                )}
                {deltaPtsLabel && (
                  <span className="font-semibold text-foreground">
                    {legacyWeighted && row.delta !== null
                      ? `${formatSignedPtsOneDecimal(row.delta)} (per-task mean)`
                      : deltaPtsLabel}
                  </span>
                )}
                {ciIntervalText && <span className="font-medium text-foreground">{ciIntervalText}</span>}
                {legacyWeighted && <span>· {LEGACY_WEIGHTED_BASIS_LABEL}</span>}
              </div>
            )}

            {suppressEffect &&
              !isStandaloneIncomplete &&
              !suppressDescriptive &&
              armResults.rows.length < 2 &&
              passRate !== null && (
                <div
                  data-testid="measurement-result-headline-descriptive"
                  className="flex flex-wrap items-baseline gap-x-2 gap-y-1 tabular-nums"
                >
                  <span className="text-xl font-semibold tracking-tight text-foreground">{pct(passRate)}</span>
                  <span className="text-xs text-muted-foreground">pass rate (descriptive, not a verdict)</span>
                </div>
              )}

            {/* One-row-per-arm Result table (Fable DetailBetter / DetailIncomplete / DetailMixed) */}
            {armResults.rows.length >= 2 ? (
              <ArmResultsTable
                rows={armResults.rows}
                referenceLabel={refArmLabel}
                onSelectArm={onSelectArm}
                onOpenIntegrityPanel={openIntegrityPanel}
                configByRunId={configByRunId}
                onFilterByConfig={onFilterByConfig}
              />
            ) : suppressedEffectText !== null ? (
              <div
                data-testid="measurement-interval-suppressed"
                className="rounded-lg border border-border bg-muted/30 p-4 text-xs text-muted-foreground"
              >
                {suppressedEffectText}
              </div>
            ) : (
              <MeasurementIntervalFigure ciLow={ciLow} ciHigh={ciHigh} margin={margin} />
            )}

            {!isPilotRun && !suppressDescriptive && measurementArms && (
              <VersionComparison
                key={row.card_comparison ?? row.run_id}
                arms={measurementArms}
                configs={configByRunId}
              />
            )}

            {armResults.rows.length >= 2 && suppressedEffectText !== null && (
              <div
                data-testid="measurement-interval-suppressed"
                className="rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground"
              >
                {suppressedEffectText}
              </div>
            )}

            {passingPendingNote && (
              <p data-testid="detail-passing-pending-integrity" className="text-xs font-medium text-warning-foreground">
                {passingPendingNote}
              </p>
            )}

            {/* Incomplete reasons & callouts — NEVER hidden (Kit §8.3) */}
            <IntegrityReviewIncompleteCallout
              cardIncompleteKinds={row.card_incomplete_kinds}
              rung={v.rung}
              reviewQueuesHref={reviewQueuesHref}
            />
            <BaselineIncompleteCallout cardIncompleteKinds={row.card_incomplete_kinds} rung={v.rung} />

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
            {!suppressDescriptive && (
              <PassHatKAndMovementStrip
                candPassHatK={stripCandPassHatK}
                refPassHatK={stripRefPassHatK}
                armLabel={stripCandLabel}
                refLabel={stripRefLabel}
                movement={stripTaskMovement}
                comparisonWithheld={stripComparisonWithheld}
              />
            )}

            <div className="border-t border-rule pt-3 space-y-2">
              <div
                data-testid="measurement-counts-caption"
                className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums"
              >
                <span>
                  {row.tasks !== null && row.tasks !== undefined ? `${count(row.tasks)} tasks` : 'Tasks unknown'}
                </span>
                <span aria-hidden="true">·</span>
                <span>{count(row.valid_trials)} valid trials</span>
                <span aria-hidden="true">·</span>
                <span className={(row.excluded_trials ?? 0) > 0 ? 'font-medium text-warning-foreground' : undefined}>
                  {count(row.excluded_trials)} excluded
                </span>
                {stableBrokenCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-medium text-destructive">{count(stableBrokenCount)} stable broken</span>
                  </>
                )}
                {suppressEffect && plannedTrialsSummary && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{plannedTrialsSummary}</span>
                  </>
                )}
                {!suppressEffect && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span data-testid="measurement-detail-cost-basis" title={candCostBasis.tooltip ?? undefined}>
                      {candCostBasis.kind === 'legacy' ? 'Est. list cost / pass: ' : 'Cost / pass: '}
                      <span className="font-medium text-foreground">{costPerPass(row.est_list_cost_per_success)}</span>
                      {row.est_list_cost_per_success !== null && candCostBasis.summary && (
                        <span className="ml-1 text-muted-foreground">({candCostBasis.summary})</span>
                      )}
                    </span>
                  </>
                )}
              </div>

              <AttemptsExplainerBlock
                inlineSummary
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
            </div>
          </section>

          {/* Single unified card of 5 collapsible sections (Suite metrics, Harness metrics, Integrity, Tasks, Technical details) */}
          {!suppressDescriptive && (
            <MeasurementUnifiedSectionsCard
              suiteMetrics={suiteMetricsModel}
              harnessMetrics={harnessMetricsModel}
              integritySummary={integritySummary}
              scopedIntegrityFlags={scopedIntegrityFlags}
              viewedRunId={row.run_id}
              showFlagsWhenEmpty={resolveIntegrityReviewIncomplete(row.card_incomplete_kinds, v.rung) !== null}
              reliabilitySentence={reliabilityInfo.sentence}
              resolveIntegrityFlagHref={
                resolveIntegrityFlagHref ??
                (reviewQueuesHref ? () => ({ href: reviewQueuesHref, isExactItem: false }) : undefined)
              }
              allTasks={taskComp.allTasks}
              differentTasks={taskComp.differentTasks}
              taskEvidenceNote={taskEvidenceNote}
              quarantinedTasks={quarantinedTasks}
              taskMovementSummary={taskMovementSummary}
              refLabel={refArmLabel}
              candLabel={candArmLabel}
              comparisonWithheld={suppressEffect}
              technicalDetailsSummary={technicalDetailsSummary}
              technicalDetailsContent={technicalDetailsContent}
              onOpenIntegrityPanel={openIntegrityPanel}
              onOpenCheckPanel={(checkRow) => setSidePanel({ kind: 'check', metricName: checkRow.metricName })}
              onOpenTaskPanel={(taskRow) => setSidePanel({ kind: 'task', taskName: taskRow.taskName })}
              asOf={asOf}
            />
          )}

          {/* Post-pilot per-task readout (discarded shakedown runs only; advisory only, zero auto-drop) */}
          {isPilotRun && pilotReadout && (
            <section
              data-testid="pilot-task-readout"
              className="min-w-0 rounded-xl border border-border bg-card p-5 space-y-3"
            >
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
                  <table className="w-full border-collapse text-sm" data-testid="pilot-task-readout-table">
                    <thead>
                      <tr className="border-b border-rule bg-muted/35 text-left text-xs text-muted-foreground">
                        <th className="px-3 py-2 font-medium">Task</th>
                        {pilotReadout.arms.map((arm) => (
                          <th key={arm} className="px-3 py-2 text-right font-medium whitespace-normal">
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
                          <td className="px-3 py-2 font-mono text-xs text-foreground break-all">
                            {escapeInvisibleChars(task.taskName)}
                          </td>
                          {pilotReadout.arms.map((arm) => {
                            const stat = task.byArm[arm];
                            return (
                              <td
                                key={arm}
                                className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-foreground"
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
        </div>

        {/* Right Run facts rail (Fable boards) */}
        <RunFactsRail items={factsRailItems} mlflowRunHref={mlflowRunHref} jobRunHref={jobRunHref} />
      </div>

      {/* Resolve data drawers from the same evidence currently displayed in the table. */}
      <MeasurementSidePanel
        panel={(() => {
          if (sidePanel?.kind === 'task') {
            const task = !suppressDescriptive && taskComp.allTasks.find((t) => t.taskName === sidePanel.taskName);
            return task ? { kind: 'task', task, refLabel: refArmLabel, candLabel: candArmLabel } : null;
          }
          if (sidePanel?.kind === 'check') {
            const check =
              !suppressDescriptive &&
              !suiteMetricsModel.withheld &&
              [...suiteMetricsModel.allChanged, ...suiteMetricsModel.allUnchanged].find(
                (r) => r.metricName === sidePanel.metricName
              );
            return check ? { kind: 'check', row: check } : null;
          }
          return sidePanel;
        })()}
        onClose={() => setSidePanel(null)}
        armIntegrityRows={sidePanel?.kind === 'integrity' ? getArmIntegrityFlags(integrityFlags, sidePanel.runId) : []}
        isIntegrityRestricted={integrityFlags?.status === 'restricted'}
        resolveIntegrityFlagHref={
          resolveIntegrityFlagHref ??
          (reviewQueuesHref ? () => ({ href: reviewQueuesHref, isExactItem: false }) : undefined)
        }
        mlflowRunHref={mlflowRunHref}
      />
    </div>
  );
}
