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
import { AlertCircle, Check, Info, Loader2, Moon, RefreshCw, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { cn } from '@/lib/utils';
import type { Tone } from '@/lib/format';

const toneClass: Record<Tone, string> = {
  good: 'bg-success-subtle text-foreground border-success-line',
  bad: 'bg-destructive/12 text-destructive border-destructive/30 hover:bg-destructive/15',
  warn: 'bg-warning/15 text-warning-foreground border-warning/35 hover:bg-warning/20',
  neutral: 'bg-secondary text-secondary-foreground border-border',
};

const toneDotClass: Record<Exclude<Tone, 'neutral'>, string> = {
  good: 'bg-success',
  bad: 'bg-current',
  warn: 'bg-current',
};

export function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium whitespace-nowrap',
        toneClass[tone]
      )}
    >
      {tone !== 'neutral' && (
        <span className={cn('size-1.5 shrink-0 rounded-full', toneDotClass[tone])} aria-hidden="true" />
      )}
      {children}
    </Badge>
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
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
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
        <span> — not measured yet · </span>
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
      <CardHeader className="flex flex-row items-start justify-between gap-3 border-b border-border/60 px-4 py-3">
        <div className="min-w-0 space-y-0.5">
          <CardTitle className="text-sm font-semibold tracking-tight">{title}</CardTitle>
          {description && <CardDescription className="text-xs leading-relaxed">{description}</CardDescription>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <SwrBadge asOf={asOf} refreshing={refreshing} />
          <SourceInfoPopover source={source} />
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

export function KpiCard({
  label,
  value,
  badge,
  sub,
  icon,
  iconTone = 'neutral',
  source,
  asOf,
  refreshing = false,
  className,
}: {
  label: string;
  value: ReactNode;
  badge?: ReactNode;
  sub?: ReactNode;
  icon?: ReactNode;
  iconTone?: Tone | 'primary';
  source: ReactNode;
  asOf?: string | null;
  refreshing?: boolean;
  className?: string;
}) {
  return (
    <Card className={cn('flex flex-col min-w-0 gap-0 py-0 overflow-hidden shadow-xs', className)}>
      <CardContent className="flex-1 px-4 pt-3.5 pb-3">
        <div className="flex items-center justify-between gap-2 mb-2">
          <span className="text-xs font-medium text-muted-foreground">{label}</span>
          <div className="flex shrink-0 items-center gap-1">
            <SwrBadge asOf={asOf} refreshing={refreshing} />
            <SourceInfoPopover source={source} compact />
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
        </div>
        <div className="flex flex-wrap items-baseline gap-2 mb-1">
          <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">{value}</span>
          {badge}
        </div>
        {sub && <div className="text-xs text-muted-foreground truncate">{sub}</div>}
      </CardContent>
    </Card>
  );
}

export interface StepperStep {
  id: string;
  label: string;
  sub?: ReactNode;
  state: 'done' | 'active' | 'pending' | 'warn' | 'error';
}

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
    <Card className={cn('py-0 shadow-xs overflow-x-auto', className)}>
      <CardContent className="px-4 py-3">
        <ol className="flex flex-wrap items-center gap-y-2 gap-x-1.5">
          {steps.map((step, idx) => {
            const isLast = idx === steps.length - 1;
            const lineDone = step.state === 'done';
            const inner = (
              <>
                <span
                  className={cn(
                    'inline-flex size-6 shrink-0 items-center justify-center rounded-full border-2 text-[11px] font-semibold',
                    step.state === 'done' && 'border-success bg-success text-success-foreground',
                    step.state === 'active' &&
                      'border-primary bg-primary text-primary-foreground ring-4 ring-primary/15',
                    step.state === 'warn' &&
                      'border-warning bg-warning/15 text-warning-foreground ring-4 ring-warning/15',
                    step.state === 'error' &&
                      'border-destructive bg-destructive text-destructive-foreground ring-4 ring-destructive/15',
                    step.state === 'pending' && 'border-border bg-card text-muted-foreground'
                  )}
                >
                  {step.state === 'done' ? (
                    <Check className="size-3.5" strokeWidth={2.5} />
                  ) : step.state === 'error' ? (
                    <AlertCircle className="size-3.5" />
                  ) : (
                    idx + 1
                  )}
                </span>
                <div className="leading-tight">
                  <div
                    className={cn(
                      'text-xs font-semibold whitespace-nowrap',
                      step.state === 'active' && 'text-primary',
                      step.state === 'error' && 'text-destructive',
                      step.state === 'warn' && 'text-warning-foreground',
                      (step.state === 'done' || step.state === 'pending') && 'text-foreground'
                    )}
                  >
                    {idx + 1}. {step.label}
                  </div>
                  {step.sub && <div className="text-[11px] text-muted-foreground mt-0.5">{step.sub}</div>}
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
                    <div className="flex items-center gap-2">{inner}</div>
                  )}
                </li>
                {!isLast && (
                  <li
                    aria-hidden="true"
                    className={cn('mx-2 h-0.5 min-w-4 flex-1 rounded-full', lineDone ? 'bg-success' : 'bg-border')}
                  />
                )}
              </Fragment>
            );
          })}
        </ol>
      </CardContent>
    </Card>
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

export function Failed({ error, nextAction, hint }: { error: string; nextAction?: string | null; hint?: ReactNode }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>Couldn&apos;t load this</AlertTitle>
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

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone }) {
  return (
    <div className="rounded-lg border border-border/60 bg-muted/35 px-3 py-2.5 space-y-1">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tracking-tight tabular-nums">
        {tone ? <StatusBadge tone={tone}>{value}</StatusBadge> : value}
      </div>
      {sub && <div className="text-[11px] text-muted-foreground break-words">{sub}</div>}
    </div>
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
