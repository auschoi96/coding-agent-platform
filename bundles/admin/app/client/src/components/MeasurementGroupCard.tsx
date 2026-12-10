import { Alert, AlertDescription, Badge, Card, CardContent, CardHeader, CardTitle } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Clock, FlaskConical, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { RunningNote, StatusBadge } from '@/components/ui';
import { McpReplayIncompleteBadge, McpReplayPanel } from '@/components/McpReplayPanel';
import { getSuppressedReplayEffectFigureText, shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';
import {
  BaselineIncompleteBadge,
  BaselineIncompleteCallout,
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  ReviewProvenancePill,
} from '@/components/Wp38AuditPanels';
import { escapeInvisibleChars, isNonVerdictRung, type Tone } from '@/lib/format';
import {
  BETTER_INTERVAL_CAVEAT,
  DIAGNOSTIC_ISOLATION_CAVEAT,
  GUARD_NO_BASELINE_TEXT,
  HAND_PICKED_VALUE_SUITE_TEXT,
  HIGH_INVALID_TRIAL_WARNING,
  INCOMPLETE_RERUN_RULE,
  MISSING_ROLE_WAITING_APPROVER_HINT,
  MISSING_ROSTER_WAITING_TEXT,
  ON_CHANGE_CROSS_TIME_CAVEAT,
  ROSTER_DISAGREEMENT_WAITING_TEXT,
  UNFORMATTED_GATE_REASON_HEADING,
  formatDeltaInPoints,
  formatDiagnosticMove,
  formatGuardClearLine,
  type MeasurementChildSummary,
  type MeasurementGroupSummary,
} from '../../../shared/measurement-group';
import { cn } from '@/lib/utils';

function groupHeaderMeta(status: MeasurementGroupSummary['status']): {
  label: string;
  tone: Tone;
  borderClass: string;
  isNonVerdict: boolean;
} {
  switch (status) {
    case 'approve':
      return { label: 'Approve-eligible', tone: 'good', borderClass: 'border-l-success', isNonVerdict: false };
    case 'blocked':
      return { label: 'Blocked', tone: 'bad', borderClass: 'border-l-destructive', isNonVerdict: false };
    case 'incomplete':
      return { label: 'Incomplete', tone: 'neutral', borderClass: 'border-l-border', isNonVerdict: true };
    case 'running':
      return { label: 'Waiting', tone: 'neutral', borderClass: 'border-l-border', isNonVerdict: true };
    case 'no_decision':
      return { label: 'No decision', tone: 'warn', borderClass: 'border-l-warning', isNonVerdict: false };
  }
}

function childRungTone(child: MeasurementChildSummary): Tone {
  if (child.rung === 'better' || child.rung === 'safe') return 'good';
  if (child.rung === 'worse' || child.rung === 'broken') return 'bad';
  if (child.rung === 'inconclusive' || child.rung === 'no_breakage') return 'warn';
  return 'neutral';
}

function formatValidTrialShare(child: MeasurementChildSummary): string | null {
  if (child.validTrials === null || child.excludedTrials === null) return null;
  const total = child.validTrials + child.excludedTrials;
  if (total <= 0) return null;
  const pctValid = Math.round((child.validTrials / total) * 100);
  return `${child.role}: ${child.validTrials}/${total} valid (${pctValid}%)`;
}

function renderChildCostAndTokenNotes(child: MeasurementChildSummary) {
  if (!child.costsMoreReason && !child.neutralTokenNote) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
      {child.costsMoreReason && (
        <Badge
          variant="outline"
          data-testid={`measurement-costs-more-${child.role}`}
          title={child.costsMoreReason}
          className="bg-warning/15 text-warning-foreground border-warning/35 text-[10px]"
        >
          Costs more: {escapeInvisibleChars(child.costsMoreReason)}
        </Badge>
      )}
      {child.neutralTokenNote && (
        <span data-testid={`measurement-token-note-${child.role}`} className="text-muted-foreground">
          {escapeInvisibleChars(child.neutralTokenNote)}
        </span>
      )}
    </div>
  );
}

/**
 * E8 (v2/v3) 3-line gate card: strictly renders Group Header +
 *   Line 1 — Decision (`value`)
 *   Line 2 — Guard (`guard`)
 *   Line 3 — Diagnostic (`diagnostic`)
 * Enforces no-peeking (including missing roster fail-closed, D2), structured-label decisions
 * (D1/D3), no hard-coded error rates (D5), guard no-baseline fail-closed (D6), missing
 * launch_mode cross-time caveat (D7), and `costs more:` prefix separation (D8).
 */
