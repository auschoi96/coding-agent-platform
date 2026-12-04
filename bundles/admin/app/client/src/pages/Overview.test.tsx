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

import { OverviewPage } from './Overview';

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
});
