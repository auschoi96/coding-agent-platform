import fs from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';

interface TestNode {
  tagName?: string;
  textContent?: string;
  childNodes?: unknown[];
  getAttribute?: (name: string) => string | null;
  dispatchEvent?: (event: Event) => boolean;
}

function findByTestId(root: unknown, testId: string): TestNode | null {
  if (!root || typeof root !== 'object') return null;
  const el = root as TestNode;
  if (el.getAttribute?.('data-testid') === testId) return el;
  for (const child of el.childNodes ?? []) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

function findFirstByTag(root: unknown, tagName: string): TestNode | null {
  if (!root || typeof root !== 'object') return null;
  const el = root as TestNode;
  if (el.tagName === tagName) return el;
  for (const child of el.childNodes ?? []) {
    const found = findFirstByTag(child, tagName);
    if (found) return found;
  }
  return null;
}

function clickNode(el: TestNode | null): void {
  expect(el).not.toBeNull();
  const entry = Object.entries(el as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'));
  const props = entry?.[1] as { onClick?: (ev: unknown) => void } | undefined;
  expect(typeof props?.onClick).toBe('function');
  act(() => {
    props!.onClick!({ currentTarget: el, target: el, stopPropagation: () => {}, preventDefault: () => {} });
  });
}

function collectHrefs(root: unknown): string[] {
  if (!root || typeof root !== 'object') return [];
  const el = root as TestNode;
  const out: string[] = [];
  const href = el.getAttribute?.('href');
  if (href) out.push(href);
  for (const child of el.childNodes ?? []) {
    out.push(...collectHrefs(child));
  }
  return out;
}

const queryState = new Map<string, Record<string, unknown>>();
const jsonState = new Map<string, Record<string, unknown>>();

vi.mock('react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const domProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (
          k === 'onClick' ||
          k === 'onKeyDown' ||
          k === 'disabled' ||
          k === 'title' ||
          k === 'className' ||
          k === 'tabIndex' ||
          k === 'role' ||
          k.startsWith('data-') ||
          k.startsWith('aria-')
        ) {
          domProps[k] = v;
        }
      }
      if (tag === 'button') {
        return (
          <button
            type="button"
            data-variant={typeof rest.variant === 'string' ? rest.variant : 'default'}
            {...domProps}
          >
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...domProps}>{children}</span>;
      if (tag === 'table') return <table {...domProps}>{children}</table>;
      if (tag === 'thead') return <thead {...domProps}>{children}</thead>;
      if (tag === 'tbody') return <tbody {...domProps}>{children}</tbody>;
      if (tag === 'tr') return <tr {...domProps}>{children}</tr>;
      if (tag === 'th') return <th {...domProps}>{children}</th>;
      if (tag === 'td') return <td {...domProps}>{children}</td>;
      return <div {...domProps}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    SheetContent: passthrough('div'),
    SheetDescription: passthrough('div'),
    SheetHeader: passthrough('div'),
    SheetTitle: passthrough('div'),
    Skeleton: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
  };
});

vi.mock('@/lib/kit', () => ({
  useKit: () => ({
    catalog: 'test_cat',
    kitFolder: '/Workspace/kit',
    target: 'prod',
    probeAppId: 'probe-1',
    workspaceUrl: 'https://ws.example.invalid',
    user: 'admin@example.invalid',
  }),
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useJson: (path: string) =>
    jsonState.get(path) ?? {
      data: [{ ids: { 'experiments.cap_evals': 'exp-42' } }],
      loading: false,
      error: null,
      nextAction: null,
    },
  workspaceLink: (kit: { workspaceUrl?: string }, p: string) => `${kit.workspaceUrl ?? ''}${p}`,
}));

let mockRevalidateResult: boolean | ((queryKey: string) => boolean) = true;
const revalidateCalls: string[] = [];

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string) => {
    const base = queryState.get(queryKey) ?? {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      lastSucceededAt: null,
    };
    return {
      ...base,
      revalidate: () => {
        revalidateCalls.push(queryKey);
        const ok = typeof mockRevalidateResult === 'function' ? mockRevalidateResult(queryKey) : mockRevalidateResult;
        return Promise.resolve(ok);
      },
    };
  },
}));

