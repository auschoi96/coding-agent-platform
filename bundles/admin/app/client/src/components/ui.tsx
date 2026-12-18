import { Fragment, type ReactNode } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { AlertCircle, AlertTriangle, Check, Clock, Info, Loader2, Moon, RefreshCw, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { cn } from '@/lib/utils';
import type { Tone } from '@/lib/format';
import { KitStat } from '@/components/kit/KitStat';

const toneClass: Record<Tone | 'info', string> = {
  good: 'bg-success-subtle text-foreground border-success-line',
  bad: 'bg-destructive-subtle text-destructive border-destructive-line',
  warn: 'bg-warning-subtle text-warning-foreground border-warning-line',
  info: 'bg-info-subtle text-link border-info-line',
  neutral: 'bg-muted text-text-on-muted border-border',
};

export function StatusBadge({
  tone,
  busy = false,
  icon = 'default',
  children,
  title,
  'data-testid': testId,
}: {
  tone: Tone | 'info';
  /** Show an indeterminate spinner (motion-safe) instead of the static icon while a fresh active run is in progress. */
  busy?: boolean;
  /** Icon style: `'default'` shows semantic verdict/status icons on colored tones; `'clock'` shows a clock icon for non-verdict states (Incomplete, No baseline, Running); `'none'` suppresses icons. */
  icon?: 'default' | 'clock' | 'none';
  children: ReactNode;
  title?: string;
  'data-testid'?: string;
}) {
  const renderIcon = () => {
    if (busy) {
      return (
        <Loader2
          className="size-3 shrink-0 motion-safe:animate-spin"
          aria-hidden="true"
          data-testid="status-badge-spinner"
        />
      );
    }
    if (icon === 'none') return null;
    if (icon === 'clock') {
      return <Clock className="size-3 shrink-0" aria-hidden="true" data-testid="status-badge-clock" />;
    }
    switch (tone) {
      case 'good':
        return (
          <Check className="size-3 shrink-0 text-success" aria-hidden="true" data-testid="status-badge-icon-good" />
        );
      case 'warn':
        return (
          <AlertTriangle
            className="size-3 shrink-0 text-warning"
            aria-hidden="true"
            data-testid="status-badge-icon-warn"
          />
        );
      case 'bad':
        return (
          <AlertCircle
            className="size-3 shrink-0 text-destructive"
            aria-hidden="true"
            data-testid="status-badge-icon-bad"
          />
        );
      case 'info':
        return <Info className="size-3 shrink-0 text-link" aria-hidden="true" data-testid="status-badge-icon-info" />;
      case 'neutral':
        return null;
    }
  };

  return (
    <Badge
      variant="outline"
      title={title}
      data-testid={testId}
      data-tone={tone}
      data-busy={busy ? 'true' : undefined}
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 font-sans text-xs font-medium whitespace-nowrap',
        toneClass[tone]
      )}
    >
      {renderIcon()}
      {children}
    </Badge>
  );
}

export function RunningNote({
  heading,
  children,
  showBar = true,
  'data-testid': testId = 'running-note',
}: {
  heading?: ReactNode;
  children: ReactNode;
  showBar?: boolean;
  'data-testid'?: string;
}) {
  return (
    <div role="status" aria-live="polite" data-testid={testId} className="space-y-1.5 text-xs text-muted-foreground">
      {showBar && (
        <div
          data-testid="running-note-bar"
          aria-hidden="true"
          className="h-1 w-full overflow-hidden rounded-full bg-info-subtle"
        >
          <div className="h-full w-full rounded-full bg-link/50 motion-safe:animate-pulse" />
        </div>
      )}
      {heading && <div className="font-medium text-foreground">{heading}</div>}
      <div className="leading-relaxed">{children}</div>
    </div>
  );
}

