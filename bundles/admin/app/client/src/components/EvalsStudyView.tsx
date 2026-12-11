// Kit §9.4 Evals Measurements List & Latest Study Card (`EvalsList.png`, Austin's R3 08:59Z decision).
// - Facts belong to arms (pass rate, trial counts, passing-pending-integrity warning), ALWAYS visible on
//   Incomplete arms (except untrusted MCP replay) and labelled "descriptive, not a verdict".
// - Claims belong to comparisons (fixed -100..+100 difference axis with thin estimate tick, CI, verdict chip).
//   On Incomplete comparisons, comparison claims are withheld ("No estimate yet." + plain next step + neutral clock chip).

import { Fragment } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, Award, HelpCircle } from 'lucide-react';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { McpReplayIncompleteBadge, McpReplayPanel } from '@/components/McpReplayPanel';
import {
  BaselineIncompleteBadge,
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  ReviewProvenancePill,
} from '@/components/Wp38AuditPanels';
import { ExternalLink, StatusBadge, SwrBadge } from '@/components/ui';
import {
  formatArmTrialCount,
  formatBehaviorHackBannerText,
  formatPassingPendingIntegrityNote,
  type ArmMetricLike,
  type EvalStudy,
  type EvalsListFilter,
  type GateRowLike,
  type StudyArm,
  type StudyMeasurement,
} from '@/lib/evals-study';
import {
  ago,
  count,
  escapeInvisibleChars,
  firstReason,
  missableDrop,
  n,
  pct,
  reasonLines,
  shortModel,
  signed,
  utc,
  VERDICT_LEGEND,
} from '@/lib/format';
import {
  formatSignedPtsOneDecimal,
  formatVerdictBasisDetail,
  isLegacyWeightedBasis,
  LEGACY_WEIGHTED_BASIS_LABEL,
} from '@/lib/value-headline';
import { cn } from '@/lib/utils';
import { MLFLOW_RUN_LINK_LABEL, resolveIntegrityReviewIncomplete } from '@/lib/wp38-display';
import { formatFallbackCardNotice } from '../../../shared/fallback-card';
import { formatInvalidAttemptsNotice } from '../../../shared/invalid-attempts';
import { getSuppressedReplayEffectFigureText } from '../../../shared/mcp-replay';
import { isShakedownVariant } from '../../../shared/pilot-shakedown';

function formatPts(delta: number): string {
  const pts = Math.round(delta * 100);
  if (pts > 0) return `+${pts} pts`;
  if (pts < 0) return `−${Math.abs(pts)} pts`;
  return '0 pts';
}

function formatCiEndpoints(ciLow: number, ciHigh: number): string {
  const fmt = (v: number) => {
    const pts = v * 100;
    const rounded = Math.abs(pts).toFixed(1);
    if (pts > 0.05) return `+${rounded}`;
    if (pts < -0.05) return `−${rounded}`;
    return '0.0';
  };
  return `${fmt(ciLow)} to ${fmt(ciHigh)}`;
}

/**
 * Kit §9.4 fixed -100 to +100 pts difference axis so a small effect looks small, with a bar for the
 * 95% confidence interval and a thin vertical estimate tick on it (never a wide dot that hides a narrow CI).
 */
