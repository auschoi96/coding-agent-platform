import { Alert, AlertDescription, Badge, Card, CardContent, CardHeader, CardTitle } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Clock, FlaskConical, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { escapeInvisibleChars, type Tone } from '@/lib/format';
import {
  BETTER_INTERVAL_CAVEAT,
  DIAGNOSTIC_ISOLATION_CAVEAT,
  HIGH_INVALID_TRIAL_WARNING,
  INCOMPLETE_RERUN_RULE,
  ON_CHANGE_CROSS_TIME_CAVEAT,
  formatDeltaInPoints,
  formatDiagnosticMove,
  formatGuardClearLine,
  type GateRung,
  type MeasurementChildSummary,
  type MeasurementGroupSummary,
} from '../../../shared/measurement-group';
import { cn } from '@/lib/utils';

function groupHeaderMeta(status: MeasurementGroupSummary['status']): {
  label: string;
  tone: Tone;
  borderClass: string;
} {
  switch (status) {
    case 'approve':
      return { label: 'Approve-eligible', tone: 'good', borderClass: 'border-l-success' };
    case 'blocked':
      return { label: 'Blocked', tone: 'bad', borderClass: 'border-l-destructive' };
    case 'incomplete':
      return { label: 'Incomplete', tone: 'bad', borderClass: 'border-l-destructive' };
    case 'running':
      return { label: 'Running', tone: 'neutral', borderClass: 'border-l-border' };
    case 'no_decision':
      return { label: 'No decision', tone: 'warn', borderClass: 'border-l-warning' };
  }
}

function rungTone(rung: GateRung): Tone {
  if (rung === 'better' || rung === 'safe') return 'good';
  if (rung === 'worse' || rung === 'broken' || rung === 'incomplete') return 'bad';
  if (rung === 'inconclusive' || rung === 'no_breakage') return 'warn';
  return 'neutral';
}

function formatValidTrialShare(child: MeasurementChildSummary): string | null {
  if (child.validTrials === null || child.excludedTrials === null) return null;
  const total = child.validTrials + child.excludedTrials;
  if (total <= 0) return null;
  const pctValid = Math.round((child.validTrials / total) * 100);
  return `${child.role}: ${child.validTrials}/${total} valid (${pctValid}%)`;
}

/**
 * E8 (v2) 3-line gate card: strictly renders Group Header +
 *   Line 1 — Decision (`value`)
 *   Line 2 — Guard (`guard`)
 *   Line 3 — Diagnostic (`diagnostic`)
 * Enforces no-peeking (zero provisional verdicts while any child is running) and all
 * statistical wording invariants from `design-E8.md` v2 Section 3.
 */
export function MeasurementGroupCard({
  summary,
  compact = false,
}: {
  summary: MeasurementGroupSummary;
  compact?: boolean;
}) {
  const header = groupHeaderMeta(summary.status);
  const validShareChips = summary.children.map((c) => formatValidTrialShare(c)).filter((s): s is string => s !== null);

  const valueChild = summary.valueChild;
  const guardChild = summary.guardChild;
  const diagChild = summary.diagnosticChild;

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
              <StatusBadge tone={header.tone}>{header.label}</StatusBadge>
              <Badge variant="outline" className="text-[11px]">
                Pre-registered claim: {summary.claim === 'safe' ? 'Safe' : 'Better'}
              </Badge>
              <Badge variant="outline" className="text-[11px]">
                {summary.launchMode === 'on_change' ? 'on-change (cross-time)' : 'Measure it first (same-window)'}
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
          <span aria-hidden="true">·</span>
          <span>{summary.falseBlockLabel}</span>
          {summary.rejectHelpfulLabel && (
            <>
              <span aria-hidden="true">·</span>
              <span>{summary.rejectHelpfulLabel}</span>
            </>
          )}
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
                Measurement in progress — waiting for {summary.runningRoles.join(', ')} to finish.
              </div>
              <div>No provisional verdict is shown until every child suite finishes (no peeking).</div>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {summary.status === 'incomplete' && (
              <Alert
                data-testid="measurement-group-incomplete-notice"
                className="border-destructive/40 bg-destructive/5 py-1.5 px-2.5"
              >
                <XCircle className="size-3.5 text-destructive" aria-hidden="true" />
                <AlertDescription className="text-[11px]">
                  <strong>Group Incomplete</strong> — no partial approval allowed. {INCOMPLETE_RERUN_RULE}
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
                      <StatusBadge tone={rungTone(valueChild.rung)}>{valueChild.rungLabel}</StatusBadge>
                      <span className="font-mono font-medium text-foreground">
                        Value Δ ={' '}
                        {formatDeltaInPoints(valueChild.delta, valueChild.ciLow, valueChild.ciHigh) ?? 'unavailable'}
                      </span>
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

              {valueChild ? (
                <div className="space-y-1 text-[11px] text-muted-foreground">
                  <div>
                    Claim: <strong className="text-foreground">{summary.claim === 'safe' ? 'Safe' : 'Better'}</strong>
                    {valueChild.marginPts !== null && (
                      <>
                        {' '}
                        · Margin: <strong className="text-foreground">{valueChild.marginPts} points</strong>
                      </>
                    )}
                    {valueChild.tasks !== null && (
                      <>
                        {' '}
                        · on <strong className="text-foreground">{valueChild.tasks}</strong> proved{' '}
                        {valueChild.tasks === 1 ? 'task' : 'tasks'} sampled from your offline-testable sessions
                        {(valueChild.sampleSeed !== null || valueChild.sampleDraws !== null) && (
                          <>
                            {' '}
                            (seed {escapeInvisibleChars(valueChild.sampleSeed ?? 'recorded')}
                            {valueChild.sampleDraws !== null
                              ? `; ${valueChild.sampleDraws} ${valueChild.sampleDraws === 1 ? 'draw' : 'draws'}`
                              : ''}
                            )
                          </>
                        )}
                      </>
                    )}
                  </div>

                  {valueChild.sampleDraws !== null && valueChild.sampleDraws > 1 && (
                    <div data-testid="measurement-redraw-warning" className="text-warning-foreground font-medium">
                      Warning: {valueChild.sampleDraws} draws recorded for this value suite (multiple draws weaken
                      unbiasedness).
                    </div>
                  )}

                  <div>{BETTER_INTERVAL_CAVEAT}</div>

                  {valueChild.tieNotice && (
                    <div data-testid="measurement-tie-notice" className="text-foreground font-medium">
                      {escapeInvisibleChars(valueChild.tieNotice)}
                    </div>
                  )}

                  {valueChild.plannedPower !== null && valueChild.plannedPower < 0.8 && (
                    <div data-testid="measurement-low-power-note" className="text-warning-foreground">
                      a Better here repeats with probability about {valueChild.plannedPower.toFixed(2)} (
                      {Math.round(valueChild.plannedPower * 100)}%).
                    </div>
                  )}

                  {summary.launchMode === 'on_change' && (
                    <div data-testid="measurement-on-change-caveat" className="text-warning-foreground font-medium">
                      {ON_CHANGE_CROSS_TIME_CAVEAT}
                    </div>
                  )}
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
                        {formatDiagnosticMove(diagChild.delta, diagChild.ciLow, diagChild.ciHigh)}
                      </span>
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
