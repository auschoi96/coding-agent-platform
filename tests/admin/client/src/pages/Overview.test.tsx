import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceStatusResponse } from '@/lib/types';

const queryState = new Map<string, Record<string, unknown>>();
const jsonState = new Map<string, Record<string, unknown>>();

vi.mock('react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children }: { children?: ReactNode }) {
      const Tag = tag;
      return <Tag>{children}</Tag>;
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

vi.mock('@databricks/appkit-ui/js', () => ({
  sql: {
    string: (v: string) => ({ __sqlType: 'STRING', value: v }),
  },
}));

vi.mock('@/components/GettingStartedCard', () => ({
  GettingStartedCard: () => null,
}));

vi.mock('@/components/QuickEditDraftDialog', () => ({
  QuickEditDraftDialog: () => null,
}));

vi.mock('@/lib/kit', () => ({
  NO_PARAMS: undefined,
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
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    },
  workspaceLink: (url: string, p: string) => `${url}${p}`,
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
  useSwrReviewQueue: () => ({
    pending: 0,
    created: false,
    loading: false,
    warming: false,
    error: null,
  }),
}));

import { OverviewPage } from '@/pages/Overview';

function workspaceRecord(): WorkspaceStatusResponse {
  return {
    mode: 'workspace',
    record: {
      release: 'v1.0.0',
      status: 'finished',
      adminCodeAt: '2026-12-01T00:00:00Z',
      appliedChange: null,
      appliedAt: null,
      inputsDigest: 'sha256:123',
    },
    approvals: [],
  };
}

describe('OverviewPage Scheduled probes visibility', () => {
  beforeEach(() => {
    queryState.clear();
    jsonState.clear();
  });

  it('hides Scheduled probes and uses 3-column grid on workspace-first install with probe_requests = 0', () => {
    jsonState.set('/api/cc/workspace-status', {
      data: workspaceRecord(),
      loading: false,
      error: null,
      nextAction: null,
    });
    queryState.set('probe_freshness', {
      data: [{ probe_requests: 0, last_probe_ok: null, last_usage_row: null }],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<OverviewPage />);
    expect(html).not.toContain('Scheduled probes');
    expect(html).toContain('xl:grid-cols-3');
    expect(html).not.toContain('xl:grid-cols-4');
  });

  it('renders Scheduled probes and uses 4-column grid when probe_requests > 0 or on Git-CI installs', () => {
    // Case 1: workspace-first install with probe_requests > 0
    jsonState.set('/api/cc/workspace-status', {
      data: workspaceRecord(),
      loading: false,
      error: null,
      nextAction: null,
    });
    queryState.set('probe_freshness', {
      data: [{ probe_requests: 4, last_probe_ok: '2026-12-01T00:00:00Z', last_usage_row: '2026-12-01T00:00:00Z' }],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const htmlWithProbes = renderToStaticMarkup(<OverviewPage />);
    expect(htmlWithProbes).toContain('Scheduled probes');
    expect(htmlWithProbes).toContain('xl:grid-cols-4');

    // Case 2: Git-CI install (no install record) even with probe_requests = 0
    jsonState.set('/api/cc/workspace-status', {
      data: { mode: 'ci', record: null, approvals: [] },
      loading: false,
      error: null,
      nextAction: null,
    });
    queryState.set('probe_freshness', {
      data: [{ probe_requests: 0, last_probe_ok: null, last_usage_row: null }],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const htmlGitCi = renderToStaticMarkup(<OverviewPage />);
    expect(htmlGitCi).toContain('Scheduled probes');
    expect(htmlGitCi).toContain('xl:grid-cols-4');
  });

  it('R2: renders relocated Model mix (7d) and Skill & MCP adoption (30d) panel with Observed chip and unknown for unpriced costs', () => {
    queryState.set('service_usage_7d', {
      data: [
        { service_name: 'test_cat.cap_gateway.coding_default', requests: 800, list_cost: 48.25 },
        { service_name: 'test_cat.cap_gateway.coding_unpriced', requests: 200, list_cost: null },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('value_adoption_7d', {
      data: [
        { kind: 'total_30d', component: 'all_sessions', sessions_30d: 40 },
        { kind: 'component', component: 'skill: sql-helper', sessions_30d: 18 },
        { kind: 'component', component: 'MCP (any server)', sessions_30d: 10 },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<OverviewPage />);
    expect(html).toContain('id="adoption-breakdown"');
    expect(html).toContain('Model mix (7d)');
    expect(html).toContain('Skill &amp; MCP adoption (30d)');
    expect(html).toContain('Observed');
    expect(html).toContain('coding_default');
    expect(html).toContain('$48.25');
    expect(html).toContain('coding_unpriced');
    expect(html).toContain('unknown');
    expect(html).not.toContain('$0.00');
    expect(html).toContain('skill: sql-helper');
    expect(html).toContain('18 sessions (45%)');
  });

  it('C2/C3: Overview renders usage rollup stamps across UsageWorkbench and UsageAdoptionBreakdown (fresh, stale >12h, and awaiting first rollup with never $0)', () => {
    const freshTs = new Date(Date.now() - 3 * 3_600_000).toISOString();
    queryState.set('service_usage_7d', {
      data: [
        { service_name: 'test_cat.cap_gateway.coding_default', requests: 800, list_cost: 48.25, refreshed_at: freshTs },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('service_usage_daily_7d', {
      data: [
        {
          event_date: '2026-12-10',
          service_name: 'test_cat.cap_gateway.coding_default',
          requests: 800,
          throttled: 0,
          denied: 0,
          server_errors: 0,
          list_cost: 48.25,
          unpriced_rows: 0,
          currency_code: 'USD',
          refreshed_at: freshTs,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    const freshHtml = renderToStaticMarkup(<OverviewPage />);
    expect(freshHtml).toContain('data-testid="usage-workbench-rollup-stamp"');
    expect(freshHtml).toContain('data-testid="usage-adoption-rollup-stamp"');
    expect(freshHtml).toContain('data-testid="home-spend-rollup-stamp"');
    expect(freshHtml).toContain('usage as of ');

    const staleTs = new Date(Date.now() - 15 * 3_600_000).toISOString();
    queryState.set('service_usage_7d', {
      data: [
        { service_name: 'test_cat.cap_gateway.coding_default', requests: 800, list_cost: 48.25, refreshed_at: staleTs },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    const staleHtml = renderToStaticMarkup(<OverviewPage />);
    expect(staleHtml).toContain('usage stale since ');

    queryState.set('service_usage_7d', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('service_usage_daily_7d', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    const awaitingHtml = renderToStaticMarkup(<OverviewPage />);
    expect(awaitingHtml).toContain('awaiting first rollup');
    expect(awaitingHtml).not.toContain('$0');
  });
});
