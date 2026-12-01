import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();
const jsonState = new Map<string, Record<string, unknown>>();

vi.mock('react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children }: { children?: ReactNode; [k: string]: unknown }) {
      if (tag === 'button') return <button type="button">{children}</button>;
      if (tag === 'span') return <span>{children}</span>;
      if (tag === 'table') return <table>{children}</table>;
      if (tag === 'thead') return <thead>{children}</thead>;
      if (tag === 'tbody') return <tbody>{children}</tbody>;
      if (tag === 'tr') return <tr>{children}</tr>;
      if (tag === 'th') return <th>{children}</th>;
      if (tag === 'td') return <td>{children}</td>;
      return <div>{children}</div>;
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
    Input: () => <input />,
    Skeleton: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@/lib/kit', () => ({
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useJson: (path: string) =>
    jsonState.get(path) ?? {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    },
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string) =>
    queryState.get(queryKey) ?? {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    },
}));

import { DeploymentsPage } from './Deployments';

describe('DeploymentsPage (IV-4 Last plan recorded)', () => {
  it('renders fresh install, no data empty state with neutral tone and no drift/nightly copy', () => {
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('ci_runs', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('Last plan recorded');
    expect(html).toContain('No plans recorded yet');
    expect(html).toContain('Run a CI plan or deploy workflow to record runs here.');
    expect(html).not.toMatch(/drift|nightly/i);
    // F3: no data must never get a good/green tone
    expect(html).not.toContain('bg-success/12');
    expect(html).toContain('bg-muted text-muted-foreground');
  });

  it('renders unknown (never 0 pending changes) and neutral tone when plan counts are null (F2/F3)', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: recentIso,
          workflow: 'bundles',
          target: 'prod',
          event: 'workflow_dispatch',
          conclusion: 'success',
          plan_add: null,
          plan_change: null,
          plan_delete: null,
          commit_sha: 'abc1234',
          ref: 'refs/heads/main',
          url: null,
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('Plan changes');
    expect(html).toContain('unknown');
    expect(html).not.toContain('0 pending changes');
    // F3: unknown counts must never get a good/green tone
    expect(html).not.toContain('bg-success/12');
    expect(html).toContain('bg-muted text-muted-foreground');
  });

  it('warns and dims when the last recorded plan is older than 7 days', () => {
    const staleIso = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: staleIso,
          workflow: 'terraform-workspace',
          target: 'prod',
          event: 'pull_request',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: 'abc1234',
          ref: 'refs/heads/main',
          url: null,
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: staleIso,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('14 days ago');
    expect(html).toContain('stale (&gt;7d)');
    expect(html).toContain('bg-warning/15');
    expect(html).not.toContain('bg-success/12');
  });

  it('renders latest ci_runs plan status and escapes invisible/control unicode', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', {
      data: [
        {
          bundle: 'evals',
          deployed: true,
          commit: 'abc1234',
          branch: 'main',
          timestamp: recentIso,
          seq: 3,
          cliVersion: '0.250.0',
          error: null,
        },
        {
          bundle: 'admin\u200B',
          deployed: false,
          commit: null,
          branch: null,
          timestamp: null,
          seq: null,
          cliVersion: null,
          error: 'bad\uE000state',
        },
      ],
      loading: false,
      error: null,
      nextAction: null,
    });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: recentIso,
          workflow: 'terraform-workspace',
          target: 'workspace\u202E',
          event: 'pull_request',
          conclusion: 'success',
          plan_add: 1,
          plan_change: 2,
          plan_delete: 0,
          commit_sha: 'deadbeef1234',
          ref: 'refs/heads/main',
          url: 'https://github.com/org/repo/actions/runs/1',
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('Last plan recorded');
    expect(html).toContain('2 h ago');
    expect(html).toContain('3 pending changes');
    expect(html).toContain('1 add · 2 change · 0 delete');
    expect(html).toContain('Live bundle state: 1/2 bundles deployed');
    expect(html).toContain('workspace&lt;U+202E&gt;');
    expect(html).toContain('admin&lt;U+200B&gt;');
    expect(html).toContain('bad&lt;U+E000&gt;state');
    expect(html).not.toContain('\u202E');
    expect(html).not.toContain('\u200B');
    expect(html).not.toContain('\uE000');
  });
});
