import { useEffect, useRef, type ReactNode } from 'react';
import {
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { KitBanner } from './KitBanner';
import { cn } from '@/lib/utils';

export interface FocusableElement {
  focus: () => void;
  isConnected?: boolean;
}

export interface SidePanelDestructiveConfig {
  title: string;
  description?: string;
  actionLabel: string;
  onAction: () => void;
  disabled?: boolean;
}

/**
 * Kit §5.2 & §6 Side panel (440px wide, built on AppKit Sheet).
 * Structure: title + state chip + subtitle, facts/body, at most one primary
 * (navy) action, secondary actions, and destructive action at the bottom
 * behind a rule in Maroon outline.
 * Focus moves into the panel on open and returns to `returnFocusTo` on close.
 */
export function SidePanel({
  open,
  onOpenChange,
  returnFocusTo,
  title,
  titleMono = false,
  statusChip,
  subtitle,
  loading = false,
  error = null,
  onRetry,
  empty = null,
  primaryAction,
  secondaryActions,
  destructiveSection,
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Element (e.g. the triggering table row) that receives focus when the panel closes. */
  returnFocusTo?: FocusableElement | null;
  title: ReactNode;
  /** Render the title in DM Mono (e.g. model service identifier `coding_default`). */
  titleMono?: boolean;
  statusChip?: ReactNode;
  subtitle?: ReactNode;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  empty?: ReactNode;
  /** At most ONE filled navy button per panel (kit §5.2). */
  primaryAction?: ReactNode;
  secondaryActions?: ReactNode;
  /** Destructive action placed at the bottom behind an Oat Medium rule in Maroon outline. */
  destructiveSection?: SidePanelDestructiveConfig | ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const wasOpenRef = useRef(open);
  const lastTriggerRef = useRef<FocusableElement | null>(null);

  useEffect(() => {
    if (open && returnFocusTo) {
      lastTriggerRef.current = returnFocusTo;
    } else if (wasOpenRef.current && !open) {
      const target = returnFocusTo ?? lastTriggerRef.current;
      if (target && typeof target.focus === 'function' && target.isConnected !== false) {
        target.focus();
      }
      lastTriggerRef.current = null;
    }
    wasOpenRef.current = open;
  }, [open, returnFocusTo]);

  const isDestructiveConfig = (val: SidePanelDestructiveConfig | ReactNode): val is SidePanelDestructiveConfig =>
    typeof val === 'object' && val !== null && 'actionLabel' in val && 'onAction' in val;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        data-testid="kit-side-panel"
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo ?? lastTriggerRef.current;
          if (target && typeof target.focus === 'function' && target.isConnected !== false) {
            event.preventDefault();
            target.focus();
          }
        }}
        className={cn(
          'flex w-full flex-col gap-0 p-0 sm:w-[440px] sm:max-w-[440px] bg-card border-l border-border shadow-lg',
          className
        )}
      >
        <SheetHeader className="space-y-2 border-b border-rule px-6 py-5 text-left">
          <SheetTitle
            className={cn(
              'text-[22px] font-semibold leading-snug tracking-tight text-foreground break-words pr-6',
              titleMono && 'font-mono'
            )}
          >
            {title}
          </SheetTitle>
          {(statusChip || subtitle) && (
            <SheetDescription asChild>
              <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                {statusChip}
                {subtitle && <span className="break-words">{subtitle}</span>}
              </div>
            </SheetDescription>
          )}
        </SheetHeader>

        <div className="flex flex-1 flex-col overflow-y-auto px-6 py-5">
          {error ? (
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
          ) : loading ? (
            <div className="space-y-4" role="status" aria-live="polite" aria-label="Loading panel details">
              <Skeleton className="h-16 w-full rounded-lg" />
              <Skeleton className="h-16 w-full rounded-lg" />
              <div className="grid grid-cols-2 gap-3 pt-2">
                <Skeleton className="h-14 w-full rounded-lg" />
                <Skeleton className="h-14 w-full rounded-lg" />
              </div>
            </div>
          ) : empty ? (
            <p className="text-sm text-muted-foreground" data-testid="side-panel-empty">
              {empty}
            </p>
          ) : (
            <div className="flex flex-1 flex-col">
              <div className="space-y-5">{children}</div>

              {(primaryAction || secondaryActions) && (
                <div className="mt-6 flex flex-col gap-2.5" data-testid="side-panel-actions">
                  {primaryAction}
                  {secondaryActions}
                </div>
              )}

              {destructiveSection && (
                <div className="mt-auto pt-6" data-testid="side-panel-destructive">
                  <div className="border-t border-rule pt-5">
                    {isDestructiveConfig(destructiveSection) ? (
                      <section aria-label={destructiveSection.title} className="flex items-start justify-between gap-4">
                        <div className="min-w-0 space-y-1">
                          <h3 className="text-sm font-semibold text-foreground">{destructiveSection.title}</h3>
                          {destructiveSection.description && (
                            <p className="text-xs leading-relaxed text-muted-foreground break-words">
                              {destructiveSection.description}
                            </p>
                          )}
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={destructiveSection.disabled}
                          onClick={destructiveSection.onAction}
                          className="shrink-0 border-destructive-line text-destructive hover:bg-destructive-subtle hover:text-destructive"
                        >
                          {destructiveSection.actionLabel}
                        </Button>
                      </section>
                    ) : (
                      destructiveSection
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