export function PageHeader({
  title,
  badge,
  description,
  actions,
}: {
  title: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 pb-1">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
          {badge}
        </div>
        {description && <p className="text-sm text-muted-foreground break-words">{description}</p>}
      </div>
      {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

const iconToneClass: Record<Tone | 'primary', string> = {
  good: 'bg-success/12 text-success',
  bad: 'bg-destructive/12 text-destructive',
  warn: 'bg-warning/15 text-warning-foreground',
  neutral: 'bg-muted text-muted-foreground',
  primary: 'bg-primary/12 text-primary',
};

export function SwrBadge({ asOf, refreshing = false }: { asOf: string | null | undefined; refreshing?: boolean }) {
  if (!asOf) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background/70 px-2 py-0.5 text-[10px] font-normal text-muted-foreground whitespace-nowrap"
      title={
        refreshing
          ? 'Showing cached summary while refreshing in the background'
          : 'Showing cached summary from this tab'
      }
      aria-live="polite"
    >
      {refreshing && <RefreshCw className="size-2.5 animate-spin" aria-hidden="true" />}
      <span>{asOf}</span>
    </span>
  );
}

export function SourceInfoPopover({ source, compact = false }: { source: ReactNode; compact?: boolean }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="source-popover"
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted/70 cursor-pointer select-none whitespace-nowrap"
          title="Show data source"
          aria-label="Show data source"
        >
          <Info className="size-3.5 shrink-0" aria-hidden="true" />
          {!compact && <span>Source</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        role="note"
        className="w-72 max-w-[80vw] p-2.5 text-[11px] leading-relaxed break-words"
      >
        Source: {source}
      </PopoverContent>
    </Popover>
  );
}

export function CompactEmptySection({
  title,
  message,
  action,
  testId,
}: {
  title: string;
  message: ReactNode;
  action?: ReactNode;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-card/60 px-4 py-2.5 text-xs text-muted-foreground"
    >
      <div className="min-w-0 leading-relaxed">
        <span className="font-semibold text-foreground">{title}</span>
        <span> — not measured yet. </span>
        <span>{message}</span>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

// A card whose title states the point, with the data's source tucked into a 1-click popover.
export function Panel({
  title,
  description,
  evidenceChip,
  source,
  icon,
  iconTone = 'neutral',
  action,
  asOf,
  refreshing = false,
  flush = false,
  className,
  children,
}: {
  title: string;
  description?: ReactNode;
  evidenceChip?: ReactNode;
  source: ReactNode;
  icon?: ReactNode;
  iconTone?: Tone | 'primary';
  action?: ReactNode;
  asOf?: string | null;
  refreshing?: boolean;
  flush?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card className={cn('flex flex-col min-w-0 gap-0 py-0 overflow-hidden shadow-xs', className)}>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 border-b border-border/60 px-4 py-3">
        <div className="min-w-0 flex-1 basis-64 space-y-0.5 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-[15px] font-semibold tracking-tight">{title}</CardTitle>
            {evidenceChip}
            {evidenceChip && <SourceInfoPopover source={source} compact />}
          </div>
          {description && <CardDescription className="text-xs leading-relaxed">{description}</CardDescription>}
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-1.5">
          <SwrBadge asOf={asOf} refreshing={refreshing} />
          {!evidenceChip && <SourceInfoPopover source={source} />}
          {action}
          {icon && (
            <span
              className={cn(
                'inline-flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-4',
                iconToneClass[iconTone]
              )}
              aria-hidden="true"
            >
              {icon}
            </span>
          )}
        </div>
      </CardHeader>
      <CardContent className={cn('flex-1 min-w-0', flush ? 'p-0' : 'px-4 py-3.5')}>{children}</CardContent>
    </Card>
  );
}

/**
 * Kit §6 Stat (headline KPI wrapper over `KitStat` at 28 px).
 * Caveat wins over sub/comparison. Loading and unknown never render 0.
 */
export function KpiCard({
  label,
  value,
  unit,
  badge,
  sub,
  caveat,
  comparison,
  partial = false,
  loading = false,
  loadingNote,
  unknown = false,
  unknownReason,
  icon: _icon,
  iconTone: _iconTone = 'neutral',
  source,
  asOf,
  refreshing = false,
  className,
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  badge?: ReactNode;
  sub?: ReactNode;
  caveat?: ReactNode;
  comparison?: ReactNode;
  partial?: boolean;
  loading?: boolean;
  loadingNote?: ReactNode;
  unknown?: boolean;
  unknownReason?: ReactNode;
  icon?: ReactNode;
  iconTone?: Tone | 'primary';
  source?: ReactNode;
  asOf?: string | null;
  refreshing?: boolean;
  className?: string;
}) {
  void _icon;
  void _iconTone;
  return (
    <KitStat
      label={label}
      value={value}
      unit={unit}
      badge={badge}
      caveat={caveat ?? sub}
      comparison={comparison}
      partial={partial}
      loading={loading}
      loadingNote={loadingNote}
      unknown={unknown}
      unknownReason={unknownReason}
      size="default"
      source={source}
      asOf={asOf}
      refreshing={refreshing}
      className={className}
    />
  );
}

export interface StepperStep {
  id: string;
  label: string;
  sub?: ReactNode;
  state: 'done' | 'active' | 'pending' | 'warn' | 'error';
}

/**
 * Kit §6 Stepper: Done = navy disc with check, Current = Lava ring,
 * Later = Gray Lines ring. One horizontal line directly on page background (no card).
 */
export function Stepper({
  steps,
  onStepClick,
  className,
}: {
  steps: StepperStep[];
  onStepClick?: (stepId: string) => void;
  className?: string;
}) {
  return (
    <nav aria-label="Progress" className={cn('overflow-x-auto py-1', className)} data-testid="kit-stepper">
      <ol className="flex flex-wrap items-center gap-y-2 gap-x-2">
        {steps.map((step, idx) => {
          const isLast = idx === steps.length - 1;
          const lineDone = step.state === 'done';
          const inner = (
            <>
              <span
                data-step-state={step.state}
                className={cn(
                  'inline-flex size-6 shrink-0 items-center justify-center rounded-full border-2 text-xs font-semibold',
                  step.state === 'done' && 'border-primary bg-primary text-primary-foreground',
                  step.state === 'active' && 'border-brand bg-card text-brand',
                  step.state === 'warn' && 'border-warning bg-warning-subtle text-warning-foreground',
                  step.state === 'error' && 'border-destructive bg-destructive-subtle text-destructive',
                  step.state === 'pending' && 'border-border bg-transparent text-muted-foreground'
                )}
              >
                {step.state === 'done' ? (
                  <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
                ) : step.state === 'error' ? (
                  <AlertCircle className="size-3.5" aria-hidden="true" />
                ) : step.state === 'warn' ? (
                  <AlertTriangle className="size-3.5" aria-hidden="true" />
                ) : (
                  idx + 1
                )}
              </span>
              <div className="leading-tight">
                <div
                  className={cn(
                    'text-xs whitespace-nowrap',
                    step.state === 'active' && 'font-semibold text-foreground',
                    step.state === 'error' && 'font-semibold text-destructive',
                    step.state === 'warn' && 'font-semibold text-foreground',
                    step.state === 'done' && 'font-medium text-foreground',
                    step.state === 'pending' && 'font-normal text-muted-foreground'
                  )}
                >
                  {step.label}
                </div>
                {step.sub && <div className="text-xs text-muted-foreground mt-0.5">{step.sub}</div>}
              </div>
            </>
          );
          return (
            <Fragment key={step.id}>
              <li className="flex items-center shrink-0">
                {onStepClick ? (
                  <button
                    type="button"
                    onClick={() => onStepClick(step.id)}
                    aria-current={step.state === 'active' ? 'step' : undefined}
                    className="flex items-center gap-2 text-left rounded-md px-1.5 py-1 -mx-1.5 -my-1 hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring transition-colors cursor-pointer"
                  >
                    {inner}
                  </button>
                ) : (
                  <div className="flex items-center gap-2" aria-current={step.state === 'active' ? 'step' : undefined}>
                    {inner}
                  </div>
                )}
              </li>
              {!isLast && (
                <li
                  aria-hidden="true"
                  className={cn('mx-1 h-px min-w-6 flex-1', lineDone ? 'bg-primary/35' : 'bg-border')}
                />
              )}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

export function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      className="size-8"
      aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      title={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
    >
      <Sun className="size-4 hidden dark:block" />
      <Moon className="size-4 block dark:hidden" />
    </Button>
  );
}

export function Loading({
  rows = 3,
  warming = false,
  loadingMessage,
}: {
  rows?: number;
  warming?: boolean;
  loadingMessage?: string;
}) {
  const label = loadingMessage ?? (warming ? 'Warming the SQL warehouse…' : 'Loading…');
  return (
    <div className="space-y-2.5" role="status" aria-live="polite" aria-label={label}>
      <div className="flex items-center gap-2 text-xs text-muted-foreground transition-colors duration-300">
        <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
        <span className="transition-opacity duration-300">{label}</span>
      </div>
      <div className="space-y-2">
        {Array.from({ length: rows }, (_, i) => (
          <Skeleton key={i} className="h-5 w-full" />
        ))}
      </div>
    </div>
  );
}

export function Failed({
  error,
  nextAction,
  hint,
  title = "Couldn't load this",
}: {
  error: string;
  nextAction?: string | null;
  hint?: ReactNode;
  title?: string;
}) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p className="break-words">{error}</p>
        {nextAction && (
          <p className="mt-1.5 font-medium break-words">
            Next step: <span className="font-normal">{nextAction}</span>
          </p>
        )}
        {hint && <p className="mt-1">{hint}</p>}
      </AlertDescription>
    </Alert>
  );
}

export function Nothing({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <Empty className="py-6">
      <EmptyHeader>
        <EmptyTitle className="text-sm">{title}</EmptyTitle>
        {children && <EmptyDescription>{children}</EmptyDescription>}
      </EmptyHeader>
    </Empty>
  );
}

// Loading, error and empty states for one data source; children render only with rows.
export function DataState<T>({
  data,
  loading,
  warming = false,
  loadingMessage,
  error,
  nextAction,
  empty,
  emptyAction,
  hint,
  rows,
  children,
}: {
  data: T[] | null | undefined;
  loading: boolean;
  warming?: boolean;
  loadingMessage?: string;
  error: string | null;
  nextAction?: string | null;
  empty: string;
  emptyAction?: ReactNode;
  hint?: ReactNode;
  rows?: number;
  children: (rows: T[]) => ReactNode;
}) {
  if (error) return <Failed error={error} nextAction={nextAction} hint={hint} />;
  if (loading || !data) return <Loading rows={rows} warming={warming} loadingMessage={loadingMessage} />;
  if (data.length === 0) return <Nothing title={empty}>{emptyAction}</Nothing>;
  return <>{children(data)}</>;
}

export function Stat({
  label,
  value,
  unit,
  sub,
  caveat,
  comparison,
  partial = false,
  loading = false,
  loadingNote,
  unknown = false,
  unknownReason,
  tone,
}: {
  label: string;
  value?: ReactNode;
  unit?: string;
  sub?: ReactNode;
  caveat?: ReactNode;
  comparison?: ReactNode;
  partial?: boolean;
  loading?: boolean;
  loadingNote?: ReactNode;
  unknown?: boolean;
  unknownReason?: ReactNode;
  tone?: Tone | 'info';
}) {
  return (
    <KitStat
      label={label}
      value={value}
      unit={unit}
      caveat={caveat ?? sub}
      comparison={comparison}
      partial={partial}
      loading={loading}
      loadingNote={loadingNote}
      unknown={unknown}
      unknownReason={unknownReason}
      size="compact"
      tone={tone}
    />
  );
}

export function ExternalLink({ href, children }: { href: string | null | undefined; children: ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline underline-offset-4 hover:text-primary/80"
    >
      {children}
    </a>
  );
}

// Renders plain copy that wraps technical identifiers (e.g. `cap-ci`, `admin`) in inline backticks.
export function PlainInlineCode({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  const items: Array<{ key: string; code: boolean; value: string }> = [];
  let offset = 0;
  for (const part of parts) {
    const isCode = part.startsWith('`') && part.endsWith('`') && part.length >= 2;
    items.push({ key: `${offset}-${part.length}`, code: isCode, value: isCode ? part.slice(1, -1) : part });
    offset += part.length;
  }
  return (
    <>
      {items.map((item) =>
        item.code ? (
          <code key={item.key} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] text-foreground">
            {item.value}
          </code>
        ) : (
          <Fragment key={item.key}>{item.value}</Fragment>
        )
      )}
    </>
  );
}
