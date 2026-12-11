import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  computeAttemptsExplainer,
  type AttemptsExplainerInput,
  type AttemptsExplainerSummary,
} from '../../../shared/attempts-explainer';

function formatSignedPts(v: number): string {
  const normalized = Math.abs(v) < 0.05 ? 0 : v;
  const sign = normalized > 0 ? '+' : '';
  return `${sign}${normalized.toFixed(1)}`;
}

function formatMeasuredIntervalText(summary: AttemptsExplainerSummary): string {
  if (summary.measuredCiLowPts === null || summary.measuredCiHighPts === null) return 'unavailable';
  const bounds = `${formatSignedPts(summary.measuredCiLowPts)} to ${formatSignedPts(summary.measuredCiHighPts)} pts`;
  if (summary.measuredHalfWidthPts !== null) {
    return `${bounds} (±${summary.measuredHalfWidthPts.toFixed(1)} pts)`;
  }
  return bounds;
}

function formatPlanningRangeText(summary: AttemptsExplainerSummary): string {
  if (summary.expectedRangePts === null) {
    return summary.basePassRateSource === 'boundary' && summary.basePassRatePct !== null
      ? `unavailable at ${summary.basePassRatePct}% boundary pass rate`
      : 'unavailable';
  }
  if (summary.basePassRateSource === 'observed' && summary.basePassRatePct !== null) {
    return `±${summary.expectedRangePts.toFixed(1)} pts (at ${summary.basePassRatePct}% base pass rate)`;
  }
  return `±${summary.expectedRangePts.toFixed(1)} pts (at 50% worst-case base rate)`;
}

function formatConfirmableLiftText(summary: AttemptsExplainerSummary): string {
  if (summary.confirmableLiftPts === null) {
    return summary.basePassRateSource === 'boundary' ? 'unavailable at boundary pass rate' : 'unavailable';
  }
  if (summary.confirmableLiftSource === 'measured_mde') {
    return `${summary.confirmableLiftPts.toFixed(1)} pts (measured MDE)`;
  }
  if (summary.confirmableLiftSource === 'worst_case_50') {
    return `${summary.confirmableLiftPts.toFixed(1)} pts (80% power, 50% base rate)`;
  }
  return `${summary.confirmableLiftPts.toFixed(1)} pts (80% power)`;
}

