import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Skeleton } from '@databricks/appkit-ui/react';
import { SourceInfoPopover } from '@/components/ui';
import { UsageRollupStamp } from '@/components/UsageRollupStamp';
import { KitBanner } from '@/components/kit/KitBanner';
import { count, escapeInvisibleChars, money, shortModel } from '@/lib/format';
import { computeUsageRollupFreshness } from '@/lib/usage-rollup-freshness';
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
  unpriced_rows?: number | null;
  currency_code: string | null;
  refreshed_at?: string | null;
}

export interface AggregateServiceActivityRow {
  service_name: string;
  requests: number | null;
  throttled: number | null;
  denied: number | null;
  server_errors: number | null;
  list_cost: number | null;
  unpriced_rows?: number | null;
  currency_code: string | null;
  refreshed_at?: string | null;
}

export interface SpendCardQueryStatus {
  loading: boolean;
  data: ReadonlyArray<unknown> | null;
  error?: string | null;
}

export interface DailyChangeMarkerRow {
  event_date: string;
  change_count: number | null;
}

/**
 * Expand per-UTC-day change counts (`change_markers_daily.obo.sql`) into day-date entries
 * for `HomeSpendCard`'s `changeDates` prop. Ignores invalid dates and non-positive counts.
 */
export function expandDailyChangeMarkers(rows: ReadonlyArray<DailyChangeMarkerRow> | null | undefined): string[] {
  if (!rows || rows.length === 0) return [];
  const dates: string[] = [];
  for (const row of rows) {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec((row.event_date ?? '').trim());
    if (!match) continue;
    const countValue = row.change_count;
    if (typeof countValue !== 'number' || !Number.isFinite(countValue) || countValue <= 0) continue;
    const n = Math.floor(countValue);
    for (let i = 0; i < n; i += 1) {
      dates.push(match[1]);
    }
  }
  return dates;
}

/**
 * Keep HomeSpendCard on its daily-bar skeleton while `service_usage_daily_7d` is still
 * loading with no data and no error, even if `service_usage_7d` already has data (live or
 * from cross-page SWR cache). Fall back to aggregate rows only after daily settles with an
 * error or zero completed-day rows (and wait if aggregate is still loading in that path).
 */
export function isSpendCardLoading(daily: SpendCardQueryStatus, aggregate: SpendCardQueryStatus): boolean {
  const dailyPending = daily.loading && daily.data === null && !daily.error;
  if (dailyPending) return true;
  const dailyUnavailable = Boolean(daily.error) || (daily.data?.length ?? 0) === 0;
  const aggregatePending = aggregate.loading && aggregate.data === null && !aggregate.error;
  return dailyUnavailable && aggregatePending;
}

const ORDERED_RAMP_VARS = [
  'var(--chart-ordered-1)',
  'var(--chart-ordered-2)',
  'var(--chart-ordered-3)',
  'var(--chart-ordered-4)',
  'var(--chart-ordered-5)',
] as const;

const UNPRICED_HATCH_BG =
  'repeating-linear-gradient(-45deg, var(--color-muted) 0px, var(--color-muted) 4px, var(--color-border) 4px, var(--color-border) 8px)';

const METRIC_META: Record<
  SpendChartMetric,
  {
    title: string;
    tabLabel: string;
    subtitle: string;
    aggregateSubtitle: string;
  }