export function MeasurementGroupCard({
  summary,
  compact = false,
  isStale = false,
  reviewQueuesHref = null,
}: {
  summary: MeasurementGroupSummary;
  compact?: boolean;
  /** True when rendered from cached/stale SWR data ("as of ..."); suppresses live busy animation. */
  isStale?: boolean;
  reviewQueuesHref?: string | null;
}) {
  const hasIntegrityReviewIncomplete =
    !summary.partialLaunchNotice &&
    summary.children.some(
      (c) =>
        c.rung === 'incomplete' &&
        (c.hasExpiredIntegrityReview ||
          c.hasAwaitingIntegrityReview ||
          c.hasBaselineIncomplete ||
          c.hasMcpReplayIncomplete)
    );
  const header = groupHeaderMeta(summary.status);
  const isLiveRunning = summary.status === 'running' && !isStale && !summary.rosterDisagreed && !summary.rosterMissing;
  const validShareChips = summary.children.map((c) => formatValidTrialShare(c)).filter((s): s is string => s !== null);

  const valueChild = summary.valueChild;
  const guardChild = summary.guardChild;
  const diagChild = summary.diagnosticChild;

  const launchModeBadge =
    summary.launchMode === 'measure_first'
      ? 'Measure it first (same-window)'
      : summary.launchMode === 'on_change'
        ? 'on-change (cross-time)'
        : 'launch mode not recorded (cross-time)';

  return (
    <Card
      data-testid={`measurement-group-card-${summary.groupId}`}
      data-group-status={summary.status}
      className={cn('gap-0 py-0 overflow-hidden shadow-xs border-l-4', header.borderClass)}
    >
      {/* Group Header */}
      <CardHeader className={cn('border-b border-border/60 space-y-2', compact ? 'px-3 py-2.5' : 'px-4 py-3')}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <FlaskConical className="size-4 text-primary shrink-0" aria-hidden="true" />
              <CardTitle className="text-sm font-semibold">Measurement group</CardTitle>
              <Badge variant="secondary" className="font-mono text-[11px]">
                {escapeInvisibleChars(summary.groupId)}
              </Badge>
              <StatusBadge tone={header.tone} busy={isLiveRunning} icon={header.isNonVerdict ? 'clock' : 'default'}>
                {header.label}
              </StatusBadge>
              <Badge variant="outline" className="text-[11px]">
                Pre-registered claim: {summary.claim === 'safe' ? 'Safe' : 'Better'}
              </Badge>
              <Badge variant="outline" className="text-[11px]">
                {launchModeBadge}
              </Badge>
            </div>
            <p className="text-[11px] text-muted-foreground leading-snug">{summary.combinationRuleSummary}</p>
          </div>
        </div>

        <div
          data-testid="measurement-group-error-rates"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground"
        >
          <span>{summary.falseApproveLabel}</span>
          <span>{summary.falseBlockLabel}</span>
          <span>{summary.guardFalseAlarmLabel}</span>
          {summary.rejectHelpfulLabel && <span>{summary.rejectHelpfulLabel}</span>}
        </div>

        {validShareChips.length > 0 && (
          <div
            data-testid="measurement-group-valid-shares"
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground"
          >
            <span className="font-medium text-foreground">Valid trials:</span>
            {validShareChips.map((chip) => (
              <span key={chip} className="font-mono">
                {chip}
              </span>
            ))}
          </div>
        )}

        {summary.highInvalidTrialWarning && (
          <Alert
            data-testid="measurement-group-invalid-warning"
            className="border-warning/50 bg-warning/10 py-1.5 px-2.5"
          >
            <AlertTriangle className="size-3.5 text-warning-foreground" aria-hidden="true" />
            <AlertDescription className="text-[11px] text-warning-foreground">
              {HIGH_INVALID_TRIAL_WARNING}
            </AlertDescription>
          </Alert>
        )}
      </CardHeader>

      <CardContent className={cn('space-y-2.5', compact ? 'px-3 py-2.5' : 'px-4 py-3')}>
        {summary.status === 'running' ? (
          <div
            data-testid="measurement-group-running"
            className="flex items-start gap-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2.5 text-xs text-muted-foreground"
          >
            <Clock className="size-4 shrink-0 mt-0.5 text-primary" aria-hidden="true" />
            <div className="space-y-1">
              <div className="font-medium text-foreground">
                {summary.rosterDisagreed
                  ? ROSTER_DISAGREEMENT_WAITING_TEXT
                  : summary.rosterMissing
                    ? MISSING_ROSTER_WAITING_TEXT
                    : `Measurement in progress — waiting for ${summary.runningRoles.join(', ')} to finish.`}
              </div>
              {!summary.rosterDisagreed && !summary.rosterMissing && summary.runningRoles.length > 0 && (
                <div data-testid="measurement-group-waiting-approver-hint">{MISSING_ROLE_WAITING_APPROVER_HINT}</div>
              )}
              <div>No provisional verdict is shown until every child suite finishes (no peeking).</div>
              {isLiveRunning && (
                <RunningNote showBar data-testid="measurement-group-running-note">
                  Child suites run in the background — refresh to check for updated status.
                </RunningNote>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {summary.status === 'incomplete' && (
              <Alert
                data-testid="measurement-group-incomplete-notice"
                className={
                  hasIntegrityReviewIncomplete
                    ? 'border-warning/45 bg-warning-subtle/60 py-1.5 px-2.5'
                    : 'border-destructive/40 bg-destructive/5 py-1.5 px-2.5'
                }
              >
                {hasIntegrityReviewIncomplete ? (
                  <AlertTriangle className="size-3.5 text-warning-foreground" aria-hidden="true" />
                ) : (
                  <XCircle className="size-3.5 text-destructive" aria-hidden="true" />
                )}
                <AlertDescription className="text-[11px]">
                  {summary.partialLaunchNotice ? (
                    <>
                      <strong>{escapeInvisibleChars(summary.partialLaunchNotice)}</strong> No partial approval allowed.{' '}
                      {INCOMPLETE_RERUN_RULE}
                    </>
                  ) : (
                    <>
                      <strong>Group Incomplete</strong> — no partial approval allowed. {INCOMPLETE_RERUN_RULE}
                    </>
                  )}
                </AlertDescription>
              </Alert>
            )}

            {/* Line 1 — Decision (value) */}
            <div
              data-testid="measurement-line-decision"
              className="rounded-md border border-border/70 bg-muted/20 px-3 py-2 space-y-1 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-foreground">1. Decision (value):</span>
                  {valueChild ? (
                    <>
                      <StatusBadge
                        tone={childRungTone(valueChild)}
                        icon={isNonVerdictRung(valueChild.rung) ? 'clock' : 'default'}
                      >
                        {valueChild.rungLabel}
                      </StatusBadge>
                      <IntegrityReviewIncompleteBadge
                        cardIncompleteKinds={valueChild.incompleteKinds.join(',')}
                        rung={valueChild.rung}
                      />
                      <BaselineIncompleteBadge
                        cardIncompleteKinds={valueChild.incompleteKinds.join(',')}
                        rung={valueChild.rung}
                      />
                      <McpReplayIncompleteBadge
                        cardMcpReplay={valueChild.mcpReplayRaw}
                        cardIncompleteKinds={valueChild.incompleteKinds.join(',')}
                        rung={valueChild.rung}
                      />
                      {!shouldSuppressReplayEffectFigure(
                        valueChild.mcpReplayRaw,
                        valueChild.incompleteKinds.join(','),
                        valueChild.rung
                      ) && (
                        <span className="font-mono font-medium text-foreground">
                          Value Δ ={' '}
                          {formatDeltaInPoints(valueChild.delta, valueChild.ciLow, valueChild.ciHigh) ?? 'unavailable'}
                        </span>
                      )}
                    </>
                  ) : (
                    <StatusBadge tone="warn">No decision</StatusBadge>
                  )}
                </div>
                {valueChild && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {escapeInvisibleChars(valueChild.runId)}
                  </span>
                )}
              </div>

              {valueChild && (
                <IntegrityReviewIncompleteCallout
                  cardIncompleteKinds={valueChild.incompleteKinds.join(',')}
                  rung={valueChild.rung}
                  reviewQueuesHref={reviewQueuesHref}
                />
              )}
              {valueChild && (
                <BaselineIncompleteCallout
                  cardIncompleteKinds={valueChild.incompleteKinds.join(',')}
                  rung={valueChild.rung}
                />
              )}
              {valueChild?.reviewProvenanceRaw && <ReviewProvenancePill provenance={valueChild.reviewProvenanceRaw} />}
              {valueChild && (
                <McpReplayPanel
                  cardMcpReplay={valueChild.mcpReplayRaw}
                  cardIncompleteKinds={valueChild.incompleteKinds.join(',')}
                  rung={valueChild.rung}
                  verdictLabel={valueChild.rungLabel}
                  compact
                />
              )}

              {valueChild ? (
                <div className="space-y-1 text-[11px] text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                    <span>
                      Claim: <strong className="text-foreground">{summary.claim === 'safe' ? 'Safe' : 'Better'}</strong>
                    </span>
                    {valueChild.marginPts !== null && (
                      <span>
                        Margin: <strong className="text-foreground">{valueChild.marginPts} points</strong>
                      </span>
                    )}
                    {valueChild.sampleSeed !== null ? (
                      <span>
                        {valueChild.tasks !== null ? (
                          <>
                            on <strong className="text-foreground">{valueChild.tasks}</strong> proved{' '}
                            {valueChild.tasks === 1 ? 'task' : 'tasks'} sampled from your offline-testable sessions
                          </>
                        ) : (
                          <>sampled from your offline-testable sessions</>
                        )}{' '}
                        (seed {escapeInvisibleChars(valueChild.sampleSeed)}
                        {valueChild.sampleDraws !== null
                          ? `; ${valueChild.sampleDraws} ${valueChild.sampleDraws === 1 ? 'draw' : 'draws'}`
                          : ''}
                        )
                      </span>
                    ) : (
                      <span>
                        {valueChild.tasks !== null ? (
                          <>
                            on <strong className="text-foreground">{valueChild.tasks}</strong>{' '}
                            {valueChild.tasks === 1 ? 'task' : 'tasks'} from {HAND_PICKED_VALUE_SUITE_TEXT}
                          </>
                        ) : (
                          HAND_PICKED_VALUE_SUITE_TEXT
                        )}
                      </span>
                    )}
                  </div>

                  {valueChild.sampleSeed !== null && valueChild.sampleDraws !== null && valueChild.sampleDraws > 1 && (
                    <div data-testid="measurement-redraw-warning" className="text-warning-foreground font-medium">
                      Warning: {valueChild.sampleDraws} draws recorded for this value suite (multiple draws weaken
                      unbiasedness).
                    </div>
                  )}

                  <div>{BETTER_INTERVAL_CAVEAT}</div>

                  {valueChild.tieNotice ? (
                    <div data-testid="measurement-tie-notice" className="text-foreground font-medium">
                      {escapeInvisibleChars(valueChild.tieNotice)}
                    </div>
                  ) : valueChild.unformattedGateReason ? (
                    <div data-testid="measurement-unformatted-reason" className="space-y-0.5">
                      <div className="font-medium text-foreground">{UNFORMATTED_GATE_REASON_HEADING}</div>
                      <div>{escapeInvisibleChars(valueChild.unformattedGateReason)}</div>
                    </div>
                  ) : null}

                  {valueChild.plannedPower !== null && valueChild.plannedPower < 0.8 && (
                    <div data-testid="measurement-low-power-note" className="text-warning-foreground">
                      a Better here repeats with probability about {valueChild.plannedPower.toFixed(2)} (
                      {Math.round(valueChild.plannedPower * 100)}%).
                    </div>
                  )}

                  {summary.showCrossTimeCaveat && (
                    <div data-testid="measurement-on-change-caveat" className="text-warning-foreground font-medium">
                      {ON_CHANGE_CROSS_TIME_CAVEAT}
                    </div>
                  )}

                  {renderChildCostAndTokenNotes(valueChild)}

                  <AttemptsExplainerBlock
                    testId="measurement-group-value-attempts-explainer"
                    compact
                    className="mt-1"
                    input={{
                      tasks: valueChild.tasks,
                      validTrials: valueChild.validTrials,
                      basePassRate: valueChild.baselinePassAt1 ?? valueChild.passAt1,
                      measuredCiLow: valueChild.ciLow,
                      measuredCiHigh: valueChild.ciHigh,
                      measuredMde: valueChild.mde,
                      margin: valueChild.marginPts !== null ? valueChild.marginPts / 100 : null,
                      cardInformativeTasks: valueChild.cardInformativeTasks,
                      reasons: valueChild.reasons,
                      suppressMeasuredEffect: shouldSuppressReplayEffectFigure(
                        valueChild.mcpReplayRaw,
                        valueChild.incompleteKinds.join(','),
                        valueChild.rung
                      ),
                    }}
                  />
                </div>
              ) : (
                <div className="text-[11px] text-muted-foreground">
                  No value suite was run — diagnostic results never substitute for a value decision.
                </div>
              )}
            </div>

            {/* Line 2 — Guard (guard) */}
            <div
              data-testid="measurement-line-guard"
              className="rounded-md border border-border/70 bg-muted/20 px-3 py-2 space-y-1 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-foreground">2. Guard:</span>
                  {!guardChild ? (
                    <span className="text-muted-foreground">No guard suite run</span>
                  ) : guardChild.rung === 'no_baseline' || guardChild.rung === 'unknown' ? (
                    <>
                      <ShieldAlert className="size-3.5 text-destructive shrink-0" aria-hidden="true" />
                      <StatusBadge tone="bad">{guardChild.rungLabel}</StatusBadge>
                      <Badge
                        variant="outline"
                        className="border-destructive/40 bg-destructive/10 text-destructive text-[10px]"
                      >
                        Blocks approval
                      </Badge>
                    </>
                  ) : guardChild.rung === 'worse' || guardChild.rung === 'broken' ? (
                    <>
                      <ShieldAlert className="size-3.5 text-destructive shrink-0" aria-hidden="true" />
                      <StatusBadge tone="bad">{guardChild.rungLabel}</StatusBadge>
                      <Badge
                        variant="outline"
                        className="border-destructive/40 bg-destructive/10 text-destructive text-[10px]"
                      >
                        Blocks approval
                      </Badge>
                    </>
                  ) : guardChild.rung === 'incomplete' ? (
                    <>
                      <StatusBadge
                        tone={childRungTone(guardChild)}
                        icon={isNonVerdictRung(guardChild.rung) ? 'clock' : 'default'}
                      >
                        {guardChild.rungLabel}
                      </StatusBadge>
                      <IntegrityReviewIncompleteBadge
                        cardIncompleteKinds={guardChild.incompleteKinds.join(',')}
                        rung={guardChild.rung}
                      />
                      <BaselineIncompleteBadge
                        cardIncompleteKinds={guardChild.incompleteKinds.join(',')}
                        rung={guardChild.rung}
                      />
                      <McpReplayIncompleteBadge
                        cardMcpReplay={guardChild.mcpReplayRaw}
                        cardIncompleteKinds={guardChild.incompleteKinds.join(',')}
                        rung={guardChild.rung}
                      />
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="size-3.5 text-success shrink-0" aria-hidden="true" />
                      <span className="text-foreground">{formatGuardClearLine(guardChild.guardCatch15pt)}</span>
                    </>
                  )}
                </div>
                {guardChild && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {escapeInvisibleChars(guardChild.runId)}
                  </span>
                )}
              </div>

              {guardChild && (
                <IntegrityReviewIncompleteCallout
                  cardIncompleteKinds={guardChild.incompleteKinds.join(',')}
                  rung={guardChild.rung}
                  reviewQueuesHref={reviewQueuesHref}
                />
              )}
              {guardChild && (
                <BaselineIncompleteCallout
                  cardIncompleteKinds={guardChild.incompleteKinds.join(',')}
                  rung={guardChild.rung}
                />
              )}
              {guardChild?.reviewProvenanceRaw && <ReviewProvenancePill provenance={guardChild.reviewProvenanceRaw} />}
              {guardChild && (
                <McpReplayPanel
                  cardMcpReplay={guardChild.mcpReplayRaw}
                  cardIncompleteKinds={guardChild.incompleteKinds.join(',')}
                  rung={guardChild.rung}
                  verdictLabel={guardChild.rungLabel}
                  compact
                />
              )}

              {guardChild && (guardChild.rung === 'no_baseline' || guardChild.rung === 'unknown') && (
                <div data-testid="measurement-guard-no-baseline" className="text-[11px] text-destructive">
                  {GUARD_NO_BASELINE_TEXT}
                </div>
              )}

              {guardChild && (guardChild.rung === 'worse' || guardChild.rung === 'broken') && (
                <div className="space-y-0.5 text-[11px] text-destructive">
                  {formatDeltaInPoints(guardChild.delta, guardChild.ciLow, guardChild.ciHigh) && (
                    <div className="font-mono">
                      Guard Δ = {formatDeltaInPoints(guardChild.delta, guardChild.ciLow, guardChild.ciHigh)}
                    </div>
                  )}
                  {guardChild.reasons.length > 0 && (
                    <div>Reason: {escapeInvisibleChars(guardChild.reasons.join('; '))}</div>
                  )}
                </div>
              )}

              {guardChild && renderChildCostAndTokenNotes(guardChild)}
              {!valueChild && guardChild && (
                <AttemptsExplainerBlock
                  testId="measurement-group-guard-attempts-explainer"
                  compact
                  className="mt-1"
                  input={{
                    tasks: guardChild.tasks,
                    validTrials: guardChild.validTrials,
                    basePassRate: guardChild.baselinePassAt1 ?? guardChild.passAt1,
                    measuredCiLow: guardChild.ciLow,
                    measuredCiHigh: guardChild.ciHigh,
                    measuredMde: guardChild.mde,
                    margin: guardChild.marginPts !== null ? guardChild.marginPts / 100 : null,
                    cardInformativeTasks: guardChild.cardInformativeTasks,
                    reasons: guardChild.reasons,
                    suppressMeasuredEffect: shouldSuppressReplayEffectFigure(
                      guardChild.mcpReplayRaw,
                      guardChild.incompleteKinds.join(','),
                      guardChild.rung
                    ),
                  }}
                />
              )}
            </div>

            {/* Line 3 — Diagnostic (diagnostic) */}
            <div
              data-testid="measurement-line-diagnostic"
              className="rounded-md border border-border/70 bg-muted/20 px-3 py-2 space-y-1 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-foreground">3. Diagnostic:</span>
                  {!diagChild ? (
                    <span className="text-muted-foreground">No diagnostic suite run</span>
                  ) : (
                    <>
                      <span className="font-mono text-foreground">
                        {getSuppressedReplayEffectFigureText(
                          diagChild.mcpReplayRaw,
                          diagChild.incompleteKinds.join(','),
                          diagChild.rung
                        ) ?? formatDiagnosticMove(diagChild.delta, diagChild.ciLow, diagChild.ciHigh)}
                      </span>
                      <IntegrityReviewIncompleteBadge
                        cardIncompleteKinds={diagChild.incompleteKinds.join(',')}
                        rung={diagChild.rung}
                      />
                      <BaselineIncompleteBadge
                        cardIncompleteKinds={diagChild.incompleteKinds.join(',')}
                        rung={diagChild.rung}
                      />
                      <McpReplayIncompleteBadge
                        cardMcpReplay={diagChild.mcpReplayRaw}
                        cardIncompleteKinds={diagChild.incompleteKinds.join(',')}
                        rung={diagChild.rung}
                      />
                      {diagChild.integrityBroken && (
                        <Badge
                          variant="outline"
                          className="border-destructive/40 bg-destructive/10 text-destructive text-[10px]"
                        >
                          Blocks approval (integrity failure)
                        </Badge>
                      )}
                      {diagChild.stableTaskBrokenOnly && (
                        <Badge variant="outline" className="text-[10px] text-muted-foreground">
                          Stable-task check only (does not block approval)
                        </Badge>
                      )}
                    </>
                  )}
                </div>
                {diagChild && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {escapeInvisibleChars(diagChild.runId)}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground">{DIAGNOSTIC_ISOLATION_CAVEAT}</div>
              {diagChild && (
                <IntegrityReviewIncompleteCallout
                  cardIncompleteKinds={diagChild.incompleteKinds.join(',')}
                  rung={diagChild.rung}
                  reviewQueuesHref={reviewQueuesHref}
                />
              )}
              {diagChild && (
                <BaselineIncompleteCallout
                  cardIncompleteKinds={diagChild.incompleteKinds.join(',')}
                  rung={diagChild.rung}
                />
              )}
              {diagChild?.reviewProvenanceRaw && <ReviewProvenancePill provenance={diagChild.reviewProvenanceRaw} />}
              {diagChild && (
                <McpReplayPanel
                  cardMcpReplay={diagChild.mcpReplayRaw}
                  cardIncompleteKinds={diagChild.incompleteKinds.join(',')}
                  rung={diagChild.rung}
                  verdictLabel={diagChild.rungLabel}
                  compact
                />
              )}
              {diagChild && renderChildCostAndTokenNotes(diagChild)}
            </div>

            {summary.canApprove && (
              <div className="flex items-center gap-1.5 text-[11px] text-success font-medium pt-0.5">
                <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Meets pre-registered approval rule.</span>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
