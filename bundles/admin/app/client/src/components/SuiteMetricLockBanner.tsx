import { useState } from 'react';
import { Alert, AlertDescription, AlertTitle, Badge, Button } from '@databricks/appkit-ui/react';
import { Lock, LockOpen, RotateCcw } from 'lucide-react';
import { Failed } from '@/components/ui';
import { DISCARD_DRAFT_BASELINE_LABEL, type SuiteMetricLockSummary } from '../../../shared/metric-lock';
import type { DiscardDraftBaselineResponse } from '../../../shared/benchmark-types';

export function SuiteMetricLockBanner({
  suiteName,
  metricLock,
  onDiscarded,
}: {
  suiteName: string;
  metricLock: SuiteMetricLockSummary;
  onDiscarded?: (res: DiscardDraftBaselineResponse) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discardPreview, setDiscardPreview] = useState<DiscardDraftBaselineResponse | null>(null);

  const handleDiscard = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/cc/benchmarks/suites/${encodeURIComponent(suiteName)}/discard-draft-baseline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CAP-Request': '1' },
        body: JSON.stringify({}),
      });
      const raw = (await r.json().catch(() => null)) as (DiscardDraftBaselineResponse & { error?: string }) | null;
      if (!r.ok || !raw || !Array.isArray(raw.removedRunIds)) {
        setError(raw?.error ?? `Could not prepare draft baseline discard (HTTP ${r.status}).`);
        return;
      }
      setDiscardPreview(raw);
      onDiscarded?.(raw);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!metricLock.locked) {
    return (
      <div
        data-testid={`suite-metric-lock-${suiteName}`}
        className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"
      >
        <LockOpen className="size-3 shrink-0" aria-hidden="true" />
        <span>Metrics unlocked</span>
        {metricLock.lockedMetrics.length > 0 && <span>({metricLock.lockedMetrics.length} declared)</span>}
      </div>
    );
  }

  return (
    <Alert
      data-testid={`suite-metric-lock-${suiteName}`}
      className={
        metricLock.status === 'locked_change_set'
          ? 'border-border bg-muted/25 py-2'
          : 'border-warning/50 bg-warning/10 py-2'
      }
    >
      <Lock className="size-3.5" />
      <AlertTitle className="text-xs font-semibold flex flex-wrap items-center gap-2">
        <span>
          {metricLock.status === 'locked_change_set'
            ? `Metrics locked — ${suiteName} (linked to change set)`
            : `Metrics locked — ${suiteName} (draft baseline, unlinked)`}
        </span>
        {metricLock.lockedMetrics.length > 0 && (
          <Badge variant="outline" className="text-[10px] font-mono">
            {metricLock.lockedMetrics.length} {metricLock.lockedMetrics.length === 1 ? 'metric' : 'metrics'}
          </Badge>
        )}
      </AlertTitle>
      <AlertDescription className="text-[11px] space-y-2 leading-relaxed">
        <div>{metricLock.summaryText}</div>
        {metricLock.lockedMetrics.length > 0 && (
          <div className="flex flex-wrap gap-1.5" data-testid={`suite-locked-metrics-${suiteName}`}>
            {metricLock.lockedMetrics.map((m) => (
              <Badge key={m.metricName} variant="secondary" className="font-mono text-[10px]">
                {m.metricName} ({m.metricSpecSha256.slice(0, 8)})
              </Badge>
            ))}
          </div>
        )}
        {metricLock.canDiscardDraftBaseline && (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={`discard-draft-baseline-btn-${suiteName}`}
              disabled={busy}
              onClick={() => void handleDiscard()}
            >
              <RotateCcw className="size-3 mr-1.5" aria-hidden="true" />
              {busy ? 'Preparing discard…' : DISCARD_DRAFT_BASELINE_LABEL}
            </Button>
          </div>
        )}
        {error && <Failed error={error} />}
        {discardPreview && (
          <div
            data-testid={`discard-draft-baseline-preview-${suiteName}`}
            className="rounded border border-border bg-background p-2 space-y-1.5 text-[11px]"
          >
            <div className="font-medium text-foreground">
              Ready to remove {discardPreview.removedRunIds.join(', ')} from <code>accepted.yaml</code> (
              {discardPreview.remainingCount} remaining)
            </div>
            <div className="text-muted-foreground">{discardPreview.nextStep}</div>
            <pre className="rounded bg-muted/40 p-2 font-mono text-[10px] overflow-x-auto">
              {discardPreview.updatedAcceptedYaml}
            </pre>
          </div>
        )}
      </AlertDescription>
    </Alert>
  );
}
