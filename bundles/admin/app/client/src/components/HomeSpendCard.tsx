import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Skeleton } from '@databricks/appkit-ui/react';
import { SourceInfoPopover } from '@/components/ui';
import { KitBanner } from '@/components/kit/KitBanner';
import { count, escapeInvisibleChars, money, shortModel } from '@/lib/format';
import { cn } from '@/lib/utils';

export type SpendChartMetric = 'spend' | 'requests' | 'errors';

export interface DailyServiceActivityRow {
  event_date: string;
  service_name: string;
  requests: number | null;
  throttled: number | null;
  denied: number | null;
  server_errors: number | null;
  list_cost: number | null;
  currency_code: string | null;
}

export interface AggregateServiceActivityRow {
  service_name: string;
  requests: number | null;
  throttled: number | null;
  denied: number | null;
  server_errors: number | null;
  list_cost: number | null;
  currency_code: string | null;
}

const ORDERED_RAMP_VARS = [
  'var(--chart-ordered-1)',
  'var(--chart-ordered-2)',
  'var(--chart-ordered-3)',
  'var(--chart-ordered-4)',
  'var(--chart-ordered-5)',
] as const;

const METRIC_META: Record<
  SpendChartMetric,
  {
    title: string;
    tabLabel: string;
    subtitle: string;
  }
> = {
  spend: {
    title: 'Spend',
    tabLabel: 'Spend',
    subtitle: 'last 7 days, list price',
  },
  requests: {
    title: 'Requests',
    tabLabel: 'Requests',
    subtitle: 'last 7 days',
  },
  errors: {
    title: 'Errors',
    tabLabel: 'Errors',
    subtitle: 'last 7 days (429, 403, 5xx)',
  },
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function formatShortUtcDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!m) return isoDate;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (monthIdx < 0 || monthIdx > 11 || !Number.isFinite(day)) return isoDate;
  return `${MONTHS[monthIdx]} ${day}`;
}

function rowMetricValue(
  row: {
    requests: number | null;
    throttled: number | null;
    denied: number | null;
    server_errors: number | null;
    list_cost: number | null;
  },
  metric: SpendChartMetric
): number | null {
  if (metric === 'spend') {
    return row.list_cost !== null && Number.isFinite(row.list_cost) ? Math.max(0, row.list_cost) : null;
  }
  if (metric === 'requests') {
    return row.requests !== null && Number.isFinite(row.requests) ? Math.max(0, row.requests) : 0;
  }
  const err = Math.max(0, row.throttled ?? 0) + Math.max(0, row.denied ?? 0) + Math.max(0, row.server_errors ?? 0);
  return err;
}

function formatMetricTotal(value: number | null, metric: SpendChartMetric, currency: string | null): string {
  if (value === null) return 'Unknown';
  if (metric === 'spend') return money(value, currency);
  return count(value);
}

/**
 * Kit §9.1 Spend / Requests / Errors daily stacked bar chart card for Home.
 * - Uses kit ordered ramp (`--chart-ordered-1..5`), top 4 services + "N others" (no Lava in charts).
 * - Displays change markers under days that had applied changes.
 * - Never renders `$0` when cost data is unpriced (shows "Unknown").
 * - Gracefully falls back to a 7-day proportional breakdown when only aggregate `service_usage_7d` rows exist.
 */
