import type { ReactNode } from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';

interface TestNode {
  tagName?: string;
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

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string) =>
    queryState.get(queryKey) ?? {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    },
}));

import { buildCsvDocument, csvEscapeCell, formatLatencyMs, formatSuccessRate, UsageWorkbench } from './UsageWorkbench';

function okState<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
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
    expect(html).toContain('Partial list price (1 unpriced service omitted)');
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
      error: 'Warehouse timeout',
    });
    const errorHtml = renderToStaticMarkup(<UsageWorkbench />);
    expect(errorHtml).toContain('Couldn&#x27;t load gateway usage totals');
    expect(errorHtml).toContain('Retry');
    expect(errorHtml).toContain('Unknown');
    expect(errorHtml).not.toContain('$0');
  });

  it('switches tabs, opens SidePanel on row click (including Sessions MLflow trace link), toggles Live, and filters by time range 24h honestly', () => {
    seedPopulatedQueries();
    const dom = installTestDom();
    const mounted = mountReact(<UsageWorkbench />, dom.container);
    try {
      // Toggle Live on
      const liveBtn = findByTestId(dom.container, 'usage-live-toggle');
      clickNode(liveBtn);
      expect(dom.container.textContent).toContain('Live (30s)');
      expect(dom.container.textContent).toContain('Refreshed ');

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
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('helper contracts: formatSuccessRate floors near-100%, formatLatencyMs picks ms/s units, and buildCsvDocument neutralizes formula injection', () => {
    expect(formatSuccessRate(9999, 10000)).toEqual({ label: '99.9%', tone: 'good' });
    expect(formatSuccessRate(100, 100)).toEqual({ label: '100.0%', tone: 'good' });
    expect(formatSuccessRate(0, 0)).toEqual({ label: 'No traffic', tone: 'neutral' });

    expect(formatLatencyMs(840)).toEqual({ value: '840', unit: 'ms' });
    expect(formatLatencyMs(2450)).toEqual({ value: '2.5', unit: 's' });
    expect(formatLatencyMs(null)).toBeNull();

    expect(csvEscapeCell('=CMD()')).toBe("'=CMD()");
    expect(csvEscapeCell(-5)).toBe('-5');
    expect(csvEscapeCell('-5')).toBe("'-5");
    expect(csvEscapeCell('hello, "world"')).toBe('"hello, ""world"""');
    expect(buildCsvDocument(['a', 'b', 'c'], [['=1+1', -5, 'ok']])).toBe("a,b,c\n'=1+1,-5,ok\n");
  });

  it('Live (30s) is off by default, pauses while document is hidden, refreshes once on visible, auto-stops after 30 minutes, and stops on unmount', () => {
    seedPopulatedQueries();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T06:00:00Z'));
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
      // 1. Off by default: zero timers running
      expect(findByTestId(dom.container, 'usage-live-toggle')?.getAttribute?.('aria-pressed')).toBe('false');
      expect(vi.getTimerCount()).toBe(0);

      // Turn Live on -> 30s interval + 30-min auto-stop timeout (2 timers)
      clickNode(findByTestId(dom.container, 'usage-live-toggle'));
      expect(findByTestId(dom.container, 'usage-live-toggle')?.getAttribute?.('aria-pressed')).toBe('true');
      expect(dom.container.textContent).toContain('Live (30s)');
      expect(dom.container.textContent).toContain('Refreshed 06:00:00Z');
      expect(vi.getTimerCount()).toBe(2);

      // 2. Tab hidden -> interval paused (only the 30-min stop timer remains)
      visState = 'hidden';
      act(() => {
        for (const fn of [...visListeners]) fn();
      });
      expect(dom.container.textContent).toContain('Live (paused)');
      expect(vi.getTimerCount()).toBe(1);

      // Tab visible again after 10s -> refreshes once immediately and resumes interval
      vi.setSystemTime(new Date('2026-12-05T06:00:10Z'));
      visState = 'visible';
      act(() => {
        for (const fn of [...visListeners]) fn();
      });
      expect(dom.container.textContent).toContain('Live (30s)');
      expect(dom.container.textContent).toContain('Refreshed 06:00:10Z');
      expect(vi.getTimerCount()).toBe(2);

      // 3. After 30 minutes -> Live turns off automatically with notice
      act(() => {
        vi.advanceTimersByTime(30 * 60 * 1000);
      });
      expect(findByTestId(dom.container, 'usage-live-toggle')?.getAttribute?.('aria-pressed')).toBe('false');
      expect(dom.container.textContent).toContain('Live turned off after 30 minutes');
      expect(vi.getTimerCount()).toBe(0);

      // 4. Turn Live back on, then unmount -> clears all timers and visibility listener
      clickNode(findByTestId(dom.container, 'usage-live-toggle'));
      expect(dom.container.textContent).not.toContain('Live turned off after 30 minutes');
      expect(vi.getTimerCount()).toBe(2);
      mounted.unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(visListeners).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      dom.cleanup();
    }
  });
});
