import { Button, Skeleton } from '@databricks/appkit-ui/react';
import { AlertTriangle, ArrowDown, CheckCircle2 } from 'lucide-react';
import { SidePanel, type FocusableElement } from '@/components/kit';
import { StatusBadge } from '@/components/ui';
import { UsageRollupStamp } from '@/components/UsageRollupStamp';
import { count, formatHarnessDisplayName, money, ratio } from '@/lib/format';
import type { UsageRollupFreshness } from '@/lib/usage-rollup-freshness';
import { DRIFT_BADGE_LABEL, type PartModelServiceRow } from '../../../shared/parts-types';

export interface ModelServiceUsageMetrics {
  requests: number | null;
  succeeded: number | null;
  throttled: number | null;
  server_errors: number | null;
  worst_daily_p95_ms: number | null;
  list_cost: number | null;
  currency_code?: string | null;
}

export interface ModelDetailSheetProps {
  row: PartModelServiceRow | null;
  usage: ModelServiceUsageMetrics | null;
  usageLoading: boolean;
  usageError: string | null;
  usageFreshness?: UsageRollupFreshness | null;
  returnFocusTo?: FocusableElement | null;
  onClose: () => void;
  onMeasure: (row: PartModelServiceRow) => void;
  onRollback: (row: PartModelServiceRow) => void;
  onKillOrRestore: (row: PartModelServiceRow) => void;
}

function modelStatusMeta(row: PartModelServiceRow): {
  label: string;
  tone: 'good' | 'warn' | 'bad' | 'neutral';
} {
  if (row.killed) return { label: 'Off', tone: 'bad' };
  if (row.hasDrift) return { label: DRIFT_BADGE_LABEL, tone: 'bad' };
  if (row.healthStatus === 'live') return { label: 'Live', tone: 'good' };
  if (row.healthStatus === 'uc_only') return { label: 'Unlisted', tone: 'warn' };
  if (row.healthStatus === 'unknown') return { label: 'Unknown', tone: 'neutral' };
  return { label: 'Config-only', tone: 'warn' };
}

/**
 * Kit §9.3 Model detail side panel (`board-model-detail-panel.png`), built on the kit `SidePanel` primitive:
 * - Routing boxes (primary, fallback) + live-vs-repo match (or explicit drift diff).
 * - Last 7 days as four numbers (Requests, Success, p95 worst day, Cost list price — "Unknown" when unpriced, never $0).
 * - Actions: "Measure a change to this model" (navy), "Roll back to an earlier version" (outline),
 *   and Kill switch at the bottom in Maroon ("Turn off" / "Turn on").
 */