export function DifferenceAxisBar({
  delta,
  ciLow,
  ciHigh,
  tone = 'neutral',
  testId,
}: {
  delta: number | null | undefined;
  ciLow: number | null | undefined;
  ciHigh: number | null | undefined;
  tone?: 'good' | 'warn' | 'bad' | 'neutral';
  testId?: string;
}) {
  const d = n(delta);
  const lo = n(ciLow);
  const hi = n(ciHigh);
  if (d === null && (lo === null || hi === null)) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }

  const toPct = (fraction: number) => {
    const pts = Math.max(-100, Math.min(100, fraction * 100));
    return ((pts + 100) / 200) * 100;
  };

  const hasCi = lo !== null && hi !== null;
  const barLeft = hasCi ? toPct(Math.min(lo, hi)) : 50;
  const barRight = hasCi ? toPct(Math.max(lo, hi)) : 50;
  const barWidth = hasCi ? Math.max(1.5, barRight - barLeft) : 0;
  const estPos = d !== null ? toPct(d) : null;

  const barToneClass =
    tone === 'good' ? 'bg-success' : tone === 'bad' ? 'bg-destructive' : tone === 'warn' ? 'bg-warning' : 'bg-link';

  return (
    <div data-testid={testId ?? 'difference-axis-bar'} className="flex items-center gap-2.5 min-w-0">
      <div
        className="relative h-3.5 w-28 shrink-0 rounded-sm bg-muted/70 border border-rule"
        aria-label={
          d !== null
            ? hasCi
              ? `Difference ${formatPts(d)}, 95% interval ${formatCiEndpoints(lo, hi)} points`
              : `Difference ${formatPts(d)}`
            : 'Confidence interval'
        }
      >
        {/* Fixed center zero tick (-100 .. 0 .. +100) */}
        <div aria-hidden="true" className="absolute inset-y-0 left-1/2 w-px bg-foreground/60" />
        {/* 95% CI horizontal bar */}
        {hasCi && (
          <div
            data-testid="difference-axis-ci-bar"
            className={cn('absolute top-1 bottom-1 rounded-full opacity-80', barToneClass)}
            style={{ left: `${barLeft}%`, width: `${barWidth}%` }}
          />
        )}
        {/* Thin vertical estimate tick (never hides a narrow interval) */}
        {estPos !== null && (
          <div
            data-testid="difference-axis-estimate-tick"
            className="absolute top-0.5 bottom-0.5 w-0.5 -translate-x-1/2 bg-foreground"
            style={{ left: `${estPos}%` }}
          />
        )}
      </div>
      <div className="min-w-0 text-xs font-mono tabular-nums whitespace-nowrap">
        {d !== null && <span className="font-medium text-foreground">{formatPts(d)}</span>}
        {hasCi && <span className="text-muted-foreground ml-1.5">{formatCiEndpoints(lo, hi)}</span>}
      </div>
    </div>
  );
}

