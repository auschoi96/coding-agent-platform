import { useRef, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Skeleton,
  TableCell,
  TableRow,
} from '@databricks/appkit-ui/react';
import { MoreHorizontal } from 'lucide-react';
import { KitBanner } from './KitBanner';
import { cn } from '@/lib/utils';

export interface TableOverflowAction {
  id: string;
  label: string;
  onSelect: (triggerEl?: HTMLElement | null) => void;
  destructive?: boolean;
  disabled?: boolean;
}

/**
 * Kit §5.2 Table overflow menu: one `...` button per row using AppKit DropdownMenu.
 * Stops click propagation so clicking the menu never triggers the row's SidePanel click.
 * Passes the connected trigger element into `onSelect` so opening a SidePanel from a
 * menu item can return focus to the row or trigger after Radix unmounts the menu item.
 */
export function TableRowOverflowMenu({
  rowLabel,
  actions,
}: {
  rowLabel: string;
  actions: ReadonlyArray<TableOverflowAction>;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  if (actions.length === 0) return null;
  const standard = actions.filter((a) => !a.destructive);
  const destructive = actions.filter((a) => a.destructive);

  const stop = (e: MouseEvent) => {
    e.stopPropagation();
  };

  return (
    <div className="inline-flex justify-end" onClick={stop}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Actions for ${rowLabel}`}
            data-testid={`row-overflow-${rowLabel}`}
            className="size-9 text-muted-foreground hover:text-foreground"
            onClick={stop}
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          {standard.map((action) => (
            <DropdownMenuItem
              key={action.id}
              disabled={action.disabled}
              onSelect={() => {
                action.onSelect(triggerRef.current);
              }}
            >
              {action.label}
            </DropdownMenuItem>
          ))}
          {standard.length > 0 && destructive.length > 0 && <DropdownMenuSeparator />}
          {destructive.map((action) => (
            <DropdownMenuItem
              key={action.id}
              disabled={action.disabled}
              className="text-destructive focus:bg-destructive-subtle focus:text-destructive"
              onSelect={() => {
                action.onSelect(triggerRef.current);
              }}
            >
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Kit §5.2 Interactive table row: Oat Medium divider (border-rule), no zebra,
 * at least 56px tall for two-line rows, opens the detail SidePanel on click or
 * Enter/Space directly on the row (never hijacking keys from child links/buttons).
 */
export function KitTableRow({
  onOpenDetail,
  rowRef,
  selected = false,
  twoLine = true,
  className,
  children,
}: {
  onOpenDetail?: (rowEl: HTMLTableRowElement) => void;
  rowRef?: Ref<HTMLTableRowElement>;
  selected?: boolean;
  twoLine?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const interactive = Boolean(onOpenDetail);
  const handleKeyDown = (e: KeyboardEvent<HTMLTableRowElement>) => {
    if (!onOpenDetail) return;
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onOpenDetail(e.currentTarget);
    }
  };

  return (
    <TableRow
      ref={rowRef}
      tabIndex={interactive ? 0 : undefined}
      aria-selected={selected || undefined}
      data-selected={selected ? 'true' : undefined}
      onClick={onOpenDetail ? (e) => onOpenDetail(e.currentTarget) : undefined}
      onKeyDown={interactive ? handleKeyDown : undefined}
      className={cn(
        'border-b border-rule last:border-b-0 transition-colors',
        twoLine && 'h-14',
        interactive &&
          'cursor-pointer hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        selected && 'bg-accent/60',
        className
      )}
    >
      {children}
    </TableRow>
  );
}

/**
 * Kit §5.2 First column: plain name (or DM Mono identifier) with an optional secondary line.
 */
export function TableNameCell({
  name,
  secondary,
  mono = false,
  className,
}: {
  name: ReactNode;
  secondary?: ReactNode;
  mono?: boolean;
  className?: string;
}) {
  return (
    <TableCell className={cn('py-3 pl-5 pr-4 align-middle whitespace-normal min-w-0', className)}>
      <div
        className={cn(
          'text-sm font-semibold leading-snug text-foreground break-words',
          mono && 'font-mono text-[13px]'
        )}
      >
        {name}
      </div>
      {secondary && <div className="mt-0.5 text-xs leading-snug text-muted-foreground break-words">{secondary}</div>}
    </TableCell>
  );
}

/**
 * Kit §4.3 & §5.2 Numeric table cell: right-aligned in DM Mono 13px tabular-nums.
 * Never renders 0 or $0 when loading or unknown.
 */
export function TableNumericCell({
  value,
  unit,
  loading = false,
  unknown = false,
  className,
}: {
  value?: ReactNode;
  unit?: string;
  loading?: boolean;
  unknown?: boolean;
  className?: string;
}) {
  const isUnknown = !loading && (unknown || value === null || value === undefined);
  return (
    <TableCell className={cn('py-3 px-4 text-right font-mono text-[13px] tabular-nums align-middle', className)}>
      {loading ? (
        <Skeleton className="ml-auto h-4 w-14" aria-label="Loading value" />
      ) : isUnknown ? (
        <span className="font-sans text-xs text-muted-foreground">Unknown</span>
      ) : (
        <span className="text-foreground">
          {value}
          {unit ? ` ${unit}` : null}
        </span>
      )}
    </TableCell>
  );
}

/**
 * Kit §5.2 Table card container: horizontal scroll stays inside the card so the page
 * never scrolls sideways at 1280 or 390. Handles loading, error, and compact empty states.
 */
export function TableCardShell({
  title,
  statusSummary,
  rightMeta,
  loading = false,
  error = null,
  onRetry,
  empty = false,
  emptyMessage = 'Nothing to show yet.',
  emptyAction,
  footer,
  skeletonRows = 4,
  className,
  children,
}: {
  title?: ReactNode;
  statusSummary?: ReactNode;
  rightMeta?: ReactNode;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  empty?: boolean;
  emptyMessage?: string;
  emptyAction?: ReactNode;
  footer?: ReactNode;
  skeletonRows?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={cn('rounded-xl border border-border bg-card overflow-hidden', className)}
      data-testid="kit-table-card"
    >
      {(title || statusSummary || rightMeta) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            {title && <h3 className="text-[15px] font-semibold leading-snug text-foreground">{title}</h3>}
            {statusSummary && <div className="text-xs text-muted-foreground">{statusSummary}</div>}
          </div>
          {rightMeta && <div className="shrink-0 text-xs text-muted-foreground">{rightMeta}</div>}
        </div>
      )}

      {error ? (
        <div className="p-5">
          <KitBanner
            variant="risk"
            title={error}
            action={
              onRetry ? (
                <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                  Retry
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : loading ? (
        <div className="space-y-3 p-5" role="status" aria-live="polite" aria-label="Loading table">
          {Array.from({ length: skeletonRows }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full rounded-md" />
          ))}
        </div>
      ) : empty ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-sm text-muted-foreground"
          data-testid="table-card-empty"
        >
          <span>{emptyMessage}</span>
          {emptyAction && <div className="shrink-0">{emptyAction}</div>}
        </div>
      ) : (
        <div className="w-full overflow-x-auto">{children}</div>
      )}

      {footer && <div className="border-t border-rule px-5 py-3 text-xs text-muted-foreground">{footer}</div>}
    </section>
  );
}
