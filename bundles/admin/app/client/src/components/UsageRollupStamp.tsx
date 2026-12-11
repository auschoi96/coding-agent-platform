import { AlertTriangle } from 'lucide-react';
import type { UsageRollupFreshness } from '@/lib/usage-rollup-freshness';
import { cn } from '@/lib/utils';

export function UsageRollupStamp({
  freshness,
  testId = 'usage-rollup-stamp',
  className,
}: {
  freshness: UsageRollupFreshness;
  testId?: string;
  className?: string;
}) {
  const isStale = freshness.status === 'stale';
  return (
    <span
      data-testid={testId}
      data-freshness-status={freshness.status}
      title={freshness.refreshedAt ?? undefined}
      className={cn(
        'inline-flex items-center gap-1 text-xs tabular-nums',
        isStale ? 'font-medium text-warning-foreground' : 'text-muted-foreground',
        className
      )}
    >
      {isStale && <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />}
      <span>{freshness.label}</span>
    </span>
  );
}
