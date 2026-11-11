import type { ReactNode } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { cn } from '@/lib/utils';
import type { Tone } from '@/lib/format';

const toneClass: Record<Tone, string> = {
  good: 'bg-success text-success-foreground border-transparent',
  bad: 'bg-destructive text-destructive-foreground border-transparent',
  warn: 'bg-warning text-warning-foreground border-transparent',
  neutral: '',
};

export function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <Badge variant={tone === 'neutral' ? 'outline' : 'default'} className={cn('whitespace-nowrap', toneClass[tone])}>
      {children}
    </Badge>
  );
}

// A card whose title states the point, with the data's source and lag in the footer.
export function Panel({
  title,
  description,
  source,
  className,
  children,
}: {
  title: string;
  description?: ReactNode;
  source: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card className={cn('flex flex-col min-w-0', className)}>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="flex-1 min-w-0">{children}</CardContent>
      <CardFooter className="text-xs text-muted-foreground">Source: {source}</CardFooter>
    </Card>
  );
}

export function Loading({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-2" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-5 w-full" />
      ))}
    </div>
  );
}

export function Failed({ error, hint }: { error: string; hint?: ReactNode }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>Couldn&apos;t load this</AlertTitle>
      <AlertDescription>
        <p className="break-words">{error}</p>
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
  error,
  empty,
  hint,
  rows,
  children,
}: {
  data: T[] | null | undefined;
  loading: boolean;
  error: string | null;
  empty: string;
  hint?: ReactNode;
  rows?: number;
  children: (rows: T[]) => ReactNode;
}) {
  if (error) return <Failed error={error} hint={hint} />;
  if (loading || !data) return <Loading rows={rows} />;
  if (data.length === 0) return <Nothing title={empty} />;
  return <>{children(data)}</>;
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone }) {
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tabular-nums">
        {tone ? <StatusBadge tone={tone}>{value}</StatusBadge> : value}
      </div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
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
