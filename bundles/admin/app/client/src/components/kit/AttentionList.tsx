import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Button, Skeleton } from '@databricks/appkit-ui/react';
import { AlertCircle, AlertTriangle, Info } from 'lucide-react';
import { cn } from '@/lib/utils';
import { MAX_ATTENTION_ITEMS, sortAttentionItems, type AttentionItemData, type AttentionSeverity } from './helpers';

const ICON_BOX_CLASS: Record<AttentionSeverity, string> = {
  risk: 'bg-destructive-subtle border-destructive-line text-destructive',
  caution: 'bg-warning-subtle border-warning-line text-warning-foreground',
  info: 'bg-muted border-border text-text-on-muted',
};

function defaultAttentionIcon(severity: AttentionSeverity): ReactNode {
  if (severity === 'risk') return <AlertCircle className="size-4" aria-hidden="true" />;
  if (severity === 'caution') return <AlertTriangle className="size-4" aria-hidden="true" />;
  return <Info className="size-4" aria-hidden="true" />;
}

export function AttentionItem({ item }: { item: AttentionItemData }) {
  return (
    <li className="flex items-start gap-3 py-3 first:pt-0 last:pb-0" data-testid={`attention-item-${item.id}`}>
      <span
        className={cn(
          'mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-md border [&_svg]:size-4',
          ICON_BOX_CLASS[item.severity]
        )}
        aria-hidden="true"
      >
        {item.icon ?? defaultAttentionIcon(item.severity)}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-semibold leading-snug text-foreground break-words">{item.sentence}</p>
        {item.detail && <p className="text-xs leading-relaxed text-muted-foreground break-words">{item.detail}</p>}
        <div>
          {item.to ? (
            <Link to={item.to} className="text-xs font-medium text-link underline-offset-4 hover:underline">
              {item.linkLabel}
            </Link>
          ) : (
            <button
              type="button"
              onClick={item.onAction}
              className="text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer"
            >
              {item.linkLabel}
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * Kit §6 & §9.1 Attention list: ranked, showing at most 3 items while showing
 * the true total count and a "N more" link when additional items exist (never
 * silently undercounting per kit §8.2). Handles loading, error, and empty states.
 */
export function AttentionList({
  title = 'Needs attention',
  items,
  loading = false,
  error = null,
  onRetry,
  uncheckedLabels,
  onRetryUnchecked,
  emptyText = 'Nothing needs you right now.',
  overflowTo,
  onOverflowAction,
  className,
}: {
  title?: string;
  items: ReadonlyArray<AttentionItemData>;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** Checks that failed or were not permitted; suppresses the all-clear empty text and renders a muted retry line. */
  uncheckedLabels?: ReadonlyArray<string>;
  /** Retry handler for unchecked sources (falls back to `onRetry`). */
  onRetryUnchecked?: () => void;
  emptyText?: string;
  /** Route for an optional link instead of the default in-place disclosure when items.length > 3. */
  overflowTo?: string;
  /** Click handler for "N more" when no route is provided (overrides default in-place disclosure). */
  onOverflowAction?: () => void;
  className?: string;
}) {
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const sorted = sortAttentionItems(items);
  const visibleItems = expanded ? sorted : sorted.slice(0, MAX_ATTENTION_ITEMS);
  const totalCount = sorted.length;
  const overflowCount = Math.max(0, totalCount - MAX_ATTENTION_ITEMS);
  const unchecked = uncheckedLabels?.filter(Boolean) ?? [];
  const hasUnchecked = unchecked.length > 0;
  const retryUnchecked = onRetryUnchecked ?? onRetry;

  return (
    <section
      className={cn('rounded-xl border border-border bg-card p-5 space-y-3', className)}
      aria-label={title}
      data-testid="attention-list"
    >
      <div className="flex items-center gap-2">
        <h3 className="text-[15px] font-semibold leading-snug text-foreground">{title}</h3>
        {!loading && !error && totalCount > 0 && (
          <span
            className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-xs font-medium text-text-on-muted tabular-nums"
            data-testid="attention-count"
          >
            {totalCount}
          </span>
        )}
      </div>

      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-destructive-line bg-destructive-subtle px-3.5 py-2.5 text-xs text-destructive"
        >
          <span className="break-words">{error}</span>
          {onRetry && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          )}
        </div>
      ) : loading ? (
        <div className="space-y-3" role="status" aria-live="polite" aria-label={`Loading ${title}`}>
          {[0, 1].map((idx) => (
            <div key={idx} className="flex items-start gap-3">
              <Skeleton className="size-8 shrink-0 rounded-md" />
              <div className="flex-1 space-y-1.5 pt-0.5">
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-3.5 w-3/5" />
              </div>
            </div>
          ))}
        </div>
      ) : visibleItems.length === 0 && !hasUnchecked ? (
        <p className="text-sm text-muted-foreground" data-testid="attention-empty">
          {emptyText}
        </p>
      ) : (
        <>
          {visibleItems.length > 0 && (
            <ul id={listId} className="divide-y divide-rule">
              {visibleItems.map((item) => (
                <AttentionItem key={item.id} item={item} />
              ))}
            </ul>
          )}
          {overflowCount > 0 && (
            <div className="border-t border-rule pt-2.5 text-xs" data-testid="attention-overflow">
              {overflowTo ? (
                <Link to={overflowTo} className="font-medium text-link underline-offset-4 hover:underline">
                  {overflowCount} more
                </Link>
              ) : onOverflowAction ? (
                <button
                  type="button"
                  onClick={onOverflowAction}
                  className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                >
                  {overflowCount} more
                </button>
              ) : (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={listId}
                  data-testid="attention-overflow-toggle"
                  onClick={() => setExpanded((prev) => !prev)}
                  className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                >
                  {expanded ? 'Show fewer' : `${overflowCount} more`}
                </button>
              )}
            </div>
          )}
          {hasUnchecked && (
            <div
              className={cn(
                'flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground',
                visibleItems.length > 0 && 'border-t border-rule pt-2.5'
              )}
              data-testid="attention-unchecked"
            >
              <span className="break-words">Couldn&apos;t check: {unchecked.join(', ')}</span>
              {retryUnchecked && (
                <Button type="button" variant="outline" size="sm" onClick={retryUnchecked}>
                  Retry
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