import {
  buildCsvDocument,
  csvEscapeCell,
  formatLatencyMs,
  formatRelativeRefreshed,
  formatSuccessRate,
  plainUsageError,
  UsageWorkbench,
} from './UsageWorkbench';

function okState<T>(data: T[], lastSucceededAt: number | null = null) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null, lastSucceededAt };
}

function seedPopulatedQueries() {
  queryState.set(
    'service_usage_7d',
    okState([
      {
        service_name: 'test_cat.cap_gateway.coding_default',
        requests: 2000,
        succeeded: 1999,
        throttled: 0,
        denied: 0,
        server_errors: 1,
        worst_daily_p95_ms: 2450,
        output_tokens: 450000,
        requesters: 14,
        list_cost: 62.5,
        currency_code: 'USD',
      },
      {
        service_name: 'test_cat.cap_gateway.coding_unpriced',
        requests: 500,
        succeeded: 500,
        throttled: 0,
        denied: 0,
        server_errors: 0,
        worst_daily_p95_ms: 920,
        output_tokens: 90000,
        requesters: 5,
        list_cost: null,
        currency_code: 'USD',
      },
    ])
  );
  queryState.set(
    'service_usage_daily_7d',
    okState([
      {
        event_date: '2026-12-04',
        service_name: 'test_cat.cap_gateway.coding_default',
        requests: 1000,
        throttled: 0,
        denied: 0,
        server_errors: 1,
        list_cost: 31.25,
        unpriced_rows: 0,
        currency_code: 'USD',
      },
    ])
  );
  queryState.set(
    'gateway_24h',
    okState([
      {
        requests: 320,
        succeeded: 310,
        denied: 5,
        throttled: 5,
        server_errors: 0,
        failed: 0,
        last_request_at: '2026-12-05T05:00:00Z',
      },
    ])
  );
  queryState.set(
    'harness_versions',
    okState([
      {
        coding_agent: 'claude-code',
        agent_version: '2.1.0',
        requester_type: 'USER',
        principals: 12,
        requests: 1800,
        last_seen_at: '2026-12-05T04:50:00Z',
      },
    ])
  );
  queryState.set(
    'fleet_active_1h',
    okState([
      {
        requester: 'dev-alpha@example.invalid',
        requester_type: 'USER',
        coding_agent: 'claude-code',
        agents: 2,
        requests: 45,
        null_session_requests: 0,
        last_seen_at: '2026-12-05T05:10:00Z',
      },
    ])
  );
  queryState.set(
    'value_adoption_7d',
    okState([
      { kind: 'total_30d', component: 'all_sessions', sessions_30d: 40 },
      { kind: 'component', component: 'skill: sql-helper', sessions_30d: 18 },
      { kind: 'component', component: 'MCP (any server)', sessions_30d: 10 },
    ])
  );
  queryState.set(
    'fleet_sessions_fast',
    okState([
      {
        session_date: '2026-12-04',
        requester_type: 'USER',
        sessions: 28,
        model_errors: 2,
      },
    ])
  );
  queryState.set(
    'sessions_7d',
    okState([
      {
        session_date: '2026-12-04',
        requester_type: 'USER',
        sessions: 28,
        looped: 1,
        touched_credentials: 0,
        tool_errors: 3,
        model_errors: 2,
      },
    ])
  );
}

