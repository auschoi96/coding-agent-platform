import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  computeAttemptsExplainer,
  type AttemptsExplainerInput,
  type AttemptsExplainerSummary,
} from '../../../shared/attempts-explainer';

function formatExpectedRangeText(summary: AttemptsExplainerSummary): string {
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
  className,
  testId = 'attempts-explainer-block',
}: {
  input: AttemptsExplainerInput;
  compact?: boolean;
  className?: string;
  testId?: string;
}) {
  const summary = computeAttemptsExplainer(input);
  if (!summary) return null;

  return (
    <div
      data-testid={testId}
      data-hygiene-met={summary.meetsHygieneFloor ? 'true' : 'false'}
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
          data-testid={`${testId}-hygiene`}
          className={cn(
            'inline-flex items-center gap-1 font-medium tabular-nums',
            summary.meetsHygieneFloor ? 'text-success' : 'text-warning-foreground'
          )}
        >
          {summary.meetsHygieneFloor ? (
            <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>{summary.hygieneLabel}</span>
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
        <span data-testid={`${testId}-size`}>
          <strong className="text-foreground">Per arm:</strong>{' '}
          <span className="font-mono text-foreground">{summary.sizeLabel}</span>
        </span>
        <span data-testid={`${testId}-range`}>
          <strong className="text-foreground">Expected ±range:</strong>{' '}
          <span className="font-mono text-foreground">{formatExpectedRangeText(summary)}</span>
        </span>
        <span data-testid={`${testId}-mde`}>
          <strong className="text-foreground">Smallest lift it can confirm:</strong>{' '}
          <span className="font-mono text-foreground">{formatConfirmableLiftText(summary)}</span>
        </span>
      </div>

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