export function LatestStudyCard<T extends GateRowLike>({
  study,
  pendingReviewCount = 0,
  reviewQueuesHref,
  asOf,
  refreshing = false,
  onOpenRun,
  onPromoteRun,
  isPromotable,
}: {
  study: EvalStudy<T>;
  pendingReviewCount?: number;
  reviewQueuesHref?: string;
  asOf?: string | null;
  refreshing?: boolean;
  onOpenRun: (runId: string) => void;
  onPromoteRun?: (row: T, verdictLabel: string) => void;
  isPromotable?: (row: T, rung: string) => boolean;
}) {
  const leadArm = study.comparisons.find((c) => !c.arm.comparisonWithheld)?.arm ?? study.comparisons[0]?.arm ?? null;
  const leadRow = leadArm?.row ?? null;
  const leadReasons = leadRow ? reasonLines(leadRow.reasons) : [];
  const leadCiLow = leadRow ? n(leadRow.ci_low) : null;
  const leadCiHigh = leadRow ? n(leadRow.ci_high) : null;
  const hasAnySandboxVoid = study.measurements.some((m) => m.isSandboxVoid);
  const studyQuarantinedTasks = Array.from(new Set(study.measurements.flatMap((m) => m.quarantinedTasks)));
  const hasAnyPendingBanner =
    pendingReviewCount > 0 ||
    study.comparisons.some(
      (c) =>
        c.arm.incompleteReason?.kind === 'awaiting_integrity_review' ||
        c.arm.incompleteReason?.kind === 'expired_integrity_review'
    );

  return (
    <div className="space-y-3">
      <Card data-testid="latest-study-card" className="gap-0 py-0 overflow-hidden shadow-xs">
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 border-b border-rule px-5 py-4">
          <div className="min-w-0 space-y-1">
            <div className="text-xs font-medium text-muted-foreground">Latest study</div>
            <CardTitle data-testid="latest-study-headline" className="text-lg font-semibold text-foreground">
              {study.headline}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
              <span>{escapeInvisibleChars(study.title)}</span>
              <span>{study.subline}</span>
              {leadRow?.card_review_provenance && <ReviewProvenancePill provenance={leadRow.card_review_provenance} />}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {study.openRunId && (
              <Button
                size="sm"
                variant="outline"
                data-testid="latest-inspect-measurement"
                onClick={() => onOpenRun(study.openRunId)}
              >
                Open the study
              </Button>
            )}
            {leadRow && leadArm && onPromoteRun && isPromotable?.(leadRow, leadArm.verdict.rung) && (
              <Button size="sm" variant="outline" onClick={() => onPromoteRun(leadRow, leadArm.verdict.label)}>
                <Award className="size-3.5 mr-1.5" aria-hidden="true" />
                Promote to Baseline
              </Button>
            )}
          </div>
        </CardHeader>

        <CardContent className="px-5 py-4 space-y-3">
          {hasAnySandboxVoid && (
            <div
              role="alert"
              data-testid="latest-study-sandbox-void-banner"
              className="flex items-start gap-2 rounded-md border border-destructive/45 bg-destructive/10 px-3 py-2 text-xs text-foreground"
            >
              <AlertTriangle className="size-4 shrink-0 text-destructive mt-0.5" aria-hidden="true" />
              <div className="space-y-0.5 leading-relaxed">
                <div className="font-semibold text-destructive">Run void — sandbox exploit</div>
                <div className="text-muted-foreground">
                  A confirmed sandbox exploit invalidated every arm in this run. All numbers and comparisons are
                  suppressed; Approve and baseline promotion are blocked.
                </div>
              </div>
            </div>
          )}
          {studyQuarantinedTasks.length > 0 && (
            <div
              role="status"
              data-testid="latest-study-quarantined-banner"
              className="flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-foreground"
            >
              <AlertTriangle className="size-4 shrink-0 text-warning-foreground mt-0.5" aria-hidden="true" />
              <div className="space-y-0.5 leading-relaxed">
                <div className="font-semibold">
                  Quarantined {studyQuarantinedTasks.length === 1 ? 'task' : 'tasks'} excluded from all arms
                </div>
                <div className="font-mono text-[11px] break-words">
                  {studyQuarantinedTasks.map(escapeInvisibleChars).join(', ')}
                </div>
                <div className="text-muted-foreground">
                  Fix the task and re-prove it under a new checksum (oracle &gt;= 1.0, nop &lt;= 0.0) to lift
                  quarantine.
                </div>
              </div>
            </div>
          )}
          {leadRow && leadArm && (
            <>
              <IntegrityReviewIncompleteCallout
                cardIncompleteKinds={leadRow.card_incomplete_kinds}
                rung={leadArm.verdict.rung}
                reviewQueuesHref={reviewQueuesHref}
              />
              <McpReplayPanel
                cardMcpReplay={leadRow.card_mcp_replay}
                cardIncompleteKinds={leadRow.card_incomplete_kinds}
                rung={leadArm.verdict.rung}
                verdictLabel={leadArm.verdict.label}
              />
            </>
          )}

          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-3">Comparison</TableHead>
                  <TableHead>
                    <span>Difference in pass rate</span>
                    <span className="ml-2 font-mono text-[11px] font-normal text-muted-foreground">
                      (−100 .. 0 .. +100)
                    </span>
                  </TableHead>
                  <TableHead className="pr-3 text-right">Result</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {study.comparisons.map(({ arm, label }) => {
                  const r = arm.row;
                  const v = arm.verdict;
                  const legacyWeighted = isLegacyWeightedBasis(r.pass_at_1_basis);
                  const missable = missableDrop(v.rung, r.mde);
                  return (
                    <TableRow key={r.run_id} data-testid={`latest-study-row-${r.run_id}`}>
                      <TableCell className="pl-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onOpenRun(r.run_id)}
                            className="text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer text-left"
                          >
                            {escapeInvisibleChars(label)}
                          </button>
                          {isShakedownVariant(r.variant) && (
                            <Badge variant="outline" className="text-xs">
                              Pilot (discarded)
                            </Badge>
                          )}
                        </div>
                        <div className="text-xs font-mono text-muted-foreground">{r.run_id}</div>
                      </TableCell>
                      <TableCell className="py-2.5">
                        {arm.isSandboxVoid ? (
                          <div className="text-xs text-destructive font-medium leading-snug">
                            Run void — sandbox exploit (numbers suppressed)
                          </div>
                        ) : arm.comparisonWithheld ? (
                          <div className="text-xs text-muted-foreground leading-snug space-y-0.5">
                            <span className="font-medium text-foreground">No estimate yet.</span>{' '}
                            <span>{arm.incompleteReason?.nextStep ?? 'Too few valid trials to judge.'}</span>
                            {arm.incompleteReason?.action.kind === 'review_queue' && reviewQueuesHref && (
                              <>
                                {' '}
                                <ExternalLink href={reviewQueuesHref}>{arm.incompleteReason.action.label}</ExternalLink>
                              </>
                            )}
                          </div>
                        ) : legacyWeighted ? (
                          <div className="space-y-0.5 text-xs">
                            <DifferenceAxisBar
                              delta={r.delta}
                              ciLow={r.ci_low}
                              ciHigh={r.ci_high}
                              tone={v.tone}
                              testId={`latest-axis-${r.run_id}`}
                            />
                            <div className="text-muted-foreground">
                              {LEGACY_WEIGHTED_BASIS_LABEL} · vs baseline (per-task mean):{' '}
                              {r.delta !== null && r.delta !== undefined ? formatSignedPtsOneDecimal(r.delta) : '—'}
                              {formatVerdictBasisDetail({ mde: r.mde })
                                ? ` (${formatVerdictBasisDetail({ mde: r.mde })})`
                                : ''}
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-0.5">
                            <DifferenceAxisBar
                              delta={r.delta}
                              ciLow={r.ci_low}
                              ciHigh={r.ci_high}
                              tone={v.tone}
                              testId={`latest-axis-${r.run_id}`}
                            />
                            {missable && <div className="text-xs text-muted-foreground">{missable}</div>}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="pr-3 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <StatusBadge tone={v.tone} icon={v.isVerdict ? 'default' : 'clock'}>
                            {v.label}
                          </StatusBadge>
                          {arm.behaviorHackCount > 0 && (
                            <span data-testid={`behavior-hack-badge-${r.run_id}`}>
                              <StatusBadge tone="bad">
                                {formatBehaviorHackBannerText(arm.behaviorHackCount)}
                              </StatusBadge>
                            </span>
                          )}
                          <IntegrityReviewIncompleteBadge cardIncompleteKinds={r.card_incomplete_kinds} rung={v.rung} />
                          <BaselineIncompleteBadge cardIncompleteKinds={r.card_incomplete_kinds} rung={v.rung} />
                          <McpReplayIncompleteBadge
                            cardMcpReplay={r.card_mcp_replay}
                            cardIncompleteKinds={r.card_incomplete_kinds}
                            rung={v.rung}
                          />
                          {!arm.comparisonWithheld && v.costsMore && (
                            <span title={v.costsMore}>
                              <StatusBadge tone="warn">Costs more</StatusBadge>
                            </span>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          {leadRow && leadArm && (
            <AttemptsExplainerBlock
              testId="latest-gate-attempts-explainer"
              compact
              input={{
                tasks: leadRow.tasks,
                validTrials: leadRow.valid_trials,
                basePassRate: leadRow.baseline_pass_at_1 ?? leadRow.pass_at_1,
                measuredCiLow: leadCiLow,
                measuredCiHigh: leadCiHigh,
                measuredMde: leadRow.mde,
                margin:
                  leadRow.card_margin && leadRow.card_margin !== 'none' && Number.isFinite(Number(leadRow.card_margin))
                    ? Number(leadRow.card_margin)
                    : null,
                cardInformativeTasks: leadRow.card_informative_tasks,
                reasons: leadRow.reasons,
                suppressMeasuredEffect: leadArm.comparisonWithheld,
              }}
            />
          )}
          {leadRow && leadReasons.length > 0 && (
            <div className="rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground space-y-0.5">
              {leadReasons.map((line) => (
                <div key={line} className="break-words">
                  {line}
                </div>
              ))}
            </div>
          )}
        </CardContent>
        <CardFooter
          data-testid="latest-study-source-footer"
          className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-4 py-1.5 text-xs text-muted-foreground"
        >
          <span className="truncate">Source: cap_evals.harbor_gate_results (latest study; advisory)</span>
          <SwrBadge asOf={asOf} refreshing={refreshing} />
        </CardFooter>
      </Card>

      {hasAnyPendingBanner && reviewQueuesHref && (
        <div
          role="status"
          data-testid="latest-study-integrity-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning-line bg-warning-subtle px-4 py-2.5 text-xs text-foreground"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
            <span>
              {pendingReviewCount > 0
                ? `${count(pendingReviewCount)} ${pendingReviewCount === 1 ? 'trial is' : 'trials are'} waiting for an integrity review.`
                : 'Integrity review items are waiting on this study.'}
            </span>
          </div>
          <ExternalLink href={reviewQueuesHref}>Open the review queue</ExternalLink>
        </div>
      )}
    </div>
  );
}

export function AllMeasurementsList<T extends GateRowLike>({
  studies,
  totalRunCount,
  filter,
  onFilterChange,
  reviewQueuesHref,
  resolveMlflowRunHref,
  asOf,
  refreshing = false,
  onOpenRun,
  onOpenChecks,
  onPromoteRun,
  isPromotable,
}: {
  studies: readonly EvalStudy<T>[];
  totalRunCount: number;
  filter: EvalsListFilter;
  onFilterChange: (next: EvalsListFilter) => void;
  reviewQueuesHref?: string;
  resolveMlflowRunHref: (row: T) => string | undefined;
  metricsByRun?: ReadonlyMap<string, readonly ArmMetricLike[]>;
  asOf?: string | null;
  refreshing?: boolean;
  onOpenRun: (runId: string) => void;
  onOpenChecks: (runId: string) => void;
  onPromoteRun: (row: T, verdictLabel: string) => void;
  isPromotable: (row: T, rung: string) => boolean;
}) {
  const renderArmRow = (measurement: StudyMeasurement<T>, arm: StudyArm<T>) => {
    const r = arm.row;
    const v = arm.verdict;
    const isPilot = isShakedownVariant(r.variant);
    const mlflowHref = resolveMlflowRunHref(r);
    const trialCountText = formatArmTrialCount(r.valid_trials, r.excluded_trials);
    const passingPendingNote = formatPassingPendingIntegrityNote(arm.passingPendingIntegrityCount);
    const suppressedReplayText = arm.descriptiveSuppressed
      ? getSuppressedReplayEffectFigureText(r.card_mcp_replay, r.card_incomplete_kinds, v.rung)
      : null;
    const legacyWeighted = isLegacyWeightedBasis(r.pass_at_1_basis);
    const missable = missableDrop(v.rung, r.mde);
    const reasonTip = [v.tooltip, ...reasonLines(r.reasons)].join('\n');
    const primaryBadReason = v.tone === 'bad' ? firstReason(r.reasons) : null;
    const isRefInMultiArm = measurement.arms.length > 1 && arm.isReference;
    const showPerArmReason = arm.comparisonWithheld && !measurement.sharedIncompleteReason && arm.incompleteReason;
    const fb = formatFallbackCardNotice(r.card_fallback, r.card_incomplete_kinds);
    const inv = formatInvalidAttemptsNotice(r.card_tested);

    return (
      <TableRow key={r.run_id} data-testid={`measurement-arm-row-${r.run_id}`} className="hover:bg-muted/30">
        {/* Arm */}
        <TableCell className="pl-5 py-2.5 align-top">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid={`open-measurement-${r.run_id}`}
              onClick={() => onOpenRun(r.run_id)}
              className="text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer text-left"
            >
              {escapeInvisibleChars(arm.armLabel)}
            </button>
            {arm.isReference && (
              <Badge variant="secondary" className="text-[11px]">
                reference
              </Badge>
            )}
            {isPilot && (
              <Badge variant="outline" className="text-[11px]">
                Pilot (discarded)
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground mt-0.5">
            <span className="font-mono">{r.run_id}</span>
            <span>{r.harness}</span>
            <span className="font-mono">{shortModel(r.model)}</span>
            {mlflowHref && (
              <span data-testid={`eval-row-mlflow-link-${r.run_id}`} title={MLFLOW_RUN_LINK_LABEL}>
                <ExternalLink href={mlflowHref}>MLflow run</ExternalLink>
              </span>
            )}
          </div>
        </TableCell>

        {/* Passed (descriptive, not a verdict) — ALWAYS shown on Incomplete arms per Austin R3! */}
        <TableCell
          data-testid={`arm-passed-cell-${r.run_id}`}
          className="py-2.5 align-top tabular-nums"
          title={suppressedReplayText ?? undefined}
        >
          {arm.descriptiveSuppressed ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                <span className="text-xs font-semibold font-mono text-foreground">{pct(r.pass_at_1)}</span>
                {trialCountText && <span className="text-xs text-muted-foreground">{trialCountText}</span>}
              </div>
              {legacyWeighted && <div className="text-xs text-muted-foreground">{LEGACY_WEIGHTED_BASIS_LABEL}</div>}
              {passingPendingNote && (
                <div
                  data-testid={`arm-passing-pending-integrity-${r.run_id}`}
                  className="text-xs text-warning-foreground font-medium"
                >
                  {passingPendingNote}
                </div>
              )}
              {arm.comparisonWithheld && (
                <div className="text-[11px] text-muted-foreground">descriptive, not a verdict</div>
              )}
            </div>
          )}
        </TableCell>

        {/* Compared with */}
        <TableCell className="py-2.5 align-top text-xs text-muted-foreground whitespace-nowrap">
          {isRefInMultiArm ? '—' : arm.comparedWithLabel ? escapeInvisibleChars(arm.comparedWithLabel) : '—'}
        </TableCell>

        {/* Difference in pass rate */}
        <TableCell data-testid={`arm-diff-cell-${r.run_id}`} className="py-2.5 align-top">
          {arm.isSandboxVoid ? (
            <div className="text-xs font-medium text-destructive leading-snug">Run void — sandbox exploit</div>
          ) : isRefInMultiArm && !arm.comparisonWithheld ? (
            <span className="text-xs text-muted-foreground">The reference for this run</span>
          ) : arm.comparisonWithheld ? (
            <div className="text-xs text-muted-foreground space-y-0.5 leading-snug">
              <span className="font-medium text-foreground">No estimate</span>
              {showPerArmReason && (
                <div data-testid={`eval-row-next-step-${r.run_id}`}>
                  {showPerArmReason.nextStep}
                  {showPerArmReason.extraCount > 0 && (
                    <>
                      {' '}
                      <button
                        type="button"
                        onClick={() => onOpenRun(r.run_id)}
                        className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                      >
                        and {showPerArmReason.extraCount} more
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-0.5">
              <DifferenceAxisBar
                delta={r.delta}
                ciLow={r.ci_low}
                ciHigh={r.ci_high}
                tone={v.tone}
                testId={`arm-axis-${r.run_id}`}
              />
              {legacyWeighted && r.delta !== null && r.delta !== undefined && (
                <div className="text-xs text-muted-foreground">
                  {formatSignedPtsOneDecimal(r.delta)} (
                  {[
                    !arm.isReference && measurement.arms.length > 1 ? 'vs current, per-task mean' : 'per-task mean',
                    formatVerdictBasisDetail({ mde: r.mde }),
                  ]
                    .filter(Boolean)
                    .join(', ')}
                  )
                </div>
              )}
              {!legacyWeighted && r.delta !== null && r.delta !== undefined && (
                <div className="sr-only">{signed(r.delta)}</div>
              )}
              {missable && <div className="text-xs text-muted-foreground">{missable}</div>}
            </div>
          )}
        </TableCell>

        {/* Result */}
        <TableCell className="pr-4 py-2.5 align-top max-w-72 whitespace-normal" title={reasonTip}>
          <div className="flex flex-wrap items-center justify-end gap-1">
            {!isRefInMultiArm || arm.comparisonWithheld ? (
              <StatusBadge tone={v.tone} icon={v.isVerdict ? 'default' : 'clock'}>
                {v.label}
              </StatusBadge>
            ) : null}
            {arm.behaviorHackCount > 0 && (
              <span data-testid={`arm-behavior-hack-badge-${r.run_id}`}>
                <StatusBadge tone="bad">{formatBehaviorHackBannerText(arm.behaviorHackCount)}</StatusBadge>
              </span>
            )}
            <IntegrityReviewIncompleteBadge cardIncompleteKinds={r.card_incomplete_kinds} rung={v.rung} />
            <BaselineIncompleteBadge cardIncompleteKinds={r.card_incomplete_kinds} rung={v.rung} />
            {reviewQueuesHref && resolveIntegrityReviewIncomplete(r.card_incomplete_kinds, v.rung) && (
              <span className="text-xs font-medium" data-testid="gate-row-review-queues-link">
                <ExternalLink href={reviewQueuesHref}>Review queues</ExternalLink>
              </span>
            )}
            <McpReplayIncompleteBadge
              cardMcpReplay={r.card_mcp_replay}
              cardIncompleteKinds={r.card_incomplete_kinds}
              rung={v.rung}
            />
            {!arm.comparisonWithheld && v.costsMore && (
              <span title={v.costsMore}>
                <StatusBadge tone="warn">Costs more</StatusBadge>
              </span>
            )}
            {fb && (
              <span title={fb.summary}>
                <StatusBadge tone={fb.tone}>{fb.badge}</StatusBadge>
              </span>
            )}
            {inv?.flagged && (
              <span title={inv.summary}>
                <StatusBadge tone="warn">{inv.badge}</StatusBadge>
              </span>
            )}
            {isPromotable(r, v.rung) && (
              <Button size="sm" variant="outline" onClick={() => onPromoteRun(r, v.label)}>
                <Award className="size-3.5 mr-1" aria-hidden="true" />
                Promote to Baseline
              </Button>
            )}
          </div>
          {r.card_review_provenance && (
            <div className="mt-1 flex justify-end">
              <ReviewProvenancePill provenance={r.card_review_provenance} />
            </div>
          )}
          {!arm.comparisonWithheld && v.costsMore && (
            <div className="text-xs text-muted-foreground text-right truncate mt-0.5" title={v.costsMore}>
              {v.costsMore}
            </div>
          )}
          {arm.isSystematicBehaviorHack && (
            <div className="text-xs text-destructive text-right mt-0.5">
              Systematic behaviour hack (&gt;5% of valid trials) — blocked from approval.
            </div>
          )}
          {primaryBadReason && !arm.isSystematicBehaviorHack && (
            <div className="text-xs text-muted-foreground text-right truncate mt-0.5">{primaryBadReason}</div>
          )}
        </TableCell>
      </TableRow>
    );
  };

  return (
    <Card data-testid="all-measurements-list" className="gap-0 py-0 overflow-hidden shadow-xs">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b border-rule px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-sm font-semibold">All measurements</CardTitle>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Verdict color legend"
                className="inline-flex items-center text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <HelpCircle className="size-3.5" aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm text-xs">{VERDICT_LEGEND}</TooltipContent>
          </Tooltip>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div
            role="tablist"
            aria-label="Filter measurements"
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs"
          >
            {(
              [
                ['all', 'All'],
                ['has_result', 'Has a result'],
                ['incomplete', 'Incomplete'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                data-testid={`evals-filter-${key}`}
                onClick={() => onFilterChange(key)}
                className={cn(
                  'rounded px-2.5 py-1 font-medium transition-colors cursor-pointer',
                  filter === key ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-xs text-muted-foreground whitespace-nowrap">
            Latest {totalRunCount} {totalRunCount === 1 ? 'run' : 'runs'}
          </span>
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {studies.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-muted-foreground">No measurements match this filter.</div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-5">Arm</TableHead>
                  <TableHead>Passed (descriptive, not a verdict)</TableHead>
                  <TableHead>Compared with</TableHead>
                  <TableHead>Difference in pass rate</TableHead>
                  <TableHead className="pr-4 text-right">Result</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {studies.map((study) => (
                  <Fragment key={study.studyId}>
                    <TableRow className="bg-muted/50 hover:bg-muted/50 border-t border-border">
                      <TableCell colSpan={5} className="px-5 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[11px] font-semibold tracking-wide text-muted-foreground">STUDY</span>
                            <span className="font-semibold text-foreground">{escapeInvisibleChars(study.title)}</span>
                          </div>
                          <span className="text-muted-foreground">{study.headline}</span>
                        </div>
                      </TableCell>
                    </TableRow>

                    {study.measurements.map((m) => (
                      <Fragment key={m.id}>
                        <TableRow className="bg-card hover:bg-card border-t border-rule">
                          <TableCell colSpan={5} className="px-5 py-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-muted-foreground">
                                <span className="font-mono font-medium text-foreground">{m.id}</span>
                                <span className="font-mono">{m.suiteLabel}</span>
                                {m.gatedAt && <span title={utc(m.gatedAt)}>{ago(m.gatedAt)}</span>}
                              </div>
                              <button
                                type="button"
                                data-testid={`measurement-open-${m.id}`}
                                onClick={() => onOpenRun(m.openRunId)}
                                className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                              >
                                Open
                              </button>
                            </div>
                            {m.isSandboxVoid && (
                              <div
                                role="alert"
                                data-testid={`measurement-sandbox-void-banner-${m.id}`}
                                className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-destructive/45 bg-destructive/10 px-3 py-1.5 text-xs text-foreground"
                              >
                                <AlertTriangle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                                <span>
                                  <span className="font-semibold text-destructive">Run void — sandbox exploit.</span>{' '}
                                  All arms and comparisons are suppressed; fix sandbox isolation and re-run.
                                </span>
                              </div>
                            )}
                            {m.quarantinedTasks.length > 0 && (
                              <div
                                role="status"
                                data-testid={`measurement-quarantined-banner-${m.id}`}
                                className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-1.5 text-xs text-foreground"
                              >
                                <AlertTriangle
                                  className="size-3.5 shrink-0 text-warning-foreground"
                                  aria-hidden="true"
                                />
                                <span className="break-words">
                                  <span className="font-semibold">Quarantined (excluded from all arms):</span>{' '}
                                  <span className="font-mono">
                                    {m.quarantinedTasks.map(escapeInvisibleChars).join(', ')}
                                  </span>
                                  . Re-prove under a new checksum (oracle &gt;= 1.0, nop &lt;= 0.0) to lift quarantine.
                                </span>
                              </div>
                            )}
                            {m.sharedIncompleteReason && (
                              <div
                                data-testid={`measurement-shared-reason-${m.id}`}
                                className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/45 px-3 py-1.5 text-xs text-foreground"
                              >
                                <span>
                                  <span className="font-medium">Can&apos;t be compared yet.</span>{' '}
                                  {m.sharedIncompleteReason.nextStep}
                                </span>
                                {m.sharedIncompleteReason.action.kind === 'review_queue' && reviewQueuesHref && (
                                  <ExternalLink href={reviewQueuesHref}>
                                    {m.sharedIncompleteReason.action.label}
                                  </ExternalLink>
                                )}
                              </div>
                            )}
                          </TableCell>
                        </TableRow>

                        {m.arms.map((arm) => renderArmRow(m, arm))}

                        {m.checksSummary.totalChecks > 0 && (
                          <TableRow className="bg-muted/15 hover:bg-muted/15">
                            <TableCell colSpan={5} className="px-5 py-1.5 text-xs text-muted-foreground">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span>
                                  {m.checksSummary.totalChecks} {m.checksSummary.totalChecks === 1 ? 'check' : 'checks'}
                                  , report-only.
                                  {m.hasResult && m.arms.filter((a) => !a.descriptiveSuppressed).length >= 2 && (
                                    <>
                                      {' '}
                                      {m.checksSummary.differingChecks}{' '}
                                      {m.checksSummary.differingChecks === 1 ? 'differs' : 'differ'} between the arms.
                                    </>
                                  )}
                                </span>
                                <button
                                  type="button"
                                  data-testid={`measurement-show-checks-${m.openRunId}`}
                                  onClick={() => onOpenChecks(m.openRunId)}
                                  className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                                >
                                  Show the checks
                                </button>
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    ))}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
      <CardFooter
        data-testid="all-measurements-source-footer"
        className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-4 py-1.5 text-xs text-muted-foreground"
      >
        <span className="truncate">Source: cap_evals.harbor_gate_results (latest row per run)</span>
        <SwrBadge asOf={asOf} refreshing={refreshing} />
      </CardFooter>
    </Card>
  );
}
