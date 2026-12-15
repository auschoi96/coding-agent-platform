import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button') =>
    function MockUi({ children, className }: { children?: ReactNode; className?: string; [k: string]: unknown }) {
      if (tag === 'span') return <span className={className}>{children}</span>;
      if (tag === 'button')
        return (
          <button type="button" className={className}>
            {children}
          </button>
        );
      return <div className={className}>{children}</div>;
    };
  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Empty: mk('div'),
    EmptyDescription: mk('div'),
    EmptyHeader: mk('div'),
    EmptyTitle: mk('div'),
    Popover: mk('div'),
    PopoverContent: mk('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: mk('div'),
  };
});

import {
  expandDailyChangeMarkers,
  HomeSpendCard,
  isSpendCardLoading,
  type DailyChangeMarkerRow,
  type DailyServiceActivityRow,
} from '@/components/HomeSpendCard';

const DAILY_FIXTURE: DailyServiceActivityRow[] = [
  {
    event_date: '2026-12-01',
    service_name: 'cat.cap_gateway.svc_a',
    requests: 1000,
    throttled: 12,
    denied: 2,
    server_errors: 1,
    list_cost: 120.5,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-01',
    service_name: 'cat.cap_gateway.svc_b',
    requests: 500,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 80.25,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_a',
    requests: 800,
    throttled: 5,
    denied: 0,
    server_errors: 0,
    list_cost: 90.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_c',
    requests: 300,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 40.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_d',
    requests: 200,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 20.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_e',
    requests: 100,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 10.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_f',
    requests: 50,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 5.0,
    currency_code: 'USD',
  },
];