describe('UsageWorkbench (Kit §9.2 Usage)', () => {
  beforeEach(() => {
    queryState.clear();
    jsonState.clear();
    revalidateCalls.length = 0;
    mockRevalidateResult = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders 4 stats (requests, partial spend with unpriced caveat, 99.9% near-100% floor, p95 latency), filter bar, time series, 5 Lava-underlined tabs, zero navy buttons, and zero middots', () => {
    seedPopulatedQueries();
    const html = renderToStaticMarkup(<UsageWorkbench />);

    expect(html).toContain('Observed');
    expect(html).toContain('Export CSV');
    expect(html).toContain('Live');
    expect(html).toContain('Time range');
    expect(html).toContain('Harness');
    expect(html).toContain('Model service');
    expect(html).toContain('Developer');

    // 4 KitStats
    expect(html).toContain('2,500');
    expect(html).toContain('requests');
    expect(html).toContain('$62.50');
    expect(html).toContain('Partial list price, last 7 days including today UTC (1 unpriced service omitted)');
    // Near-100% non-exact aggregate (2499 / 2500 = 99.96%) must floor to 99.9%, never 100.0%
    const kpiSlice = html.slice(
      html.indexOf('data-testid="usage-kpi-strip"'),
      html.indexOf('data-testid="usage-breakdown-section"')
    );
    expect(kpiSlice).toContain('99.9%');
    expect(kpiSlice).not.toContain('100.0%');
    // Worst daily p95 = 2450ms -> 2.5 s
    expect(html).toContain('2.5 s');

    // 5 tabs with Lava active underline
    expect(html).toContain('Models');
    expect(html).toContain('Harnesses');
    expect(html).toContain('Developers');
    expect(html).toContain('Skills and tools');
    expect(html).toContain('Sessions');
    expect(html).toContain('border-brand');

    // Unpriced row shows Unknown, never $0
    expect(html).toContain('coding_unpriced');
    expect(html).toContain('Unknown');
    expect(html).not.toContain('$0');

    // Zero navy buttons (every button is outline or ghost) and zero middots
    expect(html).not.toContain('data-variant="default"');
    expect(html).not.toContain('·');
  });

  it('honestly shows skeletons on loading and Unknown + Retry banner on error without rendering 0 or $0', () => {
    queryState.set('service_usage_7d', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    const loadingHtml = renderToStaticMarkup(<UsageWorkbench />);
    expect(loadingHtml).toContain('data-stat-state="loading"');
    expect(loadingHtml).not.toContain('$0');

    queryState.set('service_usage_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'RAW_SQL_BACKEND_ERR_991: warehouse timeout on cluster-xyz',
    });
    queryState.set('service_usage_daily_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'RAW_SQL_BACKEND_ERR_992: warehouse timeout on cluster-xyz',
    });
    const errorHtml = renderToStaticMarkup(<UsageWorkbench />);
    expect(errorHtml).toContain('Couldn&#x27;t load gateway usage totals');
    expect(errorHtml).toContain('Retry');
    expect(errorHtml).toContain('Unknown');
    expect(errorHtml).not.toContain('$0');
    // Plain reason shown without duplicate prefix; raw backend error text stays off the page (4c should)
    expect(errorHtml).toContain('SQL warehouse');
    expect(errorHtml).not.toContain('Gateway activity failed to load:');
    expect(errorHtml).not.toContain('RAW_SQL_BACKEND_ERR_991');
    expect(errorHtml).not.toContain('RAW_SQL_BACKEND_ERR_992');
    expect(errorHtml).not.toContain('cluster-xyz');
  });

  it('switches tabs, explains Developers 1h vs 7d window, opens SidePanel on row click, and keeps SidePanel open across refreshes', async () => {
    seedPopulatedQueries();
    const dom = installTestDom();
    const mounted = mountReact(<UsageWorkbench />, dom.container);
    try {
      // Developers tab explicitly names both the 1-hour developer window and the selected 7-day filter
      clickNode(findByTestId(dom.container, 'usage-tab-developers'));
      expect(dom.container.textContent).toContain('Per-developer activity covers the last hour');
      expect(dom.container.textContent).toContain('7-day filter window');

      // Switch to Sessions tab and open SidePanel
      const sessionsTab = findByTestId(dom.container, 'usage-tab-sessions');
      clickNode(sessionsTab);
      expect(dom.container.textContent).toContain('2026-12-04');
      expect(dom.container.textContent).toContain('Trace details');

      const sessionsTable = findByTestId(dom.container, 'usage-table-sessions');
      const tbody = sessionsTable ? findFirstByTag(sessionsTable, 'TBODY') : null;
      const traceRow = tbody ? findFirstByTag(tbody, 'TR') : null;
      clickNode(traceRow);
      expect(dom.container.textContent).toContain('Sessions on 2026-12-04');
      expect(dom.container.textContent).toContain('Open MLflow traces');
      expect(collectHrefs(dom.container).includes('https://ws.example.invalid/ml/experiments/exp-42')).toBe(true);

      // Manual refresh on Sessions tab (7d) triggers exactly 2 queries (stats + newest rows) AND keeps SidePanel open (U1)
      clickNode(findByTestId(dom.container, 'usage-refresh-btn'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(revalidateCalls).toEqual(['service_usage_7d', 'fleet_sessions_fast']);
      expect(dom.container.textContent).toContain('Sessions on 2026-12-04');
      expect(dom.container.textContent).toContain('Refreshed just now');

      // Switch time range to 24h on Sessions tab -> refresh hits gateway_24h + fleet_sessions_fast (still 2 queries, never daily/adoption/harnesses)
      revalidateCalls.length = 0;
      const rangeSelect = findByTestId(dom.container, 'usage-filter-range');
      const rangeEntry = Object.entries(rangeSelect ?? {}).find(([k]) => k.startsWith('__reactProps$'));
      const onRangeChange = (rangeEntry?.[1] as { onChange?: (e: { target: { value: string } }) => void } | undefined)
        ?.onChange;
      act(() => {
        onRangeChange?.({ target: { value: '24h' } });
      });
      clickNode(findByTestId(dom.container, 'usage-refresh-btn'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(revalidateCalls).toEqual(['gateway_24h', 'fleet_sessions_fast']);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('helper contracts: formatSuccessRate, formatLatencyMs, formatRelativeRefreshed, plainUsageError, and CSV escaping', () => {
    expect(formatSuccessRate(9999, 10000)).toEqual({ label: '99.9%', tone: 'good' });
    expect(formatSuccessRate(100, 100)).toEqual({ label: '100.0%', tone: 'good' });
    expect(formatSuccessRate(0, 0)).toEqual({ label: 'No traffic', tone: 'neutral' });

    expect(formatLatencyMs(840)).toEqual({ value: '840', unit: 'ms' });
    expect(formatLatencyMs(2450)).toEqual({ value: '2.5', unit: 's' });
    expect(formatLatencyMs(null)).toBeNull();

    const t0 = Date.parse('2026-12-05T06:00:00Z');
    expect(formatRelativeRefreshed(t0, t0 + 2_000)).toBe('Refreshed just now');
    expect(formatRelativeRefreshed(t0, t0 + 20_000)).toBe('Refreshed 20 seconds ago');
    expect(formatRelativeRefreshed(t0, t0 + 60_000)).toBe('Refreshed 1 minute ago');
    expect(formatRelativeRefreshed(t0, t0 + 180_000)).toBe('Refreshed 3 minutes ago');

    expect(plainUsageError('model usage', 'HTTP 403 Forbidden: secret_table')).not.toContain('secret_table');
    expect(plainUsageError('model usage', 'HTTP 403 Forbidden: secret_table')).toContain('permission');
    expect(plainUsageError('model usage', null)).toBeNull();

    expect(csvEscapeCell('=CMD()')).toBe("'=CMD()");
    expect(csvEscapeCell(-5)).toBe('-5');
    expect(csvEscapeCell('-5')).toBe("'-5");
    expect(csvEscapeCell('hello, "world"')).toBe('"hello, ""world"""');
    expect(buildCsvDocument(['a', 'b', 'c'], [['=1+1', -5, 'ok']])).toBe("a,b,c\n'=1+1,-5,ok\n");
  });

  it('SQL + UI window contract: refresh SQL defines 7d incl. today vs 7 completed UTC days, .obo.sql reads ONLY rollup tables, and UI labels both honestly', () => {
    const queriesDir = path.resolve(import.meta.dirname, '../../../config/queries');
    const telemetrySrcDir = path.resolve(import.meta.dirname, '../../../../../telemetry/src');
    const refresh7dSql = fs.readFileSync(path.join(telemetrySrcDir, 'refresh_service_usage_7d.sql'), 'utf8');
    const refreshDailySql = fs.readFileSync(path.join(telemetrySrcDir, 'refresh_service_usage_daily_7d.sql'), 'utf8');
    const usage7dSql = fs.readFileSync(path.join(queriesDir, 'service_usage_7d.obo.sql'), 'utf8');
    const daily7dSql = fs.readFileSync(path.join(queriesDir, 'service_usage_daily_7d.obo.sql'), 'utf8');

    // Pin the actual SQL window difference in the rollup refresh SQL: 7d includes today, daily_7d excludes today
    expect(refresh7dSql).toMatch(/usage_date\s*>=\s*current_date\(\)\s*-\s*7/i);
    expect(refresh7dSql).not.toMatch(/usage_date\s*<\s*current_date\(\)/i);
    expect(refreshDailySql).toMatch(/usage_date\s*>=\s*current_date\(\)\s*-\s*7/i);
    expect(refreshDailySql).toMatch(/usage_date\s*<\s*current_date\(\)/i);

    // Pin that the switched .obo.sql queries read ONLY the rollup tables (zero view references)
    expect(usage7dSql).toMatch(/cap_obs\.service_usage_7d_rollup/i);
    expect(usage7dSql).not.toMatch(/gateway_daily|gateway_cost_daily/i);
    expect(daily7dSql).toMatch(/cap_obs\.service_usage_daily_7d_rollup/i);
    expect(daily7dSql).not.toMatch(/gateway_daily|gateway_cost_daily/i);

    // Pin that UsageWorkbench labels each window honestly (Spend stat includes today; chart says completed UTC days)
    seedPopulatedQueries();
    const html = renderToStaticMarkup(<UsageWorkbench />);
    expect(html).toContain('last 7 days including today UTC');
    expect(html).toContain('last 7 completed UTC days, list price');
  });

  it('U1 Live (30s): fires real revalidation requests, updates relative stamp + UTC tooltip only on success, keeps panel open, pauses when hidden, refreshes on return, and stops after 30 min', async () => {
    seedPopulatedQueries();
    vi.useFakeTimers();
    const t0 = new Date('2026-12-05T06:00:00Z');
    vi.setSystemTime(t0);
    // Give service_usage_7d an initial successful response timestamp
    const existing = queryState.get('service_usage_7d') as Record<string, unknown>;
    queryState.set('service_usage_7d', { ...existing, lastSucceededAt: t0.getTime() });

    const dom = installTestDom();
    let visState: 'visible' | 'hidden' = 'visible';
    const visListeners: Array<() => void> = [];
    const origDoc = globalThis.document;
    Object.defineProperty(origDoc, 'visibilityState', {
      configurable: true,
      get: () => visState,
    });
    const origAdd = origDoc.addEventListener?.bind(origDoc);
    const origRemove = origDoc.removeEventListener?.bind(origDoc);
    Reflect.set(origDoc, 'addEventListener', (t: string, cb: () => void) => {
      if (t === 'visibilitychange') visListeners.push(cb);
      origAdd?.(t, cb);
    });
    Reflect.set(origDoc, 'removeEventListener', (t: string, cb: () => void) => {
      if (t === 'visibilitychange') {
        const idx = visListeners.indexOf(cb);
        if (idx >= 0) visListeners.splice(idx, 1);
      }
      origRemove?.(t, cb);
    });

    const mounted = mountReact(<UsageWorkbench />, dom.container);
    try {
      // 1. Off by default; initial successful response renders relative label + exact UTC tooltip
      expect(findByTestId(dom.container, 'usage-live-toggle')?.getAttribute?.('aria-pressed')).toBe('false');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed just now');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T06:00:00Z'
      );

      // Open a model SidePanel before turning Live on
      const modelsTable = findByTestId(dom.container, 'usage-table-models');
      const tbody = modelsTable ? findFirstByTag(modelsTable, 'TBODY') : null;
      const firstRow = tbody ? findFirstByTag(tbody, 'TR') : null;
      clickNode(firstRow);
      expect(findByTestId(dom.container, 'usage-sidepanel-model')).not.toBeNull();

      // Turn Live on: does NOT fake-stamp before a request succeeds
      clickNode(findByTestId(dom.container, 'usage-live-toggle'));
      expect(findByTestId(dom.container, 'usage-live-toggle')?.getAttribute?.('aria-pressed')).toBe('true');
      expect(dom.container.textContent).toContain('Live (30s)');
      expect(revalidateCalls).toHaveLength(0);

      // Advance 20s -> relative label updates to "Refreshed 20 seconds ago", tooltip stays 06:00:00Z
      act(() => {
        vi.advanceTimersByTime(20_000);
      });
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed 20 seconds ago');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T06:00:00Z'
      );

      // 2. First 30s Live tick on Models tab (7d) fires ONLY 1 request (service_usage_7d), advances stamp, keeps SidePanel open
      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(revalidateCalls).toEqual(['service_usage_7d']);
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed just now');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T06:00:30Z'
      );
      expect(findByTestId(dom.container, 'usage-sidepanel-model')).not.toBeNull();

      // Switch to Developers tab: partial failure (stats fails, tab succeeds) -> stamp MUST NOT advance and notice reads "Latest refresh partly failed"
      clickNode(findByTestId(dom.container, 'usage-tab-developers'));
      revalidateCalls.length = 0;
      mockRevalidateResult = (key) => key !== 'service_usage_7d';
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(revalidateCalls).toEqual(['service_usage_7d', 'fleet_active_1h']);
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T06:00:30Z'
      );
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed 30 seconds ago');
      expect(dom.container.textContent).toContain('Latest refresh partly failed');
      expect(findByTestId(dom.container, 'usage-sidepanel-model')).not.toBeNull();

      // Next 30s tick: BOTH queries fail -> stamp STILL stays 06:00:30Z and notice reads "Latest refresh failed"
      revalidateCalls.length = 0;
      mockRevalidateResult = false;
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(revalidateCalls).toEqual(['service_usage_7d', 'fleet_active_1h']);
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T06:00:30Z'
      );
      expect(dom.container.textContent).toContain('Latest refresh failed');
      expect(findByTestId(dom.container, 'usage-sidepanel-model')).not.toBeNull();

      // 4. Tab hidden -> interval paused (no revalidation while hidden)
      mockRevalidateResult = true;
      revalidateCalls.length = 0;
      visState = 'hidden';
      act(() => {
        for (const fn of [...visListeners]) fn();
      });
      expect(dom.container.textContent).toContain('Live (paused)');
      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(revalidateCalls).toHaveLength(0);

      // 5. Tab visible again on Developers tab -> refreshes once immediately (2 queries) and updates UTC tooltip
      visState = 'visible';
      await act(async () => {
        for (const fn of [...visListeners]) fn();
        await Promise.resolve();
      });
      expect(dom.container.textContent).toContain('Live (30s)');
      expect(revalidateCalls).toEqual(['service_usage_7d', 'fleet_active_1h']);
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T06:02:30Z'
      );

      // 6. After 30 minutes -> Live turns off automatically with notice
      await act(async () => {
        vi.advanceTimersByTime(28 * 60 * 1000);
        await Promise.resolve();
      });
      expect(findByTestId(dom.container, 'usage-live-toggle')?.getAttribute?.('aria-pressed')).toBe('false');
      expect(dom.container.textContent).toContain('Live turned off after 30 minutes');

      // 7. Turn Live back on, then unmount -> clears all timers and visibility listener
      clickNode(findByTestId(dom.container, 'usage-live-toggle'));
      expect(dom.container.textContent).not.toContain('Live turned off after 30 minutes');
      mounted.unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(visListeners).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      dom.cleanup();
    }
  });

  it('does not carry a 7d refresh timestamp across a switch to 24h when gateway_24h has never loaded (4c 07:52Z repro)', async () => {
    seedPopulatedQueries();
    // 7d loaded with an asOf string; gateway_24h failed from page load (never succeeded).
    const existing7d = queryState.get('service_usage_7d') as Record<string, unknown>;
    queryState.set('service_usage_7d', { ...existing7d, asOf: 'as of 1m ago', lastSucceededAt: null });
    queryState.set('gateway_24h', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      lastSucceededAt: null,
      error: 'warehouse timeout',
    });

    vi.useFakeTimers();
    const t0 = new Date('2026-12-05T07:48:43Z');
    vi.setSystemTime(t0);

    const dom = installTestDom();
    const mounted = mountReact(<UsageWorkbench />, dom.container);
    try {
      // Turn Live on while in 7d and let one 7d tick succeed at 07:49:13Z
      clickNode(findByTestId(dom.container, 'usage-live-toggle'));
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(revalidateCalls).toEqual(['service_usage_7d']);
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed just now');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T07:49:13Z'
      );

      // Switch to 24h: gateway_24h has never loaded, so header makes NO "Refreshed" claim and carries no 7d timestamp
      const rangeSelect = findByTestId(dom.container, 'usage-filter-range');
      const rangeEntry = Object.entries(rangeSelect ?? {}).find(([k]) => k.startsWith('__reactProps$'));
      const onRangeChange = (rangeEntry?.[1] as { onChange?: (e: { target: { value: string } }) => void } | undefined)
        ?.onChange;
      act(() => {
        onRangeChange?.({ target: { value: '24h' } });
      });

      const freshness24h = findByTestId(dom.container, 'usage-freshness-label');
      expect(freshness24h?.textContent).toBe('Gateway feed lags ~25 min');
      expect(freshness24h?.textContent).not.toContain('Refreshed');
      expect(freshness24h?.getAttribute?.('title') ?? null).toBeNull();

      // Switch back to 7d: 7d's own 07:49:13Z refresh timestamp is preserved
      act(() => {
        onRangeChange?.({ target: { value: '7d' } });
      });
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed just now');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T07:49:13Z'
      );

      // Switch to 24h while Live is off: clockNow pauses because 24h has no timestamp; after 35s, switching back to 7d must NOT briefly read "Refreshed just now" (4c 08:34Z nit)
      clickNode(findByTestId(dom.container, 'usage-live-toggle'));
      act(() => {
        onRangeChange?.({ target: { value: '24h' } });
      });
      act(() => {
        vi.advanceTimersByTime(35_000);
      });
      act(() => {
        onRangeChange?.({ target: { value: '7d' } });
      });
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed 35 seconds ago');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T07:49:13Z'
      );

      // Re-enable Live, switch to 24h, and let a 24h tick succeed at 07:50:18Z: now 24h gets its own stamp without overwriting 7d's
      revalidateCalls.length = 0;
      clickNode(findByTestId(dom.container, 'usage-live-toggle'));
      act(() => {
        onRangeChange?.({ target: { value: '24h' } });
      });
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(revalidateCalls).toEqual(['gateway_24h']);
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed just now');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T07:50:18Z'
      );

      act(() => {
        onRangeChange?.({ target: { value: '7d' } });
      });
      expect(findByTestId(dom.container, 'usage-freshness-label')?.textContent).toBe('Refreshed 1 minute ago');
      expect(findByTestId(dom.container, 'usage-freshness-label')?.getAttribute?.('title')).toBe(
        '2026-12-05T07:49:13Z'
      );
    } finally {
      mounted.unmount();
      vi.useRealTimers();
      dom.cleanup();
    }
  });

  it('Spend card holds skeleton while service_usage_daily_7d is loading (query race & cross-page SWR), renders vertical bars as soon as daily resolves, and falls back honestly on error or 0 completed days', () => {
    const spendCardSlice = (html: string) => {
      const start = html.indexOf('data-testid="home-spend-card"');
      const end = html.indexOf('data-testid="usage-breakdown-section"');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return html.slice(start, end);
    };

    // 1. Cross-page SWR case (/catalog cached service_usage_7d while service_usage_daily_7d is uncached & loading)
    seedPopulatedQueries();
    const cachedUsage = queryState.get('service_usage_7d') as Record<string, unknown>;
    queryState.set('service_usage_7d', { ...cachedUsage, isStale: true, refreshing: true, asOf: 'as of just now' });
    queryState.set('service_usage_daily_7d', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      lastSucceededAt: null,
    });
    const swrRaceCard = spendCardSlice(renderToStaticMarkup(<UsageWorkbench />));
    expect(swrRaceCard).toContain('Loading daily activity');
    expect(swrRaceCard).not.toContain('data-testid="home-spend-aggregate-fallback"');
    expect(swrRaceCard).not.toContain('$62.50');

    // 2. Cold query race (live service_usage_7d resolves first while service_usage_daily_7d is still loading)
    queryState.set('service_usage_7d', { ...cachedUsage, isStale: false, refreshing: false, asOf: null });
    const coldRaceCard = spendCardSlice(renderToStaticMarkup(<UsageWorkbench />));
    expect(coldRaceCard).toContain('Loading daily activity');
    expect(coldRaceCard).not.toContain('data-testid="home-spend-aggregate-fallback"');
    expect(coldRaceCard).not.toContain('7-day totals by model service');

    // 3. Reverse order (service_usage_daily_7d resolves first while service_usage_7d is still loading) -> vertical bars immediately
    seedPopulatedQueries();
    queryState.set('service_usage_7d', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      lastSucceededAt: null,
    });
    const dailyFirstCard = spendCardSlice(renderToStaticMarkup(<UsageWorkbench />));
    expect(dailyFirstCard).toContain('data-testid="home-spend-daily-bars"');
    expect(dailyFirstCard).toContain('$31.25');
    expect(dailyFirstCard).toContain('last 7 completed UTC days, list price');
    expect(dailyFirstCard).not.toContain('data-testid="home-spend-aggregate-fallback"');

    // 4. Daily errored while aggregate is still loading -> skeleton; once aggregate resolves -> fallback with honest incl.-today subtitle
    queryState.set('service_usage_daily_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'warehouse timeout',
      lastSucceededAt: null,
    });
    const dailyErrWaitCard = spendCardSlice(renderToStaticMarkup(<UsageWorkbench />));
    expect(dailyErrWaitCard).toContain('Loading daily activity');

    queryState.set('service_usage_7d', cachedUsage);
    const dailyErrFallbackCard = spendCardSlice(renderToStaticMarkup(<UsageWorkbench />));
    expect(dailyErrFallbackCard).toContain('data-testid="home-spend-aggregate-fallback"');
    expect(dailyErrFallbackCard).toContain('$62.50');
    expect(dailyErrFallbackCard).toContain('last 7 days incl. today UTC, list price');
    expect(dailyErrFallbackCard).not.toContain('last 7 completed UTC days');

    // 5. Daily returned 0 completed UTC days (day-1 workspace) while aggregate has today's rows -> fallback with honest incl.-today subtitle
    queryState.set('service_usage_daily_7d', okState([]));
    const noCompletedDaysCard = spendCardSlice(renderToStaticMarkup(<UsageWorkbench />));
    expect(noCompletedDaysCard).toContain('data-testid="home-spend-aggregate-fallback"');
    expect(noCompletedDaysCard).toContain('last 7 days incl. today UTC, list price');
    expect(noCompletedDaysCard).not.toContain('last 7 completed UTC days');
  });

  it('C2/C3: UsageWorkbench renders usage-as-of stamp, flags stale (>12h), and shows awaiting first rollup (never $0) when rollup is empty', () => {
    seedPopulatedQueries();
    const freshTs = new Date(Date.now() - 2 * 3_600_000).toISOString();
    queryState.set('service_usage_7d', {
      data: [
        {
          service_name: 'cap_cat.cap_gateway.coding_default',
          requests: 1200,
          succeeded: 1188,
          throttled: 4,
          denied: 2,
          server_errors: 6,
          worst_daily_p95_ms: 1450,
          output_tokens: 900_000,
          requesters: 18,
          list_cost: 62.5,
          currency_code: 'USD',
          refreshed_at: freshTs,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      lastSucceededAt: null,
    });
    const freshHtml = renderToStaticMarkup(<UsageWorkbench />);
    expect(freshHtml).toContain('data-testid="usage-workbench-rollup-stamp"');
    expect(freshHtml).toContain('data-testid="usage-models-tab-rollup-stamp"');
    expect(freshHtml).toContain('usage as of ');

    const staleTs = new Date(Date.now() - 14 * 3_600_000).toISOString();
    queryState.set('service_usage_7d', {
      data: [
        {
          service_name: 'cap_cat.cap_gateway.coding_default',
          requests: 1200,
          succeeded: 1188,
          throttled: 4,
          denied: 2,
          server_errors: 6,
          worst_daily_p95_ms: 1450,
          output_tokens: 900_000,
          requesters: 18,
          list_cost: 62.5,
          currency_code: 'USD',
          refreshed_at: staleTs,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      lastSucceededAt: null,
    });
    const staleHtml = renderToStaticMarkup(<UsageWorkbench />);
    expect(staleHtml).toContain('data-freshness-status="stale"');
    expect(staleHtml).toContain('usage stale since ');

    queryState.set('service_usage_7d', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      lastSucceededAt: null,
    });
    queryState.set('service_usage_daily_7d', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      lastSucceededAt: null,
    });
    const awaitingHtml = renderToStaticMarkup(<UsageWorkbench />);
    expect(awaitingHtml).toContain('data-freshness-status="awaiting"');
    expect(awaitingHtml).toContain('awaiting first rollup');
    expect(awaitingHtml).toContain('Awaiting first rollup');
    expect(awaitingHtml).not.toContain('$0');
  });
});
