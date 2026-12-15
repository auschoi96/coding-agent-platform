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
import { FleetPage } from '@/pages/Fleet';

const EXPECTED_SESSIONS_LOADING = 'Loading 7-day gateway sessions…';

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

  it('renders fast gateway session rows immediately with loading… in trace-flag cells while sessions_7d loads', () => {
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
    expect(html).toContain('<td>123</td>');
    expect(html).toContain('<td>45</td>');
    expect(html).toContain('<td>19</td>');
    expect(html).toContain('<td>7</td>');
    expect(html).toContain(
      'cap_obs.gateway_requests (sessions &amp; model errors) + cap_obs.agent_sessions (trace flags)'
    );
    expect(html).toContain('Source: cap_obs.gateway_requests');
    expect(html).toContain('2026-11-30');
    expect(html).toContain('developers');
    expect(html).toContain('kit service principals');
    // 3 trace-flag cells across 2 rows = 6 occurrences of loading…
    expect(html.match(/>loading…</g)?.length).toBe(6);
  });

  it('merges trace flags from sessions_7d while keeping fast session counts and model errors consistent with the KPI tile', () => {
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
          sessions: 64,
          looped: 3,
          touched_credentials: 1,
          tool_errors: 4,
          model_errors: 9,
        },
        {
          // Trace-only row absent from fleet_sessions_fast: must NOT inflate the Session flags KPI tile.
          session_date: '2026-11-28',
          requester_type: 'USER',
          sessions: 10,
          looped: 50,
          touched_credentials: 20,
          tool_errors: 10,
          model_errors: 7,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).not.toContain('loading…');
    // Both KPI card and table cell keep fleet_sessions_fast's 112 (never replaced by sessions_7d's 64).
    expect(html.match(/>112</g)?.length).toBe(2);
    expect(html).not.toContain('>64<');
    // Model errors stays 2 (from fleet_sessions_fast), not 9.
    expect(html).toContain('<td>2</td>');
    expect(html).not.toContain('<td>9</td>');
    // Trace flags merge from sessions_7d: looped=3, touched_credentials=1, tool_errors=4.
    expect(html).toContain('<td>3</td>');
    expect(html).toContain('<td>1</td>');
    expect(html).toContain('<td>4</td>');
    // Session flags (7d) KPI tile equals the displayed table's column sum: 3 + 1 + 4 + 2 = 10
    // (NOT 3 + 1 + 4 + 9 = 17 from trace model_errors, and NOT inflated by the trace-only 2026-11-28 row).
    const flagsIdx = html.indexOf('Session flags (7d)');
    const versionsIdx = html.indexOf('Harness versions at the gateway');
    expect(flagsIdx).toBeGreaterThan(-1);
    expect(versionsIdx).toBeGreaterThan(flagsIdx);
    const flagsCard = html.slice(flagsIdx, versionsIdx);
    expect(flagsCard).toContain('>10<');
    expect(flagsCard).not.toContain('>17<');
    expect(flagsCard).not.toContain('>97<');
    expect(flagsCard).not.toContain('>104<');
    expect(html).toContain(
      'cap_obs.gateway_requests (sessions &amp; model errors) + cap_obs.agent_sessions (trace flags)'
    );
  });

  it('keeps fast rows visible and shows an error indicator in just the 3 flag cells when sessions_7d fails', () => {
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
    expect(html.match(/>89</g)?.length).toBe(2);
    expect(html).toContain('2026-11-30');
    expect(html).toContain('<td>1</td>');
    expect(html).toContain('Trace flags unavailable');
    expect(html).toContain('Warehouse timeout');
    expect(html.match(/title="Warehouse timeout">Unavailable</g)?.length).toBe(3);
    expect(html).not.toContain('loading…');
  });

  it('shows the error when fleet_sessions_fast fails', () => {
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
    expect(html).toContain('Gateway warehouse stopped');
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

  it('M2-2: renders "Active in the last hour (as of ~25 min ago)" with one row per user, service principals, and gap-87 "sessions not reported"', () => {
    queryState.clear();
    queryState.set('fleet_active_1h', {
      data: [
        {
          requester: 'alice@example.com',
          requester_type: 'USER',
          coding_agent: 'claude-code',
          agents: 2,
          requests: 30,
          null_session_requests: 0,
          last_seen_at: '2026-12-02T07:35:00Z',
        },
        {
          requester: 'alice@example.com',
          requester_type: 'USER',
          coding_agent: 'codex',
          agents: 1,
          requests: 12,
          null_session_requests: 0,
          last_seen_at: '2026-12-02T07:30:00Z',
        },
        {
          requester: 'bob@example.com',
          requester_type: 'USER',
          coding_agent: 'antigravity',
          agents: 0,
          requests: 18,
          null_session_requests: 18,
          last_seen_at: '2026-12-02T07:32:00Z',
        },
        {
          requester: 'carol@example.com',
          requester_type: 'USER',
          coding_agent: 'claude-code',
          agents: 2,
          requests: 10,
          null_session_requests: 0,
          last_seen_at: '2026-12-02T07:34:00Z',
        },
        {
          requester: 'carol@example.com',
          requester_type: 'USER',
          coding_agent: 'antigravity',
          agents: 0,
          requests: 7,
          null_session_requests: 7,
          last_seen_at: '2026-12-02T07:33:00Z',
        },
        {
          requester: 'cap-probe-sp',
          requester_type: 'SERVICE_PRINCIPAL',
          coding_agent: 'claude-code',
          agents: 1,
          requests: 4,
          null_session_requests: 0,
          last_seen_at: '2026-12-02T07:25:00Z',
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: 'as of just now',
      error: null,
    });
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', loadingState());
    queryState.set('sessions_7d', loadingState());

    const html = renderToStaticMarkup(<FleetPage />);
    expect(SWR_ALLOWED_QUERY_KEYS.has('fleet_active_1h')).toBe(true);
    expect(html).toContain('Active in the last hour (as of ~25 min ago)');
    expect(html).not.toMatch(/right now/i);
    expect(html).toContain('cap_obs.gateway_requests (gateway lag ~20–25 min; cached 5 min)');
    expect(html).toContain('3 users');
    expect(html).toContain('1 service principal');
    expect(html).toContain('6 reported agents');

    // One row per user (alice appears once with total Agents = 3 and By harness = "claude-code 2, codex 1")
    expect(html.match(/alice@example\.com/g)?.length).toBe(1);
    expect(html).toContain('claude-code 2, codex 1');
    expect(html).toContain('<td>42</td>'); // 30 + 12 requests aggregated

    // Gap 87 Antigravity-only user shows "sessions not reported" (never a misleading 0)
    expect(html.match(/bob@example\.com/g)?.length).toBe(1);
    expect(html).toContain('antigravity (sessions not reported)');
    expect(html).toMatch(
      /bob@example\.com<\/td><td><span>Developer<\/span><\/td><td><span[^>]*>sessions not reported<\/span><\/td>/
    );
    expect(html).not.toMatch(/bob@example\.com<\/td><td><span>Developer<\/span><\/td><td>0<\/td>/);

    // Mixed user (claude-code + antigravity) shows 2+ and both harnesses
    expect(html.match(/carol@example\.com/g)?.length).toBe(1);
    expect(html).toContain('claude-code 2, antigravity (sessions not reported)');
    expect(html).toContain('>2+<');

    // Service principal rendered on its own row with "Service principal" type
    expect(html).toContain('cap-probe-sp');
    expect(html).toContain('Service principal');
  });

  it('M2-2: renders honest empty state when no gateway requests occurred in the last hour', () => {
    queryState.clear();
    queryState.set('fleet_active_1h', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('harness_versions', loadingState());
    queryState.set('fleet_sessions_fast', loadingState());
    queryState.set('sessions_7d', loadingState());

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain('No gateway requests recorded in the last hour (usage rows arrive ~20–25 minutes behind).');
  });
});