export function AttemptsExplainerBlock({
  input,
  compact = false,
  inlineSummary = false,
  className,
  testId = 'attempts-explainer-block',
}: {
  input: AttemptsExplainerInput;
  compact?: boolean;
  /** Cut 5: render as one compact line plus an info button that reveals the full method details on click. */
  inlineSummary?: boolean;
  className?: string;
  testId?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = computeAttemptsExplainer(input);
  if (!summary) return null;

  const hasMeasuredRange = summary.rangeSource === 'measured_ci';
  const hasMeasuredMde = summary.confirmableLiftSource === 'measured_mde';
  const hasPlanningRange = summary.rangeSource === 'normal_approx' || summary.rangeSource === 'worst_case_50';
  const hasPlanningMde =
    summary.confirmableLiftSource === 'normal_approx' || summary.confirmableLiftSource === 'worst_case_50';
  // Keep any planning estimate visibly apart from measured gate figures when a post-run row has measured MDE but no CI.
  const splitMeasuredFromPlanning = !summary.suppressed && hasMeasuredMde && hasPlanningRange;

  if (inlineSummary) {
    return (
      <div
        data-testid={testId}
        data-safe-floor-met={summary.meetsSafeCheckFloor ? 'true' : 'false'}
        data-suppressed={summary.suppressed ? 'true' : 'false'}
        className={cn('min-w-0 space-y-2 text-xs text-muted-foreground', className)}
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 tabular-nums">
          <span data-testid={`${testId}-size`} className="text-foreground font-medium">
            {summary.sizeLabel}
          </span>
          {!summary.suppressed && summary.confirmableLiftPts !== null && (
            <>
              <span aria-hidden="true">·</span>
              <span data-testid={`${testId}-mde`}>
                Smallest confirmable lift:{' '}
                <strong className="text-foreground">{formatConfirmableLiftText(summary)}</strong>
              </span>
            </>
          )}
          <button
            type="button"
            data-testid={`${testId}-info-toggle`}
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer"
          >
            <Info className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Why this many attempts</span>
          </button>
        </div>

        {expanded && (
          <div
            data-testid={`${testId}-details`}
            className="rounded-md border border-border/70 bg-muted/20 px-3 py-2.5 space-y-1.5 text-xs leading-snug text-muted-foreground"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span
                data-testid={`${testId}-safe-floor`}
                className={cn(
                  'inline-flex items-center gap-1 font-medium tabular-nums',
                  summary.meetsSafeCheckFloor ? 'text-success' : 'text-warning-foreground'
                )}
              >
                {summary.meetsSafeCheckFloor ? (
                  <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{summary.safeCheckLabel}</span>
              </span>
            </div>

            {summary.suppressed ? (
              <div data-testid={`${testId}-suppressed`}>
                Effect range and confirmable lift are withheld while this run is suppressed.
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
                {hasMeasuredRange && (
                  <span data-testid={`${testId}-range`}>
                    <strong className="text-foreground">Measured 95% interval:</strong>{' '}
                    <span className="text-foreground">{formatMeasuredIntervalText(summary)}</span>
                  </span>
                )}
                {!splitMeasuredFromPlanning && !hasMeasuredRange && (
                  <span data-testid={`${testId}-range`}>
                    <strong className="text-foreground">Expected ±range (planning estimate):</strong>{' '}
                    <span className="text-foreground">{formatPlanningRangeText(summary)}</span>
                  </span>
                )}
                {splitMeasuredFromPlanning && (
                  <span data-testid={`${testId}-range`}>
                    <strong className="text-foreground">Planning ±range (separate from measured MDE):</strong>{' '}
                    <span className="text-foreground">{formatPlanningRangeText(summary)}</span>
                  </span>
                )}
              </div>
            )}

            {summary.planningEstimateNote && (
              <div data-testid={`${testId}-planning-note`}>Note: {summary.planningEstimateNote}.</div>
            )}

            {summary.mdeCaveat?.active && summary.mdeCaveat.message && (
              <div
                data-testid={`${testId}-mde-caveat`}
                className="flex items-start gap-1.5 text-warning-foreground font-medium"
              >
                <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{summary.mdeCaveat.message}</span>
              </div>
            )}

            <div data-testid={`${testId}-takeaway`}>{summary.tasksBeatAttemptsNote}</div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      data-safe-floor-met={summary.meetsSafeCheckFloor ? 'true' : 'false'}
      data-suppressed={summary.suppressed ? 'true' : 'false'}
      className={cn(
        'min-w-0 rounded-md border border-border/70 bg-muted/20 text-[11px] leading-snug text-muted-foreground',
        compact ? 'px-2.5 py-2 space-y-1' : 'px-3 py-2.5 space-y-1.5',
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Info className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>Why this many attempts</span>
        </span>
        <span
          data-testid={`${testId}-safe-floor`}
          className={cn(
            'inline-flex items-center gap-1 font-medium tabular-nums',
            summary.meetsSafeCheckFloor ? 'text-success' : 'text-warning-foreground'
          )}
        >
          {summary.meetsSafeCheckFloor ? (
            <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>{summary.safeCheckLabel}</span>
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
        <span data-testid={`${testId}-size`}>
          <strong className="text-foreground">Per arm:</strong>{' '}
          <span className="font-mono text-foreground">{summary.sizeLabel}</span>
        </span>

        {summary.suppressed ? (
          <span data-testid={`${testId}-suppressed`} className="text-muted-foreground">
            Effect range and confirmable lift are withheld while this run is suppressed.
          </span>
        ) : (
          <>
            {hasMeasuredRange && (
              <span data-testid={`${testId}-range`}>
                <strong className="text-foreground">Measured 95% interval:</strong>{' '}
                <span className="font-mono text-foreground">{formatMeasuredIntervalText(summary)}</span>
              </span>
            )}
            {!splitMeasuredFromPlanning && !hasMeasuredRange && (
              <span data-testid={`${testId}-range`}>
                <strong className="text-foreground">Expected ±range (planning estimate):</strong>{' '}
                <span className="font-mono text-foreground">{formatPlanningRangeText(summary)}</span>
              </span>
            )}
            <span data-testid={`${testId}-mde`}>
              <strong className="text-foreground">
                {hasPlanningMde ? 'Smallest lift it can confirm (planning estimate):' : 'Smallest lift it can confirm:'}
              </strong>{' '}
              <span className="font-mono text-foreground">{formatConfirmableLiftText(summary)}</span>
            </span>
          </>
        )}
      </div>

      {splitMeasuredFromPlanning && (
        <div
          data-testid={`${testId}-planning-separate`}
          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-border/50 pt-1 tabular-nums"
        >
          <span data-testid={`${testId}-range`}>
            <strong className="text-foreground">Planning ±range (separate from measured MDE):</strong>{' '}
            <span className="font-mono text-foreground">{formatPlanningRangeText(summary)}</span>
          </span>
        </div>
      )}

      {summary.planningEstimateNote && (
        <div data-testid={`${testId}-planning-note`} className="text-[10.5px] text-muted-foreground">
          Note: {summary.planningEstimateNote}.
        </div>
      )}

      {summary.mdeCaveat?.active && summary.mdeCaveat.message && (
        <div
          data-testid={`${testId}-mde-caveat`}
          className="flex items-start gap-1.5 text-warning-foreground font-medium"
        >
          <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{summary.mdeCaveat.message}</span>
        </div>
      )}

      <div data-testid={`${testId}-takeaway`} className="text-muted-foreground">
        {summary.tasksBeatAttemptsNote}
      </div>
    </div>
  );
}
