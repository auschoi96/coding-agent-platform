import type { ReactNode } from 'react';
import { Skeleton } from '@databricks/appkit-ui/react';
import { SourceInfoPopover, StatusBadge, SwrBadge } from '@/components/ui';
import type { Tone } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface KitStatProps {
  label: string;
  value?: ReactNode;
  /** Unit appended with a space (kit §7: "47.0 s"). Ignored when loading or unknown. */
  unit?: string;
  /** Supporting line below the value when no caveat overrides it (prior-period comparison). */
  comparison?: ReactNode;
  /** Caveat line below the value. Per kit §6, the caveat always beats the prior-period comparison. */
  caveat?: ReactNode;
  /** Optional partial-data note shown with a caution dot (kit §8.1). */
  partial?: boolean;
  /** Shows a skeleton in the shape of the value while keeping the label visible. Never renders 0. */
  loading?: boolean;
  /** Optional explicit status text shown under the skeleton while loading (never leaks caveat/value). */
  loadingNote?: ReactNode;
  /** Renders "Unknown" in muted text with unknownReason/caveat below. Never renders 0 or $0. */
  unknown?: boolean;
  unknownReason?: ReactNode;
  /** Compact 24px value for secondary strips; default is 28px (kit §4.3). */
  size?: 'default' | 'compact';
  badge?: ReactNode;
  tone?: Tone | 'info';
  source?: ReactNode;
  asOf?: string | null;
  refreshing?: boolean;
  className?: string;
  testId?: string;
}

/**
 * Kit §6 Stat: `<dl>` with label, value (+ optional unit), and one line below
 * (caveat beats prior-period comparison). Left rule, no tile.
 * Loading and unknown states never render 0 or $0.
 */
export function KitStat({
  label,
  value,
  unit,
  comparison,
  caveat,
  partial = false,
  loading = false,
  loadingNote,
  unknown = false,
  unknownReason,
  size = 'default',
  badge,
  tone,
  source,
  asOf,
  refreshing = false,
  className,
  testId,
}: KitStatProps) {
  const isUnknown = !loading && (unknown || value === null || value === undefined);
  // Kit §6: caveat beats prior-period comparison.
  const line = isUnknown ? (unknownReason ?? caveat ?? comparison) : (caveat ?? comparison);

  return (
    <dl
      data-testid={testId}
      data-stat-state={loading ? 'loading' : isUnknown ? 'unknown' : 'ready'}
      className={cn('min-w-0 border-l border-border pl-4 py-0.5 space-y-1', className)}
    >
      <dt className="flex items-center justify-between gap-2 text-[13px] font-normal text-muted-foreground">
        <span className="min-w-0 leading-snug">{label}</span>
        {(source || asOf) && (
          <span className="inline-flex shrink-0 items-center gap-1">
            <SwrBadge asOf={asOf} refreshing={refreshing} />
            {source && <SourceInfoPopover source={source} compact />}
          </span>
        )}
      </dt>
      <dd className="flex flex-wrap items-baseline gap-2 m-0">
        {loading ? (
          <Skeleton className={cn(size === 'compact' ? 'h-7 w-20' : 'h-8 w-24')} aria-label={`Loading ${label}`} />
        ) : isUnknown ? (
          <span
            className={cn(
              'font-semibold tracking-tight text-muted-foreground',
              size === 'compact' ? 'text-2xl leading-tight' : 'text-[28px] leading-tight'
            )}
          >
            Unknown
          </span>
        ) : tone ? (
          <StatusBadge tone={tone}>
            {value}
            {unit ? ` ${unit}` : null}
          </StatusBadge>
        ) : (
          <span
            className={cn(
              'font-semibold tracking-tight tabular-nums text-foreground',
              size === 'compact' ? 'text-2xl leading-tight' : 'text-[28px] leading-tight'
            )}
          >
            {value}
            {unit ? ` ${unit}` : null}
          </span>
        )}
        {!loading && !isUnknown && badge}
      </dd>
      {loading ? (
        loadingNote ? (
          <dd className="m-0 text-xs leading-snug text-muted-foreground break-words">{loadingNote}</dd>
        ) : (
          <dd className="m-0 pt-0.5">
            <Skeleton className="h-3.5 w-28" />
          </dd>
        )
      ) : line ? (
        <dd className="m-0 flex items-start gap-1.5 text-xs leading-snug text-muted-foreground break-words">
          {partial && <span className="mt-1 size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />}
          <span>{line}</span>
        </dd>
      ) : null}
    </dl>
  );
}

export function KitStatStrip({
  columns = 4,
  className,
  testId,
  children,
}: {
  columns?: 2 | 3 | 4;
  className?: string;
  testId?: string;
  children: ReactNode;
}) {
  const gridCols =
    columns === 2
      ? 'grid-cols-1 sm:grid-cols-2'
      : columns === 3
        ? 'grid-cols-1 md:grid-cols-3'
        : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4';
  return (
    <div data-testid={testId} className={cn('grid gap-x-6 gap-y-4', gridCols, className)}>
      {children}
    </div>
  );
}