> = {
  spend: {
    title: 'Spend',
    tabLabel: 'Spend',
    subtitle: 'last 7 completed UTC days, list price',
    aggregateSubtitle: 'last 7 days incl. today UTC, list price',
  },
  requests: {
    title: 'Requests',
    tabLabel: 'Requests',
    subtitle: 'last 7 completed UTC days',
    aggregateSubtitle: 'last 7 days incl. today UTC',
  },
  errors: {
    title: 'Errors',
    tabLabel: 'Errors',
    subtitle: 'last 7 completed UTC days (429, 403, 5xx)',
    aggregateSubtitle: 'last 7 days incl. today UTC (429, 403, 5xx)',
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

function rowHasUnpricedSpend(row: {
  requests: number | null;
  list_cost: number | null;
  unpriced_rows?: number | null;
}): boolean {
  if ((row.unpriced_rows ?? 0) > 0) return true;
  if (row.list_cost === null && (row.requests ?? 0) > 0) return true;
  return false;
}

function formatMetricTotal(value: number | null, metric: SpendChartMetric, currency: string | null): string {
  if (value === null) return 'Unknown';
  if (metric === 'spend') return money(value, currency);
  return count(value);
}

/**
 * Kit §9.1 Spend / Requests / Errors daily stacked bar chart card for Home.
 * - Uses kit ordered ramp (`--chart-ordered-1..5`), top 4 services + "N others" (no Lava in charts).
 * - Windows daily rows to the same 7 completed UTC days before computing bars, legend totals, and headline total.
 * - Displays kit Partial marker + hatched Unknown segments when any model traffic is unpriced (never $0 or height 0).
 * - Displays change markers under days that had applied changes.
 * - Gracefully falls back to a 7-day proportional breakdown when only aggregate `service_usage_7d` rows exist.
 */
export function HomeSpendCard({
  dailyRows,
  aggregateRows,
  changeDates,
  loading,
  error,
  suppressErrorBanner = false,
  className,
}: {
  dailyRows: ReadonlyArray<DailyServiceActivityRow> | null;
  aggregateRows: ReadonlyArray<AggregateServiceActivityRow> | null;
  /** ISO timestamps or YYYY-MM-DD strings for applied changes to plot as day markers. */
  changeDates: ReadonlyArray<string>;
  loading: boolean;
  error: string | null;
  /** Suppress the inline Maroon banner when Home renders one consolidated error banner (4c S2). */
  suppressErrorBanner?: boolean;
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
    // M17 S1: keep bars, legend totals, and card headline total strictly on the exact same 7-day window.
    let windowedDaily: ReadonlyArray<DailyServiceActivityRow> = [];
    if (hasDaily) {
      const uniqueDates = Array.from(new Set((dailyRows ?? []).map((r) => r.event_date.slice(0, 10))))
        .sort((a, b) => a.localeCompare(b))
        .slice(-7);
      const allowedDates = new Set(uniqueDates);
      windowedDaily = (dailyRows ?? []).filter((r) => allowedDates.has(r.event_date.slice(0, 10)));
    }
    const sourceRows: ReadonlyArray<AggregateServiceActivityRow> = hasDaily ? windowedDaily : (aggregateRows ?? []);
    const currency = sourceRows.find((r) => r.currency_code)?.currency_code ?? 'USD';

    // Aggregate totals per service for top-4 + others ranking.
    const perService = new Map<string, { value: number; hasPriced: boolean; hasUnpriced: boolean }>();
    let anyPricedSpend = false;
    let anyUnpricedSpend = false;
    let totalValue = 0;

    for (const r of sourceRows) {
      const v = rowMetricValue(r, metric);
      const unpriced = rowHasUnpricedSpend(r);
      const cur = perService.get(r.service_name) ?? { value: 0, hasPriced: false, hasUnpriced: false };
      if (unpriced) {
        cur.hasUnpriced = true;
        anyUnpricedSpend = true;
      }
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
        hasUnpriced: metric === 'spend' && info.hasUnpriced,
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
    const otherHasUnpriced = metric === 'spend' && otherServices.some((s) => s.hasUnpriced);

    const topSet = new Set(topServices.map((s) => s.service));
    const legendEntries: Array<{
      key: string;
      label: string;
      value: number | null;
      hasUnpriced: boolean;
      colorVar: string;
    }> = topServices.map((s, idx) => ({
      key: s.service,
      label: s.label,
      value: s.value,
      hasUnpriced: s.hasUnpriced,
      colorVar: ORDERED_RAMP_VARS[idx] ?? ORDERED_RAMP_VARS[4],
    }));

    if (otherServices.length > 0) {
      legendEntries.push({
        key: '__others__',
        label: `${otherServices.length} ${otherServices.length === 1 ? 'other' : 'others'}`,
        value: otherValue,
        hasUnpriced: otherHasUnpriced,
        colorVar: ORDERED_RAMP_VARS[4],
      });
    }

    // Build daily stacks over the exact 7-day window when dailyRows are present.
    const dayMap = new Map<string, { buckets: Map<string, number>; unpricedLabels: Set<string> }>();
    if (hasDaily) {
      for (const r of windowedDaily) {
        const dayKey = r.event_date.slice(0, 10);
        const bucketKey = topSet.has(r.service_name) ? r.service_name : '__others__';
        const val = rowMetricValue(r, metric);
        let entry = dayMap.get(dayKey);
        if (!entry) {
          entry = { buckets: new Map<string, number>(), unpricedLabels: new Set<string>() };
          dayMap.set(dayKey, entry);
        }
        if (val !== null) {
          entry.buckets.set(bucketKey, (entry.buckets.get(bucketKey) ?? 0) + val);
        }
        if (metric === 'spend' && rowHasUnpricedSpend(r)) {
          entry.unpricedLabels.add(escapeInvisibleChars(shortModel(r.service_name)));
        }
      }
    }

    const days = Array.from(dayMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, { buckets, unpricedLabels }]) => {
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
          unpricedServices: Array.from(unpricedLabels),
          changeCount: changeCountsByDay.get(date) ?? 0,
        };
      });

    const maxDayTotal = days.reduce((max, d) => Math.max(max, d.total), 0);
    const hasAnyChangesOnChart = days.some((d) => d.changeCount > 0);
    const displayTotal = sourceRows.length === 0 ? null : metric === 'spend' && !anyPricedSpend ? null : totalValue;
    const hasPartialPricing = metric === 'spend' && anyUnpricedSpend;

    return {
      hasDaily,
      hasAnyData: sourceRows.length > 0,
      currency,
      displayTotal,
      hasPartialPricing,
      legendEntries,
      days,
      maxDayTotal,
      hasAnyChangesOnChart,
    };
  }, [aggregateRows, changeCountsByDay, dailyRows, metric]);

  const meta = METRIC_META[metric];
  const usingAggregateFallback = !model.hasDaily && model.hasAnyData;
  const activeSubtitle = usingAggregateFallback ? meta.aggregateSubtitle : meta.subtitle;
  const rollupFreshness = useMemo(
    () => computeUsageRollupFreshness(model.hasDaily ? dailyRows : aggregateRows),
    [aggregateRows, dailyRows, model.hasDaily]
  );

  return (
    <section
      aria-label="Gateway activity"
      data-testid="home-spend-card"
      className={cn('rounded-xl border border-border bg-card p-5 space-y-5', className)}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="text-[15px] font-semibold leading-snug text-foreground">{meta.title}</h3>
            <SourceInfoPopover
              source={
                usingAggregateFallback
                  ? 'cap_obs.service_usage_7d_rollup (last 7 days incl. today UTC)'
                  : 'cap_obs.service_usage_daily_7d_rollup, cap_obs.ci_runs (last 7 completed UTC days)'
              }
              compact
            />
            {!loading && !error && <UsageRollupStamp freshness={rollupFreshness} testId="home-spend-rollup-stamp" />}
          </div>
          {loading ? (
            <Skeleton className="h-8 w-32" aria-label={`Loading ${meta.title}`} />
          ) : error ? (
            <div className="text-[28px] font-semibold tracking-tight leading-tight text-muted-foreground">Unknown</div>
          ) : !model.hasAnyData ? (
            <div className="flex flex-wrap items-baseline gap-2">
              <span
                data-testid="home-spend-total"
                className="text-[22px] font-semibold tracking-tight leading-tight text-muted-foreground"
              >
                Awaiting first rollup
              </span>
              <span data-testid="home-spend-subtitle" className="text-xs text-muted-foreground">
                {activeSubtitle}
              </span>
            </div>
          ) : (
            <div className="space-y-1">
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
                <span data-testid="home-spend-subtitle" className="text-xs text-muted-foreground">
                  {activeSubtitle}
                </span>
              </div>
              {model.hasPartialPricing && model.displayTotal !== null && (
                <div
                  data-testid="home-spend-partial"
                  className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
                >
                  <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                  <span>Partial: some models unpriced</span>
                </div>
              )}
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
        suppressErrorBanner ? (
          <p className="text-sm text-muted-foreground py-4" data-testid="home-spend-unavailable">
            Gateway activity is unavailable. Retry above to reload.
          </p>
        ) : (
          <KitBanner variant="risk" title={error} />
        )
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
          No rolled-up model service activity yet — awaiting first rollup.{' '}
          <Link to="/usage" className="font-medium text-link underline-offset-4 hover:underline">
            Open usage
          </Link>
        </p>
      ) : model.displayTotal === null ? (
        <p className="text-sm text-muted-foreground py-6" data-testid="home-spend-unpriced">
          No priced cost rows in the{' '}
          {usingAggregateFallback ? 'last 7 days incl. today UTC' : 'last 7 completed UTC days'}. Switch to Requests or
          Errors to inspect traffic volume.
        </p>
      ) : model.hasDaily && model.days.length > 0 ? (
        <div className="space-y-4">
          <div className="grid grid-cols-7 items-end gap-2 sm:gap-3 pt-2" data-testid="home-spend-daily-bars">
            {model.days.map((day) => {
              const barHeightPct =
                model.maxDayTotal > 0 ? Math.max(4, Math.round((day.total / model.maxDayTotal) * 100)) : 0;
              const hasUnpriced = day.unpricedServices.length > 0;
              const unpricedNames = day.unpricedServices.join(', ');
              const dayTooltip =
                day.total > 0
                  ? hasUnpriced
                    ? `${day.label}: ${formatMetricTotal(day.total, metric, model.currency)} + Unknown (${unpricedNames} unpriced)`
                    : `${day.label}: ${formatMetricTotal(day.total, metric, model.currency)}`
                  : hasUnpriced
                    ? `${day.label}: Unknown (${unpricedNames} unpriced)`
                    : `${day.label}: ${formatMetricTotal(0, metric, model.currency)}`;

              return (
                <div key={day.date} className="flex flex-col items-center gap-2 min-w-0">
                  <div className="flex h-40 w-full flex-col items-center justify-end gap-1">
                    {hasUnpriced && (
                      <div
                        data-testid={`home-spend-unpriced-segment-${day.date}`}
                        className="w-full max-w-12 rounded-sm border border-dashed border-muted-foreground/60 px-1 text-center text-xs font-medium leading-4 text-muted-foreground truncate"
                        style={{ backgroundImage: UNPRICED_HATCH_BG }}
                        title={`${day.label}: Unknown (${unpricedNames} unpriced)`}
                      >
                        ?
                      </div>
                    )}
                    {day.total > 0 ? (
                      <div
                        className="flex w-full max-w-12 flex-col-reverse overflow-hidden rounded-t-sm"
                        style={{ height: `${barHeightPct}%` }}
                        title={dayTooltip}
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
                    ) : !hasUnpriced ? (
                      <div className="h-0.5 w-full max-w-12 rounded-full bg-border" aria-hidden="true" />
                    ) : null}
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
                    title={
                      entry.hasUnpriced
                        ? `${entry.label}: ${formatMetricTotal(entry.value, metric, model.currency)} (partly unpriced)`
                        : `${entry.label}: ${formatMetricTotal(entry.value, metric, model.currency)}`
                    }
                  />
                );
              })}
            {model.hasPartialPricing && (
              <div
                data-testid="home-spend-unpriced-aggregate"
                className="h-full min-w-6 border-l border-dashed border-muted-foreground/60"
                style={{ backgroundImage: UNPRICED_HATCH_BG }}
                title="Unknown (some models unpriced)"
              />
            )}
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
                style={
                  entry.value === null
                    ? { backgroundImage: UNPRICED_HATCH_BG, border: '1px dashed var(--color-muted-foreground)' }
                    : { backgroundColor: entry.colorVar }
                }
                aria-hidden="true"
              />
              <span className="font-mono text-foreground">{entry.label}</span>
              <span className="tabular-nums">
                {formatMetricTotal(entry.value, metric, model.currency)}
                {entry.value !== null && entry.hasUnpriced ? ' (partial)' : ''}
              </span>
            </span>
          ))}
          {model.hasPartialPricing && model.displayTotal !== null && (
            <span className="inline-flex items-center gap-1.5">
              <span
                className="size-2.5 shrink-0 rounded-[2px] border border-dashed border-muted-foreground/60"
                style={{ backgroundImage: UNPRICED_HATCH_BG }}
                aria-hidden="true"
              />
              <span>Unpriced (Unknown)</span>
            </span>
          )}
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
