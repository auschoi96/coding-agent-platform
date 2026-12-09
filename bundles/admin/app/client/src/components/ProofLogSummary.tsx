import { Badge } from '@databricks/appkit-ui/react';
import { ShieldCheck } from 'lucide-react';
import { ExternalLink, StatusBadge } from '@/components/ui';
import { escapeInvisibleChars, type Tone } from '@/lib/format';
import {
  formatProofMetricValue,
  proofPointLabel,
  proofPointTone,
  resolveProofPointsSummary,
} from '@/lib/proof-summary';
import type { ParsedGenerateSummary } from '../../../shared/benchmark-types';

export function ProofLogSummary({
  summary,
  jobRunUrl,
  showMetrics = true,
  showJobLink = true,
}: {
  summary: ParsedGenerateSummary;
  jobRunUrl?: string | null;
  showMetrics?: boolean;
  showJobLink?: boolean;
}) {
  const pts = resolveProofPointsSummary(summary);
  const integrityTone: Tone = pts.integrity === 'pass' ? 'good' : pts.integrity === 'fail' ? 'bad' : 'neutral';
  const integrityLabel = pts.integrity === 'pass' ? 'Pass' : pts.integrity === 'fail' ? 'Fail' : 'Unknown';

  return (
    <div
      data-testid="proof-log-summary"
      className="rounded-md border border-border/70 bg-background/80 p-2.5 space-y-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">Proof summary</span>
        {showJobLink && jobRunUrl && (
          <span data-testid="proof-open-job-link">
            <ExternalLink href={jobRunUrl}>Open Databricks Job run</ExternalLink>
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2" data-testid="proof-points-grid">
        {(
          [
            ['good', pts.good],
            ['weak', pts.weak],
            ['nop', pts.nop],
          ] as const
        ).map(([name, pt]) => (
          <div
            key={name}
            data-testid={`proof-point-${name}`}
            className="rounded border border-border/60 bg-muted/20 px-2 py-1.5 space-y-0.5"
          >
            <div className="font-mono text-[11px] text-muted-foreground">{name}</div>
            <div className="flex items-center gap-1">
              <StatusBadge tone={proofPointTone(pt.status)}>{proofPointLabel(pt)}</StatusBadge>
            </div>
            {pt.detail && <div className="text-[10.5px] text-destructive break-words">{pt.detail}</div>}
          </div>
        ))}
        <div
          data-testid="proof-point-integrity"
          className="rounded border border-border/60 bg-muted/20 px-2 py-1.5 space-y-0.5"
        >
          <div className="font-mono text-[11px] text-muted-foreground">integrity</div>
          <div className="flex items-center gap-1">
            <StatusBadge tone={integrityTone}>{integrityLabel}</StatusBadge>
          </div>
          {pts.integrityDetail && (
            <div className="text-[10.5px] text-destructive break-words">{pts.integrityDetail}</div>
          )}
        </div>
      </div>

      {showMetrics && summary.metrics && summary.metrics.length > 0 && (
        <div className="space-y-1" data-testid="proof-summary-metrics">
          <div className="text-[11px] font-medium text-muted-foreground">Per-metric proof values</div>
          <div className="flex flex-wrap gap-1.5">
            {summary.metrics.map((m) => (
              <Badge
                key={m.name}
                variant="outline"
                className="font-mono text-[11px] font-normal"
                data-testid={`proof-metric-${m.name}`}
              >
                {escapeInvisibleChars(m.name)}: good {formatProofMetricValue(m, m.good)} · weak{' '}
                {formatProofMetricValue(m, m.weak)} · nop {formatProofMetricValue(m, m.nop)}
              </Badge>
            ))}
          </div>
        </div>
      )}

      {summary.oracleOffDiskLine && (
        <div
          data-testid="proof-oracle-off-disk"
          className="flex items-center gap-1.5 rounded border border-success/30 bg-success/10 px-2 py-1 font-mono text-[11px] text-foreground"
        >
          <ShieldCheck className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <span className="break-all">{summary.oracleOffDiskLine}</span>
        </div>
      )}

      {summary.proofErrors && summary.proofErrors.length > 0 && (
        <ul data-testid="proof-summary-errors" className="list-disc pl-4 space-y-0.5 text-[11px] text-destructive">
          {summary.proofErrors.map((err) => (
            <li key={err}>{err}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