describe('HomeSpendCard', () => {
  it('renders daily stacked bars with top 4 services + others, ordered chart vars, and change markers', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={DAILY_FIXTURE}
          aggregateRows={null}
          changeDates={['2026-12-02T09:00:00Z', '2026-12-02T14:00:00Z']}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );

    expect(html).toContain('$365.75');
    expect(html).toContain('last 7 completed UTC days, list price');
    expect(html).toContain('data-testid="home-spend-daily-bars"');
    expect(html).toContain('var(--chart-ordered-1)');
    expect(html).toContain('svc_a');
    expect(html).toContain('2 others');
    expect(html).toContain('data-testid="home-change-marker-2026-12-02"');
    expect(html).toContain('Changes applied');
  });

  it('switches cleanly between Spend, Requests, and Errors via toggle buttons', () => {
    const dom = installTestDom();
    const { unmount } = mountReact(
      <MemoryRouter>
        <HomeSpendCard dailyRows={DAILY_FIXTURE} aggregateRows={null} changeDates={[]} loading={false} error={null} />
      </MemoryRouter>,
      dom.container
    );

    const findByTestId = (
      root: unknown,
      id: string
    ): { textContent?: string; dispatchEvent?: (e: Event) => boolean } | null => {
      if (!root || typeof root !== 'object') return null;
      const rec = root as {
        getAttribute?: (n: string) => string | null;
        childNodes?: unknown[];
        textContent?: string;
        dispatchEvent?: (e: Event) => boolean;
      };
      if (rec.getAttribute?.('data-testid') === id) return rec;
      for (const c of rec.childNodes ?? []) {
        const hit = findByTestId(c, id);
        if (hit) return hit;
      }
      return null;
    };

    const reactPropsOf = (el: unknown): { onClick?: () => void } => {
      if (!el || typeof el !== 'object') return {};
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      return entry ? (entry[1] as { onClick?: () => void }) : {};
    };

    try {
      expect(findByTestId(dom.container, 'home-spend-total')?.textContent).toBe('$365.75');

      const reqBtn = findByTestId(dom.container, 'home-spend-toggle-requests');
      act(() => {
        reactPropsOf(reqBtn).onClick?.();
      });
      expect(findByTestId(dom.container, 'home-spend-total')?.textContent).toBe('2,950');

      const errBtn = findByTestId(dom.container, 'home-spend-toggle-errors');
      act(() => {
        reactPropsOf(errBtn).onClick?.();
      });
      expect(findByTestId(dom.container, 'home-spend-total')?.textContent).toBe('20');
    } finally {
      unmount();
      dom.cleanup();
    }
  });

  it('renders Unknown (never $0) when cost rows are unpriced, and handles loading/empty/error states', () => {
    const unpricedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={null}
          aggregateRows={[
            {
              service_name: 'cat.cap_gateway.unpriced',
              requests: 400,
              throttled: 0,
              denied: 0,
              server_errors: 0,
              list_cost: null,
              currency_code: null,
            },
          ]}
          changeDates={[]}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );
    expect(unpricedHtml).toContain('>Unknown<');
    expect(unpricedHtml).not.toContain('Partial: some models unpriced');
    expect(unpricedHtml).not.toContain('Unpriced (Unknown)');
    expect(unpricedHtml).not.toContain('$0');

    const loadingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={null} aggregateRows={null} changeDates={[]} loading error={null} />
      </MemoryRouter>
    );
    expect(loadingHtml).toContain('Loading daily activity');
    expect(loadingHtml).not.toContain('$0');

    const emptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={[]} aggregateRows={[]} changeDates={[]} loading={false} error={null} />
      </MemoryRouter>
    );
    expect(emptyHtml).toContain('data-testid="home-spend-empty"');

    const errorHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={null} aggregateRows={null} changeDates={[]} loading={false} error="Query failed" />
      </MemoryRouter>
    );
    expect(errorHtml).toContain('Query failed');
  });

  it('M17 S1: windows bars, legend totals, and headline total to the exact same 7 days when >7 dates are supplied', () => {
    const eightDays: DailyServiceActivityRow[] = Array.from({ length: 8 }, (_, idx) => ({
      event_date: `2026-11-${String(23 + idx).padStart(2, '0')}`,
      service_name: 'cat.cap_gateway.svc_a',
      requests: 100,
      throttled: 0,
      denied: 0,
      server_errors: 0,
      list_cost: idx === 0 ? 500 : 10, // day 0 ($500) falls outside the 7-day window; last 7 days = $70
      unpriced_rows: 0,
      currency_code: 'USD',
    }));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={eightDays} aggregateRows={null} changeDates={[]} loading={false} error={null} />
      </MemoryRouter>
    );

    // Headline total and legend must both sum only the 7 plotted days ($70), never including the 8th day ($570).
    expect(html).toContain('$70.00');
    expect(html).not.toContain('$570');
    expect(html).not.toContain('Nov 23');
    expect(html).toContain('Nov 24');
    expect(html).toContain('Nov 30');
  });

  it('M17 S2: shows kit Partial marker and hatched Unknown segment (never height 0 or $0) when any rows are unpriced', () => {
    const mixedRows: DailyServiceActivityRow[] = [
      {
        event_date: '2026-12-01',
        service_name: 'cat.cap_gateway.priced_svc',
        requests: 200,
        throttled: 0,
        denied: 0,
        server_errors: 0,
        list_cost: 42.5,
        unpriced_rows: 1,
        currency_code: 'USD',
      },
      {
        event_date: '2026-12-02',
        service_name: 'cat.cap_gateway.unpriced_svc',
        requests: 150,
        throttled: 0,
        denied: 0,
        server_errors: 0,
        list_cost: null,
        unpriced_rows: 2,
        currency_code: 'USD',
      },
    ];
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={mixedRows} aggregateRows={null} changeDates={[]} loading={false} error={null} />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="home-spend-partial"');
    expect(html).toContain('Partial: some models unpriced');
    expect(html).toContain('data-testid="home-spend-unpriced-segment-2026-12-01"');
    expect(html).toContain('data-testid="home-spend-unpriced-segment-2026-12-02"');
    expect(html).toContain('Unknown (unpriced_svc unpriced)');
    expect(html).toContain('Unpriced (Unknown)');
    expect(html).toContain('(partial)');
    expect(html).not.toContain('$0');
  });

  it('isSpendCardLoading stays true while daily is loading even if aggregate is ready, and settles cleanly in every order', () => {
    const row = { service_name: 'cat.cap_gateway.svc_a' };
    // Both loading -> skeleton
    expect(
      isSpendCardLoading({ loading: true, data: null, error: null }, { loading: true, data: null, error: null })
    ).toBe(true);
    // Daily loading while aggregate already resolved (race or cross-page SWR hit) -> skeleton, never horizontal flash
    expect(
      isSpendCardLoading({ loading: true, data: null, error: null }, { loading: false, data: [row], error: null })
    ).toBe(true);
    // Daily resolved first while aggregate still loading -> daily bars immediately
    expect(
      isSpendCardLoading({ loading: false, data: [row], error: null }, { loading: true, data: null, error: null })
    ).toBe(false);
    // Daily errored while aggregate still loading -> wait on aggregate before showing fallback/error
    expect(
      isSpendCardLoading({ loading: false, data: null, error: 'timeout' }, { loading: true, data: null, error: null })
    ).toBe(true);
    // Daily errored and aggregate ready -> show aggregate fallback
    expect(
      isSpendCardLoading({ loading: false, data: null, error: 'timeout' }, { loading: false, data: [row], error: null })
    ).toBe(false);
    // Daily returned 0 completed days while aggregate still loading -> wait on aggregate
    expect(
      isSpendCardLoading({ loading: false, data: [], error: null }, { loading: true, data: null, error: null })
    ).toBe(true);
    // Daily returned 0 completed days and aggregate ready (day-1 traffic) -> show aggregate fallback
    expect(
      isSpendCardLoading({ loading: false, data: [], error: null }, { loading: false, data: [row], error: null })
    ).toBe(false);
    // Both errored -> error banner (not loading)
    expect(
      isSpendCardLoading({ loading: false, data: null, error: 'e1' }, { loading: false, data: null, error: 'e2' })
    ).toBe(false);
    // Both empty -> empty state (not loading)
    expect(
      isSpendCardLoading({ loading: false, data: [], error: null }, { loading: false, data: [], error: null })
    ).toBe(false);
  });

  it('labels aggregate fallback headline honestly as including today UTC (never completed UTC days)', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={null}
          aggregateRows={[
            {
              service_name: 'cat.cap_gateway.svc_a',
              requests: 400,
              throttled: 0,
              denied: 0,
              server_errors: 0,
              list_cost: 95.5,
              currency_code: 'USD',
            },
          ]}
          changeDates={[]}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="home-spend-aggregate-fallback"');
    expect(html).toContain('$95.50');
    expect(html).toContain('last 7 days incl. today UTC, list price');
    expect(html).not.toContain('last 7 completed UTC days');
  });

  it('26-group fixture: plots exact per-day markers (2/5/5/9 for Dec 6/7/8/9) without LIMIT 10 truncation and excludes today UTC + non-apply/failed runs', () => {
    interface CiRunRow {
      workflow: string;
      run_id: string;
      event: string;
      conclusion: string;
      recorded_at: string;
    }

    // Mirrors live cap_obs.ci_runs: 26 successful apply groups across Dec 6..10
    // (2 on Dec 6, 5 on Dec 7, 5 on Dec 8, 9 on Dec 9, 5 on incomplete today Dec 10),
    // including multi-row (workflow, run_id) groups plus negative controls that must be excluded.
    const groupsSpec: Array<{ day: string; count: number }> = [
      { day: '2026-12-06', count: 2 },
      { day: '2026-12-07', count: 5 },
      { day: '2026-12-08', count: 5 },
      { day: '2026-12-09', count: 9 },
      { day: '2026-12-10', count: 5 },
    ];
    const ciRuns: CiRunRow[] = [];
    let seq = 1;
    for (const { day, count } of groupsSpec) {
      for (let i = 0; i < count; i += 1) {
        const runId = `run-${seq++}`;
        const hh = String(8 + i).padStart(2, '0');
        // Multi-row apply group (terraform + bundles) must count once per (workflow, run_id).
        ciRuns.push(
          {
            workflow: 'cap-deploy',
            run_id: runId,
            event: 'workflow_dispatch',
            conclusion: 'success',
            recorded_at: `${day}T${hh}:00:00Z`,
          },
          {
            workflow: 'cap-deploy',
            run_id: runId,
            event: 'workflow_dispatch',
            conclusion: 'success',
            recorded_at: `${day}T${hh}:05:00Z`,
          }
        );
      }
    }
    expect(seq - 1).toBe(26);

    // Negative controls that change_markers_daily.obo.sql must exclude:
    ciRuns.push(
      {
        workflow: 'cap-deploy-plan',
        run_id: 'plan-1',
        event: 'schedule',
        conclusion: 'success',
        recorded_at: '2026-12-08T12:00:00Z',
      },
      {
        workflow: 'cap-deploy',
        run_id: 'pr-1',
        event: 'pull_request',
        conclusion: 'success',
        recorded_at: '2026-12-08T13:00:00Z',
      },
      // Partially failed group: one success row + one failure row -> excluded by HAVING count_if(conclusion <> 'success') = 0
      {
        workflow: 'cap-deploy',
        run_id: 'partial-fail-1',
        event: 'workflow_dispatch',
        conclusion: 'success',
        recorded_at: '2026-12-09T20:00:00Z',
      },
      {
        workflow: 'cap-deploy',
        run_id: 'partial-fail-1',
        event: 'workflow_dispatch',
        conclusion: 'failure',
        recorded_at: '2026-12-09T20:02:00Z',
      }
    );

    // Reference implementation of change_markers_daily.obo.sql for today UTC = 2026-12-10
    const todayUtc = '2026-12-10';
    const windowStartUtc = '2026-12-03';
    const grouped = new Map<string, { maxRecordedAt: string; nonSuccess: number }>();
    for (const row of ciRuns) {
      if (row.workflow === 'cap-deploy-plan' || row.event === 'pull_request') continue;
      const key = `${row.workflow}::${row.run_id}`;
      const cur = grouped.get(key) ?? { maxRecordedAt: row.recorded_at, nonSuccess: 0 };
      if (row.recorded_at > cur.maxRecordedAt) cur.maxRecordedAt = row.recorded_at;
      if (row.conclusion !== 'success') cur.nonSuccess += 1;
      grouped.set(key, cur);
    }
    const perDay = new Map<string, number>();
    for (const g of grouped.values()) {
      if (g.nonSuccess > 0) continue;
      const day = g.maxRecordedAt.slice(0, 10);
      if (day < windowStartUtc || day >= todayUtc) continue;
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    const dailyMarkers: DailyChangeMarkerRow[] = Array.from(perDay.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([event_date, change_count]) => ({ event_date, change_count }));

    expect(dailyMarkers).toEqual([
      { event_date: '2026-12-06', change_count: 2 },
      { event_date: '2026-12-07', change_count: 5 },
      { event_date: '2026-12-08', change_count: 5 },
      { event_date: '2026-12-09', change_count: 9 },
    ]);

    const sevenCompletedDays: DailyServiceActivityRow[] = [
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
    ].map((event_date) => ({
      event_date,
      service_name: 'cat.cap_gateway.svc_a',
      requests: 100,
      throttled: 0,
      denied: 0,
      server_errors: 0,
      list_cost: 25,
      unpriced_rows: 0,
      currency_code: 'USD',
    }));

    const changeDates = expandDailyChangeMarkers(dailyMarkers);
    expect(changeDates).toHaveLength(21);

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={sevenCompletedDays}
          aggregateRows={null}
          changeDates={changeDates}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="home-change-marker-2026-12-06" title="2 changes applied on Dec 6"');
    expect(html).toContain('data-testid="home-change-marker-2026-12-07" title="5 changes applied on Dec 7"');
    expect(html).toContain('data-testid="home-change-marker-2026-12-08" title="5 changes applied on Dec 8"');
    expect(html).toContain('data-testid="home-change-marker-2026-12-09" title="9 changes applied on Dec 9"');
    expect(html).not.toContain('data-testid="home-change-marker-2026-12-10"');
    expect(html).not.toContain('data-testid="home-change-marker-2026-12-05"');
  });

  it('C2/C3: renders usage-as-of stamp, flags stale (>12h), and shows awaiting first rollup (never $0) when empty', () => {
    const freshTs = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const freshHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={[
            {
              event_date: '2026-12-10',
              service_name: 'cat.cap_gateway.svc_a',
              requests: 120,
              throttled: 0,
              denied: 0,
              server_errors: 0,
              list_cost: 42.5,
              unpriced_rows: 0,
              currency_code: 'USD',
              refreshed_at: freshTs,
            },
          ]}
          aggregateRows={null}
          changeDates={[]}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );
    expect(freshHtml).toContain('data-testid="home-spend-rollup-stamp"');
    expect(freshHtml).toContain('data-freshness-status="fresh"');
    expect(freshHtml).toContain('usage as of ');

    const staleTs = new Date(Date.now() - 13 * 3_600_000).toISOString();
    const staleHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={[
            {
              event_date: '2026-12-10',
              service_name: 'cat.cap_gateway.svc_a',
              requests: 120,
              throttled: 0,
              denied: 0,
              server_errors: 0,
              list_cost: 42.5,
              unpriced_rows: 0,
              currency_code: 'USD',
              refreshed_at: staleTs,
            },
          ]}
          aggregateRows={null}
          changeDates={[]}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );
    expect(staleHtml).toContain('data-freshness-status="stale"');
    expect(staleHtml).toContain('usage stale since ');

    const awaitingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={[]} aggregateRows={[]} changeDates={[]} loading={false} error={null} />
      </MemoryRouter>
    );
    expect(awaitingHtml).toContain('data-freshness-status="awaiting"');
    expect(awaitingHtml).toContain('awaiting first rollup');
    expect(awaitingHtml).toContain('Awaiting first rollup');
    expect(awaitingHtml).not.toContain('$0');
  });
});
