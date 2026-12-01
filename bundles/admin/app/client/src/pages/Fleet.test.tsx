import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();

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
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string) =>
    queryState.get(queryKey) ?? {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    },
}));

import { SWR_ALLOWED_QUERY_KEYS } from '@/lib/swr-cache';
import { FleetPage } from './Fleet';

const EXPECTED_SESSIONS_LOADING = 'Reading 7 days of sessions. The first load can take up to 30 seconds.';

const loadingState = (warming = false) => ({
  data: null,
  loading: true,
  warming,
  refreshing: false,
  asOf: null,
  error: null,
});

describe('FleetPage', () => {
  it('shows the Fleet sessions loading copy while sessions_7d is loading', () => {
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', loadingState());
    queryState.set('sessions_7d', loadingState());

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain(EXPECTED_SESSIONS_LOADING);
    expect(html).toContain('Loading…');
  });

  it('keeps the Fleet sessions loading copy even after warming triggers', () => {
    queryState.set('harness_versions', loadingState(true));
    queryState.set('fleet_sessions_fast', loadingState(true));
    queryState.set('sessions_7d', loadingState(true));

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain(EXPECTED_SESSIONS_LOADING);
    expect(html).toContain('Warming the SQL warehouse…');
  });

  it('renders provisional gateway session counts and model error counts immediately while sessions_7d is still loading', () => {
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', {
      data: [
        {
          session_date: '2026-11-30',
          requester_type: 'USER',
          sessions: 123,
          model_errors: 19,
        },
        {
          session_date: '2026-11-30',
          requester_type: 'SERVICE_PRINCIPAL',
          sessions: 45,
          model_errors: 7,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('sessions_7d', loadingState());

    const html = renderToStaticMarkup(<FleetPage />);
    expect(SWR_ALLOWED_QUERY_KEYS.has('fleet_sessions_fast')).toBe(true);
    expect(html).not.toContain(EXPECTED_SESSIONS_LOADING);
    expect(html).toContain('>168<');
    expect(html).toContain('<td>19</td>');
    expect(html).toContain('<td>7</td>');
    expect(html).toContain('Provisional gateway count; trace session details loading…');
    expect(html).toContain('cap_obs.gateway_requests (provisional; trace flags loading)');
    expect(html).toContain('2026-11-30');
    expect(html).toContain('developers');
    expect(html).toContain('kit service principals');
    // 1 KPI subtitle + 1 panel status badge + 3 trace columns across 2 rows = 8 occurrences.
    expect(html.match(/Loading trace flags…/g)?.length).toBe(8);
  });

  it('populates trace-derived flags and switches KPI and table from provisional to sessions_7d once it resolves', () => {
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', {
      data: [
        {
          session_date: '2026-11-30',
          requester_type: 'USER',
          sessions: 112,
          model_errors: 2,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('sessions_7d', {
      data: [
        {
          session_date: '2026-11-30',
          requester_type: 'USER',
          sessions: 214,
          looped: 3,
          touched_credentials: 1,
          tool_errors: 4,
          model_errors: 2,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).not.toContain('Loading trace flags…');
    expect(html).not.toContain('Provisional');
    // Both KPI card and table cell upgrade from 112 -> 214 (two distinct occurrences of >214<, zero >112<).
    expect(html.match(/>214</g)?.length).toBe(2);
    expect(html).not.toContain('>112<');
    expect(html).toContain('>10<');
    expect(html).toContain('cap_obs.agent_sessions');
  });

  it('keeps provisional gateway session counts with a non-blocking notice when sessions_7d errors', () => {
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', {
      data: [
        {
          session_date: '2026-11-30',
          requester_type: 'USER',
          sessions: 89,
          model_errors: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('sessions_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Warehouse timeout',
    });

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain('>89<');
    expect(html).toContain('2026-11-30');
    expect(html).toContain('Provisional gateway count (trace details unavailable)');
    expect(html).toContain('Sessions with no trace are counted in the provisional figure only.');
    expect(html).toContain('Trace flags unavailable');
    expect(html).toContain('Warehouse timeout');
    expect(html).toContain('Showing gateway session counts.');
    expect(html).not.toContain('Loading trace flags…');
  });

  it('shows the error when both fleet_sessions_fast and sessions_7d fail', () => {
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Gateway warehouse stopped',
    });
    queryState.set('sessions_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Sessions query failed: warehouse unavailable',
    });

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain('Sessions query failed: warehouse unavailable');
    expect(html).not.toContain(EXPECTED_SESSIONS_LOADING);
  });

  it('shows sessions not reported for an all-NULL harness without adding estimated sessions, and hides it for mixed harnesses', () => {
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', {
      data: [{ session_date: '2026-12-01', requester_type: 'USER', sessions: 5, model_errors: 0 }],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('sessions_7d', {
      data: [
        {
          session_date: '2026-12-01',
          requester_type: 'USER',
          sessions: 5,
          looped: 0,
          touched_credentials: 0,
          tool_errors: 0,
          model_errors: 0,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('harness_session_reporting_7d', {
      data: [
        { coding_agent: 'antigravity', requests_7d: 26723, null_session_requests_7d: 26723 },
        { coding_agent: 'claude-code', requests_7d: 3286, null_session_requests_7d: 40 },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain(
      'Sessions not reported by antigravity (26,723 requests carry no session id). Requests and active developers still count.'
    );
    expect(html).not.toContain('Sessions not reported by claude-code');
    // Session count stays 5 (no estimated sessions added).
    expect(html.match(/>5</g)?.length).toBe(2);
  });
});