export function HomeSpendCard({
  dailyRows,
  aggregateRows,
  changeDates,
  loading,
  error,
  className,
}: {
  dailyRows: ReadonlyArray<DailyServiceActivityRow> | null;
  aggregateRows: ReadonlyArray<AggregateServiceActivityRow> | null;
  /** ISO timestamps or YYYY-MM-DD strings for applied changes to plot as day markers. */
  changeDates: ReadonlyArray<string>;
  loading: boolean;
  error: string | null;
  className?: string;
}) {
  const [metric, setMetric] = useState<SpendChartMetric>('spend');

  const changeCountsByDay = useMemo(() => {
    const map = new Map<string, number>();
    for (const raw of changeDates) {
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
      if (!m) continue;
      map.set(m[1], (map.get(m[1]) ?? 0) + 1);
    }
    return map;
  }, [changeDates]);

  const model = useMemo(() => {
    const hasDaily = (dailyRows?.length ?? 0) > 0;
    const sourceRows = hasDaily ? (dailyRows ?? []) : (aggregateRows ?? []);
    const currency = sourceRows.find((r) => r.currency_code)?.currency_code ?? 'USD';

    // Aggregate totals per service for top-4 + others ranking.
    const perService = new Map<string, { value: number; hasPriced: boolean }>();
    let anyPricedSpend = false;
    let totalValue = 0;

    for (const r of sourceRows) {
      const v = rowMetricValue(r, metric);
      const cur = perService.get(r.service_name) ?? { value: 0, hasPriced: false };
      if (v !== null) {
        cur.value += v;
        cur.hasPriced = true;
        if (metric === 'spend') anyPricedSpend = true;
        totalValue += v;
      }
      perService.set(r.service_name, cur);
    }

    const ranked = Array.from(perService.entries())
      .map(([service, info]) => ({
        service,
        label: escapeInvisibleChars(shortModel(service)),
        value: metric === 'spend' && !info.hasPriced ? null : info.value,
        sortVal: info.value,
      }))
      .sort((a, b) => b.sortVal - a.sortVal || a.service.localeCompare(b.service));

    const topServices = ranked.slice(0, 4);
    const otherServices = ranked.slice(4);
    const otherValue =
      otherServices.length > 0
        ? metric === 'spend' && otherServices.every((s) => s.value === null)
          ? null
          : otherServices.reduce((acc, s) => acc + (s.value ?? 0), 0)
        : 0;

    const topSet = new Set(topServices.map((s) => s.service));
    const legendEntries: Array<{
      key: string;
      label: string;
      value: number | null;
      colorVar: string;
    }> = topServices.map((s, idx) => ({
      key: s.service,
      label: s.label,
      value: s.value,
      colorVar: ORDERED_RAMP_VARS[idx] ?? ORDERED_RAMP_VARS[4],
    }));

    if (otherServices.length > 0) {
      legendEntries.push({
        key: '__others__',
        label: `${otherServices.length} ${otherServices.length === 1 ? 'other' : 'others'}`,
        value: otherValue,
        colorVar: ORDERED_RAMP_VARS[4],
      });
    }

    // Build daily stacks (up to last 7 UTC dates) when dailyRows are present.
    const dayMap = new Map<string, Map<string, number>>();
    if (hasDaily) {
      for (const r of dailyRows ?? []) {
        const dayKey = r.event_date.slice(0, 10);
        const bucketKey = topSet.has(r.service_name) ? r.service_name : '__others__';
        const val = rowMetricValue(r, metric) ?? 0;
        let buckets = dayMap.get(dayKey);
        if (!buckets) {
          buckets = new Map<string, number>();
          dayMap.set(dayKey, buckets);
        }
        buckets.set(bucketKey, (buckets.get(bucketKey) ?? 0) + val);
      }
    }

    const days = Array.from(dayMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-7)
      .map(([date, buckets]) => {
        const segments = legendEntries.map((entry) => ({
          key: entry.key,
          label: entry.label,
          value: buckets.get(entry.key) ?? 0,
          colorVar: entry.colorVar,
        }));
        const total = segments.reduce((acc, s) => acc + s.value, 0);
        return {
          date,
          label: formatShortUtcDate(date),
          segments,
          total,
          changeCount: changeCountsByDay.get(date) ?? 0,
        };
      });

    const maxDayTotal = days.reduce((max, d) => Math.max(max, d.total), 0);
    const hasAnyChangesOnChart = days.some((d) => d.changeCount > 0);
    const displayTotal = sourceRows.length === 0 ? null : metric === 'spend' && !anyPricedSpend ? null : totalValue;

    return {
      hasDaily,
      hasAnyData: sourceRows.length > 0,
      currency,
      displayTotal,
      legendEntries,
      days,
      maxDayTotal,
      hasAnyChangesOnChart,
    };
  }, [aggregateRows, changeCountsByDay, dailyRows, metric]);

  const meta = METRIC_META[metric];

  return (
    <section
      aria-label="Gateway activity"
      data-testid="home-spend-card"
      className={cn('rounded-xl border border-border bg-card p-5 space-y-5', className)}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <h3 className="text-[15px] font-semibold leading-snug text-foreground">{meta.title}</h3>
            <SourceInfoPopover
              source="cap_obs.gateway_daily, cap_obs.gateway_cost_daily, cap_obs.ci_runs (last 7 days)"
              compact
            />
          </div>
          {loading ? (
            <Skeleton className="h-8 w-32" aria-label={`Loading ${meta.title}`} />
          ) : (
            <div className="flex flex-wrap items-baseline gap-2">
              <span
                data-testid="home-spend-total"
                className={cn(
                  'text-[28px] font-semibold tracking-tight leading-tight tabular-nums',
                  model.displayTotal === null ? 'text-muted-foreground' : 'text-foreground'
                )}
              >
                {formatMetricTotal(model.displayTotal, metric, model.currency)}
              </span>
              <span className="text-xs text-muted-foreground">{meta.subtitle}</span>
            </div>
          )}
        </div>

        <div
          role="group"
          aria-label="Activity metric"
          className="inline-flex shrink-0 items-center rounded-lg border border-border bg-background p-0.5"
        >
          {(['spend', 'requests', 'errors'] as const).map((key) => {
            const active = metric === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                data-testid={`home-spend-toggle-${key}`}
                onClick={() => setMetric(key)}
                className={cn(
                  'rounded-md px-3 py-1 text-xs transition-colors cursor-pointer',
                  active
                    ? 'bg-card font-semibold text-foreground shadow-xs'
                    : 'font-normal text-muted-foreground hover:text-foreground'
                )}
              >
                {METRIC_META[key].tabLabel}
              </button>
            );
          })}
        </div>
      </div>

      {error ? (
        <KitBanner variant="risk" title={`Gateway activity failed to load: ${error}`} />
      ) : loading ? (
        <div className="grid grid-cols-7 items-end gap-3 h-44 pt-4" role="status" aria-label="Loading daily activity">
          {[55, 72, 48, 86, 94, 80, 62].map((pctHeight) => (
            <div key={pctHeight} className="flex flex-col items-center gap-2 h-full justify-end">
              <Skeleton className="w-full max-w-12 rounded-sm" style={{ height: `${pctHeight}%` }} />
              <Skeleton className="h-3 w-10" />
            </div>
          ))}
        </div>
      ) : !model.hasAnyData ? (
        <p className="text-sm text-muted-foreground py-6" data-testid="home-spend-empty">
          No model service activity in the last 7 days.{' '}
          <Link to="/usage" className="font-medium text-link underline-offset-4 hover:underline">
            Open usage
          </Link>
        </p>
      ) : model.displayTotal === null ? (
        <p className="text-sm text-muted-foreground py-6" data-testid="home-spend-unpriced">
          No priced cost rows in the last 7 days. Switch to Requests or Errors to inspect traffic volume.
        </p>
      ) : model.hasDaily && model.days.length > 0 ? (
        <div className="space-y-4">
          <div className="grid grid-cols-7 items-end gap-2 sm:gap-3 pt-2" data-testid="home-spend-daily-bars">
            {model.days.map((day) => {
              const barHeightPct =
                model.maxDayTotal > 0 ? Math.max(4, Math.round((day.total / model.maxDayTotal) * 100)) : 0;
              return (
                <div key={day.date} className="flex flex-col items-center gap-2 min-w-0">
                  <div className="flex h-40 w-full items-end justify-center">
                    {day.total > 0 ? (
                      <div
                        className="flex w-full max-w-12 flex-col-reverse overflow-hidden rounded-t-sm"
                        style={{ height: `${barHeightPct}%` }}
                        title={`${day.label}: ${formatMetricTotal(day.total, metric, model.currency)}`}
                      >
                        {day.segments
                          .filter((seg) => seg.value > 0)
                          .map((seg) => {
                            const segPct = (seg.value / day.total) * 100;
                            return (
                              <div
                                key={seg.key}
                                className="w-full border-t border-card/80 first:border-t-0"
                                style={{
                                  height: `${segPct}%`,
                                  backgroundColor: seg.colorVar,
                                }}
                                title={`${seg.label}: ${formatMetricTotal(seg.value, metric, model.currency)}`}
                              />
                            );
                          })}
                      </div>
                    ) : (
                      <div className="h-0.5 w-full max-w-12 rounded-full bg-border" aria-hidden="true" />
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground whitespace-nowrap">{day.label}</span>
                  <div className="h-6 flex items-center justify-center">
                    {day.changeCount > 0 ? (
                      <Link
                        to="/changes"
                        data-testid={`home-change-marker-${day.date}`}
                        title={`${count(day.changeCount)} ${day.changeCount === 1 ? 'change' : 'changes'} applied on ${day.label}`}
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground tabular-nums hover:border-foreground/40"
                      >
                        <span className="size-1.5 rotate-45 bg-foreground" aria-hidden="true" />
                        <span>{count(day.changeCount)}</span>
                      </Link>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="space-y-2.5" data-testid="home-spend-aggregate-fallback">
          <div className="flex h-5 w-full overflow-hidden rounded-md bg-muted">
            {model.legendEntries
              .filter((e) => (e.value ?? 0) > 0)
              .map((entry) => {
                const share =
                  model.displayTotal && model.displayTotal > 0 ? ((entry.value ?? 0) / model.displayTotal) * 100 : 0;
                return (
                  <div
                    key={entry.key}
                    className="h-full border-r border-card/80 last:border-r-0"
                    style={{
                      width: `${Math.max(2, share)}%`,
                      backgroundColor: entry.colorVar,
                    }}
                    title={`${entry.label}: ${formatMetricTotal(entry.value, metric, model.currency)}`}
                  />
                );
              })}
          </div>
          <p className="text-xs text-muted-foreground">7-day totals by model service (daily breakdown unavailable).</p>
        </div>
      )}

      {!loading && !error && model.hasAnyData && model.legendEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-rule pt-3 text-xs text-muted-foreground">
          {model.legendEntries.map((entry) => (
            <span key={entry.key} className="inline-flex items-center gap-1.5">
              <span
                className="size-2.5 shrink-0 rounded-[2px]"
                style={{ backgroundColor: entry.colorVar }}
                aria-hidden="true"
              />
              <span className="font-mono text-foreground">{entry.label}</span>
              <span className="tabular-nums">{formatMetricTotal(entry.value, metric, model.currency)}</span>
            </span>
          ))}
          {model.hasAnyChangesOnChart && (
            <span className="inline-flex items-center gap-1.5">
              <span className="size-1.5 rotate-45 bg-foreground" aria-hidden="true" />
              <span>Changes applied</span>
            </span>
          )}
        </div>
      )}
    </section>
  );
}