export function ModelDetailSheet({
  row,
  usage,
  usageLoading,
  usageError,
  usageFreshness = null,
  returnFocusTo,
  onClose,
  onMeasure,
  onRollback,
  onKillOrRestore,
}: ModelDetailSheetProps) {
  if (!row) return null;

  const status = modelStatusMeta(row);
  const listedNames = row.listedInHarnesses.map(formatHarnessDisplayName);
  const listedSummary = row.isAdminOnly
    ? 'Admin only'
    : listedNames.length > 0
      ? `Listed for ${listedNames.join(', ')}`
      : 'Not listed in harnesses';

  const primaryModel =
    row.live?.destinations[0] ??
    (row.healthStatus === 'unknown' ? "Couldn't read live routing" : 'Not in live Unity Catalog');
  const fallbackModel =
    row.live?.fallbacks[0] ??
    (row.healthStatus === 'unknown' ? "Couldn't read live routing" : 'No fallback configured');
  const matchesRepo = !row.hasDrift && Boolean(row.live) && row.repo.present;

  const awaitingRollup = usageFreshness?.status === 'awaiting';
  const requestsVal = usageError ? 'Unknown' : usage ? count(usage.requests) : awaitingRollup ? '—' : '0';
  const successVal = usageError ? 'Unknown' : usage ? ratio(usage.succeeded, usage.requests) : '—';
  const p95Val = usageError
    ? 'Unknown'
    : usage && usage.worst_daily_p95_ms !== null && usage.worst_daily_p95_ms !== undefined
      ? `${(usage.worst_daily_p95_ms / 1000).toFixed(1)} s`
      : '—';
  const costVal = usageError
    ? 'Unknown'
    : usage && usage.list_cost !== null && usage.list_cost !== undefined
      ? money(usage.list_cost, usage.currency_code)
      : usage && (usage.requests ?? 0) > 0
        ? 'Unknown'
        : '—';

  return (
    <SidePanel
      open={Boolean(row)}
      onOpenChange={(next) => !next && onClose()}
      returnFocusTo={returnFocusTo}
      title={row.shortName}
      titleMono
      statusChip={<StatusBadge tone={status.tone}>{status.label}</StatusBadge>}
      subtitle={listedSummary}
      primaryAction={
        !row.isAdminOnly ? (
          <Button
            type="button"
            variant="default"
            className="w-full"
            data-testid={`model-detail-measure-${row.shortName}`}
            onClick={() => onMeasure(row)}
          >
            Measure a change to this model
          </Button>
        ) : undefined
      }
      secondaryActions={
        <Button
          type="button"
          variant="outline"
          className="w-full"
          data-testid={`model-detail-rollback-${row.shortName}`}
          onClick={() => onRollback(row)}
        >
          Roll back to an earlier version
        </Button>
      }
      destructiveSection={{
        title: 'Kill switch',
        description: row.killed
          ? 'This service is off. Turn it back on to allow calls again.'
          : 'Blocks every call to this service until you restore it.',
        actionLabel: row.killed ? 'Turn on' : 'Turn off',
        onAction: () => onKillOrRestore(row),
      }}
    >
      <div data-testid={`model-detail-sheet-${row.shortName}`} className="space-y-5">
        {/* Routing boxes */}
        <section aria-label="Routing" className="space-y-2.5">
          <h3 className="text-xs font-semibold text-foreground">Routing</h3>
          <div className="rounded-lg border border-border bg-card px-3.5 py-2.5 space-y-1">
            <div className="text-xs text-muted-foreground">Primary</div>
            <div className="font-mono text-xs font-medium text-foreground break-all">{primaryModel}</div>
          </div>
          <div className="flex items-center gap-1.5 pl-1 text-xs text-muted-foreground">
            <ArrowDown className="size-3.5 shrink-0" aria-hidden="true" />
            <span>falls back to</span>
          </div>
          <div className="rounded-lg border border-border bg-card px-3.5 py-2.5 space-y-1">
            <div className="text-xs text-muted-foreground">Fallback</div>
            <div className="font-mono text-xs font-medium text-foreground break-all">{fallbackModel}</div>
          </div>

          {matchesRepo ? (
            <div className="flex items-center gap-2 pt-1 text-xs text-foreground">
              <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
              <span>Live routing matches the repo</span>
            </div>
          ) : row.healthStatus === 'unknown' && !row.hasDrift ? (
            <div
              data-testid={`model-detail-unknown-${row.shortName}`}
              className="rounded-lg border border-border bg-muted/30 p-3 space-y-1.5 text-xs"
            >
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                <AlertTriangle className="size-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
                <span>Couldn&apos;t read live routing from Unity Catalog</span>
              </div>
              {row.repo.present && (
                <div className="text-muted-foreground break-all">
                  Repo primary:{' '}
                  <code className="font-mono text-foreground">{row.repo.destinations.join(', ') || '—'}</code>
                  {row.repo.fallbacks.length > 0 && (
                    <>
                      {' '}
                      Fallback: <code className="font-mono text-foreground">{row.repo.fallbacks.join(', ')}</code>
                    </>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div
              data-testid={`model-detail-drift-${row.shortName}`}
              className="rounded-lg border border-destructive/40 bg-destructive-subtle/50 p-3 space-y-1.5 text-xs"
            >
              <div className="flex items-center gap-1.5 font-semibold text-destructive">
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{row.hasDrift ? DRIFT_BADGE_LABEL : 'Live routing differs from repo'}</span>
              </div>
              {row.driftSummary && <div className="font-mono text-destructive break-all">{row.driftSummary}</div>}
              {row.repo.present && (
                <div className="text-muted-foreground break-all">
                  Repo primary:{' '}
                  <code className="font-mono text-foreground">{row.repo.destinations.join(', ') || '—'}</code>
                  {row.repo.fallbacks.length > 0 && (
                    <>
                      {' '}
                      Fallback: <code className="font-mono text-foreground">{row.repo.fallbacks.join(', ')}</code>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          {row.live?.error && <div className="text-xs text-destructive break-words">{row.live.error}</div>}
        </section>

        {/* Last 7 days: 2x2 stat grid */}
        <section aria-label="Last 7 days" className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">Last 7 days</h3>
            {usageFreshness && <UsageRollupStamp freshness={usageFreshness} testId="model-detail-rollup-stamp" />}
          </div>
          <div className="grid grid-cols-2 rounded-lg border border-border bg-card overflow-hidden">
            <div className="border-b border-r border-rule p-3.5 space-y-1">
              <div className="text-xs text-muted-foreground">Requests</div>
              <div className="text-base font-semibold tabular-nums text-foreground">
                {usageLoading ? <Skeleton className="h-6 w-16" aria-label="Loading Requests" /> : requestsVal}
              </div>
            </div>
            <div className="border-b border-rule p-3.5 space-y-1">
              <div className="text-xs text-muted-foreground">Success</div>
              <div className="text-base font-semibold tabular-nums text-foreground">
                {usageLoading ? <Skeleton className="h-6 w-14" aria-label="Loading Success" /> : successVal}
              </div>
            </div>
            <div className="border-r border-rule p-3.5 space-y-1">
              <div className="text-xs text-muted-foreground">p95, worst day</div>
              <div className="text-base font-semibold tabular-nums text-foreground">
                {usageLoading ? <Skeleton className="h-6 w-16" aria-label="Loading p95, worst day" /> : p95Val}
              </div>
            </div>
            <div className="p-3.5 space-y-1">
              <div className="text-xs text-muted-foreground">Cost, list price</div>
              <div className="text-base font-semibold tabular-nums text-foreground">
                {usageLoading ? <Skeleton className="h-6 w-16" aria-label="Loading Cost, list price" /> : costVal}
              </div>
            </div>
          </div>
        </section>
      </div>
    </SidePanel>
  );
}
