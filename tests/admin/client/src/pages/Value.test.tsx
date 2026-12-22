import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const kit = { catalog: 'test_cat', user: 'admin@example.com', workspaceUrl: 'https://ws.example.com', target: 'dev' };
const retryActions = new Map<string, () => void>();
const queryState = new Map<string, Record<string, unknown>>();
const jsonState = new Map<string, Record<string, unknown>>();
const autoStartCalls = new Map<string, Array<boolean | undefined>>();
const retainedSnapshots = new Map<string, Record<string, unknown>>();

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
    Alert: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
      <div
        role={rest.role as string | undefined}
        data-testid={rest['data-testid'] as string | undefined}
        data-banner-variant={rest['data-banner-variant'] as string | undefined}
      >
        {children}
      </div>
    ),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      if (typeof children === 'string' && children.startsWith('Retry') && typeof rest.onClick === 'function') {
        retryActions.set(children, rest.onClick as () => void);
      }
      return (
        <button
          type="button"
          disabled={Boolean(rest.disabled)}
          data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
          data-variant={typeof rest.variant === 'string' ? rest.variant : undefined}
          title={typeof rest.title === 'string' ? rest.title : undefined}
        >
          {children}
        </button>
      );
    },
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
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

vi.mock('@/lib/kit', () => ({
  NO_PARAMS: {},
  useKit: () => kit,
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: kit.catalog } }),
  useCatalogAndEnvParams: () => ({
    catalog: { __sqlType: 'STRING', value: kit.catalog },
    env: { __sqlType: 'STRING', value: 'dev' },
  }),
}));

vi.mock('@/lib/swr-query', async () => {
  const { coerceAnalyticsRows } = await import('@/lib/query-coercion');
  return {
    useSwrAnalyticsQuery: (queryKey: string, _params?: unknown, options?: { autoStart?: boolean }) => {
      autoStartCalls.set(queryKey, [...(autoStartCalls.get(queryKey) ?? []), options?.autoStart]);
      if (options?.autoStart === false) {
        const snap = retainedSnapshots.get(queryKey);
        if (!snap) {
          return {
            data: null,
            loading: false,
            warming: false,
            refreshing: false,
            asOf: null,
            error: null,
          };
        }
        return {
          ...snap,
          data: coerceAnalyticsRows(queryKey as never, snap.data as never),
        };
      }
      const entry = queryState.get(queryKey);
      if (!entry) {
        return {
          data: [],
          loading: false,
          warming: false,
          refreshing: false,
          asOf: null,
          error: null,
        };
      }
      return {
        ...entry,
        data: coerceAnalyticsRows(queryKey as never, entry.data as never),
      };
    },
    useSwrJson: (path: string, cacheKey?: string) => {
      const entry = jsonState.get(cacheKey ?? path) ?? jsonState.get(path);
      if (entry) return entry;
      if (path === '/api/cc/change-sets') {
        return {
          data: { user: 'admin@example.com', problem: null, changes: [] },
          loading: false,
          warming: false,
          refreshing: false,
          asOf: null,
          error: null,
          nextAction: null,
          reload: () => {},
        };
      }
      if (path === '/api/cc/actions/status') {
        return {
          data: {
            allowEvalLaunch: true,
            maxLaunchUsd: 25,
            dailyUsdCap: 100,
            dailySpentUsd: 0,
            dailyRemainingUsd: 100,
            auditTableReady: true,
            problem: null,
          },
          loading: false,
          warming: false,
          refreshing: false,
          asOf: null,
          error: null,
          nextAction: null,
          reload: () => {},
        };
      }
      return {
        data: null,
        loading: false,
        warming: false,
        refreshing: false,
        asOf: null,
        error: null,
        nextAction: null,
        reload: () => {},
      };
    },
  };
});

import { scopedSwrParams, SWR_ALLOWED_QUERY_KEYS, writeSwrCache } from '@/lib/swr-cache';
import { installTestDom, MemoryStorage, mountReact } from '../lib/test-dom';
import { ValuePage } from '@/pages/Value';

function ok<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

describe('ValuePage', () => {
  beforeEach(() => {
    queryState.clear();
    queryState.set('home_adoption_7d', ok([{ kind: 'summary', active_devs_7d: '0', requests_7d: '0' }]));
    jsonState.clear();
    autoStartCalls.clear();
    retainedSnapshots.clear();
    retryActions.clear();
  });

  it('renders populated state across all 4 panels with causal vs observed labels and unknown for unpriced costs', () => {
    queryState.set(
      'value_table_presence',
      ok([
        { table_name: 'session_review' },
        { table_name: 'harbor_gate_results' },
        { table_name: 'benchmark_examples' },
        { table_name: 'ci_runs_change_id' },
      ])
    );
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-01T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'chg-101',
          conclusion: 'success',
          plan_add: 1,
          plan_change: 2,
          plan_delete: 0,
          commit_sha: 'abcdef1234567',
          url: null,
          change_id: 'chg-101',
          verdict_id: 'job-999',
          note: 'Enable domain skill',
          gate_run_id: 'job-999',
          suite: 'suites/own-work.yaml',
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.72,
          delta: 0.13,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T11:30:00Z',
          suite_role: 'value',
          card_verdict: 'Better',
          card_costs_more: 'false',
          pre_sessions: 40,
          pre_active_devs: 8,
          post_sessions: 52,
          post_active_devs: 10,
        },
        {
          recorded_at: '2026-11-28T12:00:00Z',
          workflow: 'bundles',
          target: 'cap-admin',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: '1112223334445',
          url: null,
          change_id: null,
          verdict_id: null,
          note: null,
          gate_run_id: null,
          suite: null,
          verdict: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: null,
          gated_at: null,
          card_verdict: null,
          card_costs_more: null,
          pre_sessions: 30,
          pre_active_devs: 6,
          post_sessions: 35,
          post_active_devs: 7,
        },
        {
          recorded_at: '2026-11-27T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'chg-mismatch',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: '9998887776665',
          url: null,
          change_id: 'chg-mismatch',
          verdict_id: 'job-999',
          note: null,
          gate_run_id: 'job-other',
          suite: 'suites/core.yaml',
          verdict: 'improvement',
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.7,
          delta: 0.1,
          est_list_cost_per_success: null,
          gated_at: '2026-11-27T11:30:00Z',
          card_verdict: 'Better',
          card_costs_more: 'false',
          pre_sessions: 20,
          pre_active_devs: 4,
          post_sessions: 22,
          post_active_devs: 5,
        },
      ])
    );
    queryState.set(
      'value_session_outcomes',
      ok([
        {
          started_at: '2026-11-29T12:00:00Z',
          day: '2026-11-29',
          coding_agent: 'claude-code',
          sampled_cost: null,
          sampled_done: 1,
          sampled_judged: 1,
        },
        {
          started_at: '2026-12-02T12:00:00Z',
          day: '2026-12-02',
          coding_agent: 'claude-code',
          sampled_cost: 2.0,
          sampled_done: 1,
          sampled_judged: 1,
        },
      ])
    );
    queryState.set(
      'value_work_type_chips',
      ok([{ suite_slug: 'protein-fold', work_types: ['protein-folding-deploy'], example_count: 3 }])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/core.yaml',
          suite_slug: 'core',
          suite_digest: 'sha-1',
          run_id: 'job-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: null,
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 0.7,
          baseline_pass_at_1: 0.7,
          delta: 0,
          est_list_cost_per_success: 0.42,
          gated_at: '2026-12-01T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Safe',
          card_costs_more: 'false',
          p50_sec: 45,
          p95_sec: 120,
          trial_count: 20,
        },
        {
          suite: 'suites/protein-fold.yaml',
          suite_slug: 'protein-fold',
          suite_digest: 'sha-2',
          run_id: 'job-2',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: null,
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.75,
          delta: 0.15,
          est_list_cost_per_success: null,
          gated_at: '2026-11-30T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Better',
          card_costs_more: 'costs more: input tokens up 30% per trial',
          p50_sec: 60,
          p95_sec: 180,
          trial_count: 15,
        },
      ])
    );
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          component: '7d',
          active_devs_7d: 14,
          active_dev_days_7d: 56,
          priced_dev_days_7d: 56,
          unpriced_cost_rows_7d: 0,
          requests_7d: 1200,
          tokens_7d: 500000,
          list_cost_7d: 140,
          cost_per_active_dev_day: 2.5,
          sessions_30d: 0,
          null_session_requests_7d: 0,
        },
        {
          kind: 'component',
          component: 'skill: protein-fold-deploy',
          active_devs_7d: 0,
          active_dev_days_7d: 0,
          priced_dev_days_7d: 0,
          requests_7d: 0,
          tokens_7d: 0,
          list_cost_7d: null,
          cost_per_active_dev_day: null,
          sessions_30d: 25,
          null_session_requests_7d: 0,
        },
        {
          kind: 'total_30d',
          component: 'all_sessions',
          active_devs_7d: 0,
          active_dev_days_7d: 0,
          priced_dev_days_7d: 0,
          requests_7d: 0,
          tokens_7d: 0,
          list_cost_7d: null,
          cost_per_active_dev_day: null,
          sessions_30d: 100,
          null_session_requests_7d: 0,
        },
        {
          kind: 'harness_reporting',
          component: 'antigravity',
          active_devs_7d: 0,
          active_dev_days_7d: 0,
          priced_dev_days_7d: 0,
          requests_7d: 26723,
          tokens_7d: 0,
          list_cost_7d: null,
          cost_per_active_dev_day: null,
          sessions_30d: 0,
          null_session_requests_7d: 26723,
        },
        {
          kind: 'harness_reporting',
          component: 'claude-code',
          active_devs_7d: 0,
          active_dev_days_7d: 0,
          priced_dev_days_7d: 0,
          requests_7d: 3286,
          tokens_7d: 0,
          list_cost_7d: null,
          cost_per_active_dev_day: null,
          sessions_30d: 0,
          null_session_requests_7d: 40,
        },
      ])
    );
    queryState.set(
      'service_usage_7d',
      ok([
        {
          service_name: 'test_cat.cap_gateway.coding_default',
          requests: 900,
          succeeded: 890,
          throttled: 0,
          denied: 0,
          server_errors: 10,
          worst_daily_p95_ms: 1200,
          output_tokens: 100000,
          requesters: 14,
          list_cost: 120,
          currency_code: 'USD',
        },
        {
          service_name: 'test_cat.cap_gateway.coding_unpriced',
          requests: 100,
          succeeded: 100,
          throttled: 0,
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 800,
          output_tokens: 10000,
          requesters: 4,
          list_cost: null,
          currency_code: null,
        },
      ])
    );
    queryState.set(
      'gateway_24h',
      ok([
        {
          service_type: 'MODEL_SERVICE',
          requests: 200,
          succeeded: 198,
          throttled: 0,
          denied: 0,
          server_errors: 2,
          p95_latency_ms: 900,
        },
      ])
    );
    queryState.set(
      'sessions_7d',
      ok([
        {
          session_date: '2026-12-01',
          requester_type: 'USER',
          sessions: 88,
          looped: 1,
          touched_credentials: 0,
          tool_errors: 2,
          model_errors: 1,
        },
      ])
    );
    queryState.set(
      'session_failure_clusters',
      ok([
        {
          rule: 'looped',
          harness: 'claude-code',
          tool_signature: 'bash, read_file',
          session_count: 5,
          latest_at: '2026-12-01T11:00:00Z',
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(SWR_ALLOWED_QUERY_KEYS.has('value_change_effects')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('value_change_effects_unlinked')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('value_non_value_counts')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('value_table_presence')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('value_work_type_chips')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('harness_session_reporting_7d')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('eval_run_metrics')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('service_usage_daily_7d')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('change_markers_daily')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('cc_actions_status')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has(`${'custom'}_metrics`)).toBe(false);

    // Kit §9.1: no <table> on Home, no Genie links, no explainer alert banner
    expect(html).not.toContain('<table');
    expect(html).not.toContain('Explore in Genie');
    expect(html).not.toContain('/genie');
    expect(html).not.toContain('Ops overview');
    expect(html).not.toContain('Create benchmark');

    // Measured hero shows Measured chip, work-type bars, Costs more, unknown cost (never $0.00), and own-work first
    expect(html).toContain('<span>Measured</span>');
    expect(html).toContain('data-testid="home-work-type-bars"');
    expect(html).toContain('protein-folding-deploy');
    expect(html).toContain('Costs more');
    expect(html).toContain('Est. list cost per solved task: unknown');
    expect(html).not.toContain('>$0.00<');
    expect(html).toContain('coding_unpriced');
    expect(html).toMatch(/coding_unpriced[\s\S]*?>Unknown</);
    expect(html).toContain('List price. Billing lags about a day.');
    // Silent harness surfaces in Sessions partial note (and in Needs attention when ranked in top 3)
    expect(html).toContain('Partial coverage because antigravity doesn&#x27;t report session IDs');
    expect(html).not.toContain('Sessions not reported by claude-code');
    expect(html).toContain('>88<');
    // Both unlinked and mismatched (gate_run_id !== verdict_id) changes count as unmeasured in Needs attention
    expect(html).toContain('2 changes shipped without a measurement');
    // Own-work suite appears before core.yaml in work-type bars
    expect(html.indexOf('protein-folding-deploy')).toBeLessThan(html.indexOf('core.yaml'));
  });

  it('renders actionable fresh-install empty states on Home when value_table_presence is empty (no Query execution failed leak)', () => {
    queryState.set('value_table_presence', ok([]));
    queryState.set('value_session_outcomes', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    });
    queryState.set('session_failure_clusters', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).not.toContain('<table');
    expect(html).not.toContain('Explore in Genie');
    expect(html).not.toContain('/genie');
    expect(html).toContain('No measured engineering outcome yet.');
    expect(html).toContain('Setup progress unavailable');
    expect(html).not.toContain('0 of 3 steps done');
    expect(html).toContain('Build a value suite');
    expect(html).toContain('data-testid="value-empty-adoption"');
    expect(html).toContain('No developer activity in gateway usage yet.');
    expect(html).toContain('Session trace data unavailable');
    expect(html).toContain('data-testid="home-spend-empty"');
    expect(html).not.toContain('Nothing needs you right now.');
    // Empty Home hides Your metrics (no empty-table clutter)
    expect(html).not.toContain('data-testid="home-your-metrics"');
    expect(html).not.toContain('Query execution failed');
  });

  it('surfaces real Query execution failed errors when tables exist in value_table_presence', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set('value_work_types', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    });
    queryState.set('eval_run_metrics', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html.match(/Query execution failed/g)?.length).toBe(2);
  });

  it('handles NULL suite without crashing and shows suites without chips when an approver chips query fails', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'benchmark_examples' }])
    );
    queryState.set('value_work_type_chips', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    });
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: null,
          suite_slug: 'unassigned',
          suite_digest: null,
          run_id: 'job-null',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: null,
          variant: null,
          verdict: 'no_baseline',
          pass_at_1: 0.5,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: null,
          card_costs_more: null,
          p50_sec: 10,
          p95_sec: 20,
          trial_count: 5,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(html).toContain('unknown');
    expect(html).not.toContain('Query execution failed');
  });

  it('gates panel (a) to unlinked query before ci_runs.change_id exists (no Query execution failed)', () => {
    queryState.set(
      'value_table_presence',
      ok([
        { table_name: 'session_review' },
        { table_name: 'harbor_gate_results' },
        { table_name: 'benchmark_examples' },
      ])
    );
    queryState.set('value_change_effects', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    });
    queryState.set(
      'value_change_effects_unlinked',
      ok([
        {
          recorded_at: '2026-12-01T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'core, admin',
          conclusion: 'success',
          plan_add: 1,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: 'abcdef1',
          url: null,
          change_id: null,
          verdict_id: null,
          note: null,
          gate_run_id: null,
          suite: null,
          verdict: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: null,
          gated_at: null,
          card_verdict: null,
          card_costs_more: null,
          pre_sessions: 10,
          pre_active_devs: 3,
          post_sessions: 14,
          post_active_devs: 4,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(html).not.toContain('Query execution failed');
    // Unlinked change surfaces in Needs attention without breaking
    expect(html).toContain('1 change shipped without a measurement');
  });

  it('shows Unknown with reason (not metric name) for NULL spend/dev/day, partly priced when unpriced rows > 0, and escapes invisible chars in work-type bars', () => {
    queryState.set(
      'value_table_presence',
      ok([
        { table_name: 'harbor_gate_results' },
        { table_name: 'benchmark_examples' },
        { table_name: 'ci_runs_change_id' },
      ])
    );
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-01T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'chg-hidden',
          conclusion: 'success',
          plan_add: 1,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: 'abcdef1',
          url: null,
          change_id: 'chg\u200B-1',
          verdict_id: null,
          note: 'note\u200B-hidden',
          gate_run_id: null,
          suite: null,
          verdict: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: null,
          gated_at: null,
          card_verdict: null,
          card_costs_more: null,
          pre_sessions: 1,
          pre_active_devs: 1,
          post_sessions: 2,
          post_active_devs: 1,
        },
      ])
    );
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          component: '7d',
          active_devs_7d: 5,
          active_dev_days_7d: 10,
          priced_dev_days_7d: 10,
          unpriced_cost_rows_7d: 2,
          requests_7d: 100,
          tokens_7d: 1000,
          list_cost_7d: null,
          cost_per_active_dev_day: null,
          sessions_30d: 0,
          null_session_requests_7d: 0,
        },
      ])
    );
    queryState.set(
      'value_work_type_chips',
      ok([{ suite_slug: 's1', work_types: ['wt\u200B-chip'], example_count: 1 }])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/s1.yaml',
          suite_slug: 's1',
          suite_digest: 'sha-s1',
          run_id: 'job-s1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: null,
          variant: null,
          verdict: 'safe',
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.8,
          delta: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Safe',
          card_costs_more: 'false',
          p50_sec: 10,
          p95_sec: 20,
          trial_count: 5,
        },
      ])
    );
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(html).toContain('>Unknown<');
    expect(html).toContain('No priced cost rows in the last 7 days');
    expect(html).not.toContain('some models unpriced');
    expect(html).not.toContain('>$0.00<');
    expect(html).toContain('wt&lt;U+200B&gt;-chip');
  });

  it('passes exact autoStart flags for linked vs unlinked change-effects queries based on ci_runs_change_id presence', () => {
    // Absent: value_change_effects must not start ([false]); value_change_effects_unlinked must start ([true]).
    queryState.set('value_table_presence', ok([{ table_name: 'session_review' }]));
    renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(autoStartCalls.get('value_change_effects')).toEqual([false]);
    expect(autoStartCalls.get('value_change_effects_unlinked')).toEqual([true]);

    // Present: value_change_effects starts ([true]); value_change_effects_unlinked does not ([false]).
    autoStartCalls.clear();
    queryState.set('value_table_presence', ok([{ table_name: 'ci_runs_change_id' }]));
    renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(autoStartCalls.get('value_change_effects')).toEqual([true]);
    expect(autoStartCalls.get('value_change_effects_unlinked')).toEqual([false]);

    // Presence still loading: neither query starts.
    autoStartCalls.clear();
    queryState.set('value_table_presence', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(autoStartCalls.get('value_change_effects')).toEqual([false]);
    expect(autoStartCalls.get('value_change_effects_unlinked')).toEqual([false]);
  });

  it('hides retained errored snapshots when autoStart is false and optional tables are absent (M13-M15)', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'ci_runs_change_id' }]));
    const retainedError = {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    };

    for (const key of ['session_failure_clusters', 'value_session_outcomes', 'value_work_types', 'eval_run_metrics']) {
      retainedSnapshots.clear();
      retainedSnapshots.set(key, retainedError);
      const html = renderToStaticMarkup(
        <MemoryRouter>
          <ValuePage />
        </MemoryRouter>
      );
      expect(html, `retained error for ${key} must not render when optional table is absent`).not.toContain(
        'Query execution failed'
      );
    }
  });

  it('avoids an improvement claim when trial and equal-task averages reverse direction in Panel (e)', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'benchmark_examples' }])
    );
    queryState.set(
      'value_work_type_chips',
      ok([{ suite_slug: 'protein-fold', work_types: ['protein-folding-deploy'], example_count: 3 }])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/protein-fold.yaml',
          suite_slug: 'protein-fold',
          suite_digest: 'sha-1',
          run_id: 'job-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 0.6,
          baseline_pass_at_1: 0.6,
          delta: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-11-30T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Safe',
          card_costs_more: 'false',
          p50_sec: 45,
          p95_sec: 120,
          trial_count: 10,
        },
        {
          suite: 'suites/protein-fold.yaml',
          suite_slug: 'protein-fold',
          suite_digest: 'sha-1',
          run_id: 'job-2',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.6,
          delta: 0.2,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Better',
          card_better: 'true',
          card_costs_more: 'false',
          p50_sec: 40,
          p95_sec: 100,
          trial_count: 10,
        },
      ])
    );
    // Both tasks get worse, but the easier task accounts for more observations in the latest run.
    const raw = (run_id: string, tasks: [number, number][], taskMean: number) => {
      expect(tasks.reduce((sum, [passes, n]) => sum + passes / n, 0) / tasks.length).toBe(taskMean);
      const trial_count = tasks.reduce((sum, [, n]) => sum + n, 0);
      const avg_score = tasks.reduce((sum, [passes]) => sum + passes, 0) / trial_count;
      return { run_id, metric_name: 'schema\u200B_ok', avg_score, trial_count };
    };
    queryState.set(
      'eval_run_metrics',
      ok([
        raw(
          'job-1',
          [
            [2, 2],
            [2, 8],
          ],
          0.625
        ),
        raw(
          'job-2',
          [
            [7, 8],
            [0, 2],
          ],
          0.4375
        ),
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    const panelEHtml = html.slice(html.indexOf('Your metrics'));
    expect(panelEHtml).toContain('Your metrics');
    expect(panelEHtml).toContain(
      'Named metrics are report-only. The gate judges the pass rate, not this metric. Raw averages weight each trial equally.'
    );
    expect(panelEHtml).toContain('schema&lt;U+200B&gt;_ok');
    expect(panelEHtml).toContain('protein-fold.yaml');
    expect(panelEHtml).toContain('<span>claude-code</span>');
    expect(panelEHtml).toContain('<span>coding_default</span>');
    expect(panelEHtml).toContain('<span>high</span>');
    expect(panelEHtml).not.toContain('·');
    expect(panelEHtml).toContain('protein-folding-deploy');
    expect(panelEHtml).toContain('Latest raw average 70% (n=10)');
    expect(panelEHtml).toContain('<svg');
    expect(panelEHtml).toContain('Unpaired (report-only)');
    expect(panelEHtml).toContain('Previous raw average 40% (n=10)');
    expect(panelEHtml).toContain('Differences in task coverage can skew raw averages.');
    expect(panelEHtml.replace(/<[^>]*>/g, ' ')).not.toMatch(/improv|\s[+−-]\d|\bpp\b/i);
    expect(panelEHtml).toMatch(
      /Hack marks made in review after a run was gated apply from that run(?:&#x27;|&#39;|')s next gate\./
    );
  });

  it('Panel (e) renders Better-rung and Safe-rung named-metric rows as "(report-only)" and never "improved"', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/core.yaml',
          suite_slug: 'core',
          suite_digest: 'sha-1',
          run_id: 'job-better-prev',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: 'a',
          verdict: 'no_detectable_change',
          pass_at_1: 0.6,
          baseline_pass_at_1: 0.6,
          delta: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-11-30T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Safe',
          card_better: 'false',
          card_costs_more: 'false',
          p50_sec: 45,
          p95_sec: 120,
          trial_count: 10,
        },
        {
          suite: 'suites/core.yaml',
          suite_slug: 'core',
          suite_digest: 'sha-1',
          run_id: 'job-better-latest',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: 'a',
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.6,
          delta: 0.25,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Better',
          card_better: 'true',
          card_costs_more: 'false',
          p50_sec: 40,
          p95_sec: 100,
          trial_count: 12,
        },
        {
          suite: 'suites/core.yaml',
          suite_slug: 'core',
          suite_digest: 'sha-1',
          run_id: 'job-safe-prev',
          harness: 'codex',
          model: 'coding_fast',
          reasoning_effort: 'medium',
          variant: 'b',
          verdict: 'no_detectable_change',
          pass_at_1: 0.7,
          baseline_pass_at_1: 0.7,
          delta: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-11-30T11:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Safe',
          card_better: 'false',
          card_costs_more: 'false',
          p50_sec: 35,
          p95_sec: 90,
          trial_count: 8,
        },
        {
          suite: 'suites/core.yaml',
          suite_slug: 'core',
          suite_digest: 'sha-1',
          run_id: 'job-safe-latest',
          harness: 'codex',
          model: 'coding_fast',
          reasoning_effort: 'medium',
          variant: 'b',
          verdict: 'no_detectable_change',
          pass_at_1: 0.75,
          baseline_pass_at_1: 0.7,
          delta: 0.05,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T11:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'Safe',
          card_better: 'false',
          card_costs_more: 'false',
          p50_sec: 34,
          p95_sec: 88,
          trial_count: 15,
        },
      ])
    );
    queryState.set(
      'eval_run_metrics',
      ok([
        { run_id: 'job-better-prev', metric_name: 'sql_valid', avg_score: 0.5, trial_count: 10 },
        { run_id: 'job-better-latest', metric_name: 'sql_valid', avg_score: 0.75, trial_count: 12 },
        { run_id: 'job-safe-prev', metric_name: 'lint_clean', avg_score: 0.6, trial_count: 8 },
        { run_id: 'job-safe-latest', metric_name: 'lint_clean', avg_score: 0.74, trial_count: 15 },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    const panelEHtml = html.slice(html.indexOf('Your metrics'));
    expect(panelEHtml).toContain('Latest raw average 75% (n=12)');
    expect(panelEHtml).toContain('Previous raw average 50% (n=10)');
    expect(panelEHtml).toContain('Latest raw average 74% (n=15)');
    expect(panelEHtml).toContain('Previous raw average 60% (n=8)');
    expect(panelEHtml).not.toMatch(/improved/i);
  });

  it.each([
    { label: 'Better', verdict: 'improvement', cardVerdict: 'Better', cardBetter: 'true' },
    { label: 'Safe', verdict: 'no_detectable_change', cardVerdict: 'Safe', cardBetter: 'false' },
    { label: 'no_breakage', verdict: 'no_breakage', cardVerdict: 'no_breakage', cardBetter: 'false' },
    { label: 'inconclusive', verdict: 'inconclusive', cardVerdict: 'inconclusive', cardBetter: 'false' },
    { label: 'incomplete', verdict: 'incomplete', cardVerdict: 'incomplete', cardBetter: 'false' },
    { label: 'worse', verdict: 'worse', cardVerdict: 'worse', cardBetter: 'false' },
    { label: 'broken', verdict: 'broken', cardVerdict: 'broken', cardBetter: 'false' },
  ])(
    'Panel (e) always renders "Unpaired (report-only)" and NEVER "improved" when verdict is $label',
    ({ verdict, cardVerdict, cardBetter }) => {
      queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
      queryState.set(
        'value_work_types',
        ok([
          {
            suite: 'suites/core.yaml',
            suite_slug: 'core',
            suite_digest: 'sha-1',
            run_id: 'job-prev',
            harness: 'claude-code',
            model: 'coding_default',
            reasoning_effort: 'high',
            variant: null,
            verdict: 'no_detectable_change',
            pass_at_1: 0.5,
            baseline_pass_at_1: 0.5,
            delta: 0,
            est_list_cost_per_success: null,
            gated_at: '2026-11-30T10:00:00Z',
            suite_role: 'value',
            sample_seed: 'seed-test',
            card_verdict: 'no_breakage',
            card_better: 'false',
            card_costs_more: 'false',
            p50_sec: 45,
            p95_sec: 120,
            trial_count: 10,
          },
          {
            suite: 'suites/core.yaml',
            suite_slug: 'core',
            suite_digest: 'sha-1',
            run_id: 'job-latest',
            harness: 'claude-code',
            model: 'coding_default',
            reasoning_effort: 'high',
            variant: null,
            verdict,
            pass_at_1: 0.7,
            baseline_pass_at_1: 0.5,
            delta: 0.2,
            est_list_cost_per_success: null,
            gated_at: '2026-12-01T10:00:00Z',
            suite_role: 'value',
            sample_seed: 'seed-test',
            card_verdict: cardVerdict,
            card_better: cardBetter,
            card_costs_more: 'false',
            p50_sec: 40,
            p95_sec: 100,
            trial_count: 10,
          },
        ])
      );
      queryState.set(
        'eval_run_metrics',
        ok([
          { run_id: 'job-prev', metric_name: 'lint_clean', avg_score: 0.6, trial_count: 10 },
          { run_id: 'job-latest', metric_name: 'lint_clean', avg_score: 0.72, trial_count: 10 },
        ])
      );

      const html = renderToStaticMarkup(
        <MemoryRouter>
          <ValuePage />
        </MemoryRouter>
      );

      if (verdict === 'incomplete') {
        expect(html).toContain('Latest attempt incomplete');
        expect(html).toContain('job-latest');
        expect(html).toContain('Last completed result for this suite (job-prev');
      } else {
        expect(html).not.toContain('value-incomplete-attempt');
      }
      const panelEHtml = html.slice(html.indexOf('Your metrics'));
      expect(panelEHtml).toContain('72% (n=10)');
      expect(panelEHtml).toContain('Unpaired (report-only)');
      expect(panelEHtml).not.toMatch(/improved/i);
    }
  );

  it('guard: the string "improved" appears only in value-headline.ts (Better pass-rate path) and format.ts (pass-rate tooltips), never in Value.tsx, Evals.tsx, or any other client source file', () => {
    const clientSrcRoot = resolve(process.cwd(), 'client/src');
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...walk(full));
        } else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.test\.(?:ts|tsx)$/.test(entry.name)) {
          files.push(full);
        }
      }
      return files;
    };

    const hits = walk(clientSrcRoot)
      .filter((file) => /improved/i.test(readFileSync(file, 'utf8')))
      .map((file) => relative(clientSrcRoot, file).replace(/\\/g, '/'))
      .sort();

    expect(hits).toEqual(['lib/format.ts', 'lib/value-headline.ts']);

    const valueSrc = readFileSync(
      new URL('../../../../../bundles/admin/app/client/src/pages/Value.tsx', import.meta.url),
      'utf8'
    );
    const evalsSrc = readFileSync(
      new URL('../../../../../bundles/admin/app/client/src/pages/Evals.tsx', import.meta.url),
      'utf8'
    );
    expect(valueSrc).not.toContain('canSayImproved');
    expect(valueSrc).not.toMatch(/improved/i);
    expect(evalsSrc).not.toMatch(/improved/i);
  });

  it.each([
    { field: 'harness', a: 'claude-code', b: 'codex' },
    { field: 'model', a: 'coding_default', b: 'coding_fast' },
    { field: 'variant', a: 'baseline', b: 'candidate' },
    { field: 'reasoning_effort', a: 'medium', b: 'high' },
    { field: 'suite_digest', a: 'sha-1', b: 'sha-2' },
  ] as const)(
    'Panel (e) scopes raw averages to the full gate slot and never mixes across $field',
    ({ field, a, b }) => {
      const base = {
        suite: 'suites/protein-fold.yaml',
        suite_slug: 'protein-fold',
        suite_digest: 'sha-1',
        harness: 'claude-code',
        model: 'coding_default',
        reasoning_effort: 'high',
        variant: 'baseline',
        est_list_cost_per_success: null,
        suite_role: 'value',
        sample_seed: 'seed-test',
        card_costs_more: 'false',
      };
      queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
      queryState.set(
        'value_work_types',
        ok([
          {
            ...base,
            run_id: 'job-slot-a',
            [field]: a,
            verdict: 'safe',
            pass_at_1: 0.6,
            baseline_pass_at_1: 0.6,
            delta: 0,
            gated_at: '2026-11-30T10:00:00Z',
            card_verdict: 'Safe',
            p50_sec: 45,
            p95_sec: 120,
            trial_count: 10,
          },
          {
            ...base,
            run_id: 'job-slot-b',
            [field]: b,
            verdict: 'improvement',
            pass_at_1: 0.9,
            baseline_pass_at_1: 0.6,
            delta: 0.3,
            gated_at: '2026-12-01T10:00:00Z',
            card_verdict: 'Better',
            p50_sec: 40,
            p95_sec: 100,
            trial_count: 10,
          },
        ])
      );
      queryState.set(
        'eval_run_metrics',
        ok([
          { run_id: 'job-slot-a', metric_name: 'schema_ok', avg_score: 0.6, trial_count: 10 },
          { run_id: 'job-slot-b', metric_name: 'schema_ok', avg_score: 0.9, trial_count: 10 },
        ])
      );

      const html = renderToStaticMarkup(
        <MemoryRouter>
          <ValuePage />
        </MemoryRouter>
      );

      const panelEHtml = html.slice(html.indexOf('Your metrics'));
      expect(panelEHtml).toContain('60% (n=10)');
      expect(panelEHtml).toContain('90% (n=10)');
      expect(panelEHtml).not.toContain('Previous raw average');
      expect(panelEHtml).toContain('First run (report-only)');
      expect(panelEHtml).not.toContain('improved');
      expect(panelEHtml).not.toMatch(/\bpp\b/);
    }
  );

  it('Panel (e) surfaces Query execution failed when harbor_gate_results is present and eval_run_metrics fails', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set('eval_run_metrics', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Query execution failed',
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="home-error-banner"');
    expect(html).toContain('named metrics');
    expect(html).toContain('Query execution failed');
  });

  it('renders Step 4 Home section order: Hero -> Adoption and spend -> Spend chart + page-level Needs attention (zero tables)', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    const headlineIdx = html.indexOf('data-testid="value-headline-card"');
    const adoptionIdx = html.indexOf('data-testid="home-adoption-section"');
    const spendIdx = html.indexOf('data-testid="home-spend-card"');
    const attentionIdx = html.indexOf('data-testid="attention-list"');

    expect(headlineIdx).toBeGreaterThan(-1);
    expect(adoptionIdx).toBeGreaterThan(headlineIdx);
    expect(spendIdx).toBeGreaterThan(adoptionIdx);
    expect(attentionIdx).toBeGreaterThan(spendIdx);
    expect(html).not.toContain('<table');
    // Fresh install empty state renders approved empty headline and Build a value suite CTA
    expect(html).toContain('No measured engineering outcome yet.');
    expect(html).toContain('Build a value suite');
    expect(html).not.toContain('Create benchmark');
    expect(html).not.toContain('Ops overview');
  });

  it('O-0: renders Better (not Safe) from card_better="true", parses reason-string card_costs_more via gateVerdict(), and uses valid_trials over raw trial_count', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'ci_runs_change_id' }])
    );
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-01T10:00:00Z',
          workflow: 'cap-deploy',
          target: 'evals',
          conclusion: 'success',
          plan_add: 1,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: 'abc1234',
          url: null,
          change_id: 'chg-better-1',
          verdict_id: 'job-better-1',
          note: 'Model swap',
          gate_run_id: 'job-better-1',
          suite: 'suites/bug-fixes.yaml',
          verdict: 'improvement',
          pass_at_1: 0.84,
          baseline_pass_at_1: 0.58,
          delta: 0.26,
          est_list_cost_per_success: 0.18,
          gated_at: '2026-12-01T09:00:00Z',
          valid_trials: 24,
          tasks: 8,
          suite_role: 'value',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'no rise in input tokens per trial',
          pre_sessions: 10,
          pre_active_devs: 4,
          post_sessions: 14,
          post_active_devs: 5,
        },
      ])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/bug-fixes.yaml',
          suite_slug: 'bug-fixes',
          suite_digest: 'sha-bf',
          run_id: 'job-better-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.84,
          baseline_pass_at_1: 0.58,
          delta: 0.26,
          est_list_cost_per_success: 0.18,
          gated_at: '2026-12-01T09:00:00Z',
          valid_trials: 24,
          tasks: 8,
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'costs more: input tokens up 42% per trial',
          p50_sec: 130,
          p95_sec: 210,
          trial_count: 27,
        },
        {
          suite: 'suites/sql-migrations.yaml',
          suite_slug: 'sql-migrations',
          suite_digest: 'sha-sql',
          run_id: 'job-safe-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.78,
          delta: 0.02,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T08:00:00Z',
          valid_trials: 18,
          tasks: 6,
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'no rise in input tokens per trial',
          p50_sec: 95,
          p95_sec: 150,
          trial_count: 20,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // 1. card_verdict='safe' + card_better='true' renders "Better" as the primary hero headline
    expect(html).toContain('Better');
    // 2. H2: second suite (sql-migrations) appears ONLY in the right-side bars, never as a second stacked headline
    expect(html).toContain('data-testid="value-headline-row-bug-fixes"');
    expect(html).not.toContain('data-testid="value-headline-row-sql-migrations"');
    const barsHtml = html.slice(
      html.indexOf('data-testid="home-work-type-bars"'),
      html.indexOf('data-testid="home-adoption-section"')
    );
    expect(barsHtml).toContain('sql-migrations.yaml');
    expect(barsHtml).toContain('80%');
    // 3. Reason string "input tokens up 42% per trial" shows Costs more badge once in headline,
    //    while "no rise in input tokens per trial" does NOT
    const headlineHtml = html.slice(
      html.indexOf('data-testid="value-headline-card"'),
      html.indexOf('data-testid="home-adoption-section"')
    );
    expect(headlineHtml.match(/Costs more/g) ?? []).toHaveLength(1);
    // 4. Gate valid_trials (24) takes precedence over raw harbor_trials count (27)
    expect(html).toContain('measured on 24 trials');
    expect(html).not.toContain('measured on 27 trials');

    // 5. O-1 Headline renders Better with "improved", exact cost/time labels, and linked change
    expect(html).toContain('Engineering value');
    expect(html).toContain('agents improved from 58% to 84% (+26 pts), measured on 24 trials across 8 tasks.');
    expect(html).toContain('Est. list cost per solved task: $0.18');
    expect(html).toContain('Median agent time per task: 2m 10s');
    expect(html).toContain('Linked to change chg-better-1');

    // 6. Single-suite Safe (no worse) fixture still renders verbatim co-owner wording + unknown cost
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/sql-migrations.yaml',
          suite_slug: 'sql-migrations',
          suite_digest: 'sha-sql',
          run_id: 'job-safe-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.78,
          delta: 0.02,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T08:00:00Z',
          valid_trials: 18,
          tasks: 6,
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'no rise in input tokens per trial',
          p50_sec: 95,
          p95_sec: 150,
          trial_count: 20,
        },
      ])
    );
    const safeHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(safeHtml).toContain('measured on 18 trials');
    expect(safeHtml).not.toContain('measured on 20 trials');
    expect(safeHtml).toContain(
      'the pass rate was 80% against 78% before (+2 pts), measured on 18 trials across 6 tasks. That&#x27;s within the margin, so it isn&#x27;t a proven gain yet. Verdict: Safe (no worse).'
    );
    expect(safeHtml).toContain('Est. list cost per solved task: unknown');
  });

  it('O-4b: drops weighted pass@1 and prints verdict numbers when bases disagree on Change-then-effect and By-work-type (both real fixtures), while keeping agreeing rows', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'ci_runs_change_id' }])
    );
    queryState.set('home_adoption_7d', ok([]));
    queryState.set('value_session_outcomes', ok([]));
    queryState.set('session_failure_clusters', ok([]));
    queryState.set('eval_run_metrics', ok([]));
    queryState.set('value_work_type_chips', ok([]));

    queryState.set(
      'value_change_effects',
      ok([
        // Repaired S10 row (0.7500 / 0.7167 / +0.040): 75.0 - 71.7 = +3.3 != +4.0
        {
          recorded_at: '2026-12-03T00:40:00Z',
          workflow: 'cap-deploy',
          target: 'bundles',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: 'aaaaaaa1111111',
          url: null,
          change_id: 'chg-s10-repaired',
          verdict_id: 'job-1048432619638479',
          note: 'Opus 5.5 switch',
          gate_run_id: 'job-1048432619638479',
          suite: 'suites/calibrated.yaml',
          verdict: 'no_detectable_change',
          pass_at_1: 0.75,
          baseline_pass_at_1: 0.7167,
          delta: 0.04,
          est_list_cost_per_success: 0.42,
          gated_at: '2026-12-03T00:35:00Z',
          valid_trials: 18,
          tasks: 6,
          suite_role: 'value',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'no rise in input tokens per trial',
          pass_at_1_basis: 'weighted_legacy',
          pre_sessions: 4,
          pre_active_devs: 1,
          post_sessions: 5,
          post_active_devs: 1,
        },
        // Broken-run row (0.7167 / 0.7167 / +0.020): 71.7 - 71.7 = 0 != +2.0
        {
          recorded_at: '2026-12-03T00:14:00Z',
          workflow: 'cap-deploy',
          target: 'bundles',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: 'bbbbbbb2222222',
          url: null,
          change_id: 'chg-broken-row',
          verdict_id: 'job-broken-opus',
          note: 'Broken Opus run',
          gate_run_id: 'job-broken-opus',
          suite: 'suites/calibrated.yaml',
          verdict: 'broken',
          pass_at_1: 0.7167,
          baseline_pass_at_1: 0.7167,
          delta: 0.02,
          est_list_cost_per_success: 0.41,
          gated_at: '2026-12-03T00:14:00Z',
          valid_trials: 18,
          tasks: 6,
          suite_role: 'value',
          card_verdict: 'broken',
          card_better: 'false',
          card_costs_more: null,
          pass_at_1_basis: 'weighted_legacy',
          pre_sessions: 4,
          pre_active_devs: 1,
          post_sessions: 4,
          post_active_devs: 1,
        },
        // Agreeing row (0.84 / 0.76 / +0.08): bases agree -> keep pass@1 84.0% (+8.0 pts)
        {
          recorded_at: '2026-12-01T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'bundles',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: 'ccccccc3333333',
          url: null,
          change_id: 'chg-agreeing',
          verdict_id: 'job-agree',
          note: 'Agreeing run',
          gate_run_id: 'job-agree',
          suite: 'suites/agree.yaml',
          verdict: 'improvement',
          pass_at_1: 0.84,
          baseline_pass_at_1: 0.76,
          delta: 0.08,
          est_list_cost_per_success: 0.25,
          gated_at: '2026-12-01T11:00:00Z',
          valid_trials: 20,
          tasks: 5,
          suite_role: 'value',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          pre_sessions: 3,
          pre_active_devs: 1,
          post_sessions: 4,
          post_active_devs: 1,
        },
      ])
    );

    queryState.set(
      'value_work_types',
      ok([
        // Repaired S10 row with CI [-0.073, +0.153], MDE 0.155
        {
          suite: 'suites/s10-repaired.yaml',
          suite_slug: 's10-repaired',
          suite_digest: 'sha-s10',
          run_id: 'job-1048432619638479',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 0.75,
          baseline_pass_at_1: 0.7167,
          delta: 0.04,
          ci_low: -0.073,
          ci_high: 0.153,
          mde: 0.155,
          est_list_cost_per_success: 0.42,
          gated_at: '2026-12-03T00:35:00Z',
          valid_trials: 18,
          tasks: 6,
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: null,
          pass_at_1_basis: 'weighted_legacy',
          p50_sec: 80,
          p95_sec: 140,
          trial_count: 18,
        },
        // Broken-run row with CI [-0.105, +0.145], MDE 0.172
        {
          suite: 'suites/broken-opus.yaml',
          suite_slug: 'broken-opus',
          suite_digest: 'sha-broken',
          run_id: 'job-broken-opus',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'broken',
          pass_at_1: 0.7167,
          baseline_pass_at_1: 0.7167,
          delta: 0.02,
          ci_low: -0.105,
          ci_high: 0.145,
          mde: 0.172,
          est_list_cost_per_success: 0.41,
          gated_at: '2026-12-03T00:14:00Z',
          valid_trials: 18,
          tasks: 6,
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'broken',
          card_better: 'false',
          card_costs_more: null,
          pass_at_1_basis: 'weighted_legacy',
          p50_sec: 85,
          p95_sec: 150,
          trial_count: 18,
        },
        // Agreeing suite card (0.84 / 0.76 / +0.08)
        {
          suite: 'suites/agree.yaml',
          suite_slug: 'agree',
          suite_digest: 'sha-agree',
          run_id: 'job-agree',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.84,
          baseline_pass_at_1: 0.76,
          delta: 0.08,
          ci_low: 0.01,
          ci_high: 0.15,
          mde: 0.07,
          est_list_cost_per_success: 0.25,
          gated_at: '2026-12-01T11:00:00Z',
          valid_trials: 20,
          tasks: 5,
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 60,
          p95_sec: 110,
          trial_count: 20,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    const workTypeBarsHtml = html.slice(
      html.indexOf('data-testid="home-work-type-bars"'),
      html.indexOf('data-testid="home-adoption-section"')
    );
    // Pre-switch weighted_legacy rows show unweighted delta/CI/MDE and explicitly label stored pass@1 as work-type weighted (older gate)
    expect(workTypeBarsHtml).toContain('work-type weighted (older gate)');
    expect(workTypeBarsHtml).toContain('+4.0 pts');
    expect(workTypeBarsHtml).toContain('95% interval -7.3 pts to +15.3 pts');
    expect(workTypeBarsHtml).toContain('smallest detectable ±15.5 pts');
    expect(workTypeBarsHtml).toContain('+2.0 pts');
    expect(workTypeBarsHtml).toContain('95% interval -10.5 pts to +14.5 pts');
    expect(workTypeBarsHtml).toContain('smallest detectable ±17.2 pts');
    // Post-switch unweighted suite preserves 84% cleanly
    expect(workTypeBarsHtml).toContain('84%');
  });

  it('E10: Value page reads value suites only (excludes guard, diagnostic, targeted, unlabelled across Headline, Panel a, Panel b, Panel e), displays n & cost, and shows on_change caveat', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'ci_runs_change_id' }])
    );
    queryState.set('value_non_value_counts', ok([{ unlabelled_runs: 11, guard_or_diagnostic_runs: 6 }]));
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-03T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'chg-value-1',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: '1111111aaaaaaa',
          url: null,
          change_id: 'chg-value-1',
          verdict_id: 'job-value-1',
          note: 'Value change',
          gate_run_id: 'job-value-1',
          suite: 'suites/prod-value.yaml',
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.7,
          delta: 0.15,
          est_list_cost_per_success: null,
          gated_at: '2026-12-03T11:30:00Z',
          valid_trials: 80,
          tasks: 16,
          suite_role: 'value',
          sample_seed: 'seed-test',
          launch_mode: 'on_change',
          card_cross_time_caveat: 'true',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          pre_sessions: 10,
          pre_active_devs: 3,
          post_sessions: 12,
          post_active_devs: 4,
        },
        {
          recorded_at: '2026-12-03T10:00:00Z',
          workflow: 'cap-deploy',
          target: 'chg-diag-1',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: '2222222bbbbbbb',
          url: null,
          change_id: 'chg-diag-1',
          verdict_id: 'job-diag-1',
          note: 'Diagnostic-only change',
          gate_run_id: 'job-diag-1',
          suite: 'suites/skill-diag.yaml',
          verdict: 'improvement',
          pass_at_1: 0.95,
          baseline_pass_at_1: 0.1,
          delta: 0.85,
          est_list_cost_per_success: 0.12,
          gated_at: '2026-12-03T09:30:00Z',
          valid_trials: 25,
          tasks: 5,
          suite_role: 'diagnostic',
          launch_mode: 'measure_first',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          pre_sessions: 5,
          pre_active_devs: 2,
          post_sessions: 6,
          post_active_devs: 2,
        },
      ])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/prod-value.yaml',
          suite_slug: 'prod-value',
          suite_digest: 'sha-val',
          run_id: 'job-value-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.7,
          delta: 0.15,
          est_list_cost_per_success: null,
          gated_at: '2026-12-03T11:30:00Z',
          valid_trials: 80,
          tasks: 16,
          suite_role: 'value',
          launch_mode: 'on_change',
          card_cross_time_caveat: 'true',
          sample_seed: '42',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 90,
          p95_sec: 180,
          trial_count: 80,
        },
        {
          suite: 'suites/guard-anchors.yaml',
          suite_slug: 'guard-anchors',
          suite_digest: 'sha-guard',
          run_id: 'job-guard-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 1.0,
          baseline_pass_at_1: 1.0,
          delta: 0,
          est_list_cost_per_success: 0.05,
          gated_at: '2026-12-03T11:30:00Z',
          valid_trials: 40,
          tasks: 8,
          suite_role: 'guard',
          launch_mode: 'measure_first',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: null,
          p50_sec: 30,
          p95_sec: 60,
          trial_count: 40,
        },
        {
          suite: 'suites/skill-diag.yaml',
          suite_slug: 'skill-diag',
          suite_digest: 'sha-diag',
          run_id: 'job-diag-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.95,
          baseline_pass_at_1: 0.1,
          delta: 0.85,
          est_list_cost_per_success: 0.12,
          gated_at: '2026-12-03T09:30:00Z',
          valid_trials: 25,
          tasks: 5,
          suite_role: 'diagnostic',
          launch_mode: 'measure_first',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 50,
          p95_sec: 90,
          trial_count: 25,
        },
        {
          suite: 'suites/legacy-unlabelled.yaml',
          suite_slug: 'legacy-unlabelled',
          suite_digest: 'sha-leg',
          run_id: 'job-leg-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.5,
          delta: 0.4,
          est_list_cost_per_success: 0.2,
          gated_at: '2026-12-03T08:00:00Z',
          valid_trials: 20,
          tasks: 4,
          suite_role: null,
          launch_mode: null,
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 40,
          p95_sec: 80,
          trial_count: 20,
        },
      ])
    );
    queryState.set(
      'eval_run_metrics',
      ok([
        { run_id: 'job-value-1', metric_name: 'value_metric_ok', avg_score: 0.88, trial_count: 80 },
        { run_id: 'job-diag-1', metric_name: 'diag_only_metric', avg_score: 0.99, trial_count: 25 },
        { run_id: 'job-guard-1', metric_name: 'guard_only_metric', avg_score: 1.0, trial_count: 40 },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // Non-value suites MUST NOT appear in Headline, Panel (b), or Panel (e)
    expect(html).not.toContain('guard-anchors.yaml');
    expect(html).not.toContain('skill-diag.yaml');
    expect(html).not.toContain('legacy-unlabelled.yaml');
    expect(html).not.toContain('diag_only_metric');
    expect(html).not.toContain('guard_only_metric');

    // Value suite renders across Hero, Work-type bars, and Your metrics with explicit n, cost=unknown (never $0), seed note (F3), and cross-time caveat
    expect(html).toContain('prod-value.yaml');
    expect(html).toContain('value_metric_ok');
    expect(html).toContain('n=16 tasks (80 trials)');
    expect(html).toContain('measured on 80 trials');
    expect(html).toContain('random sample of your sessions (seed 42)');
    expect(html).toContain('Est. list cost per solved task: unknown');
    expect(html).not.toContain('$0.00');
    expect(html).toContain(
      'Cross-time comparison against stored baseline; unbiased value claims require a same-window Measure it first launch.'
    );
    // F1 + F3: populated headline also shows the query-sourced non-value counts line (all time) and never overclaims random sampling
    expect(html).toContain('Only suites labelled value appear here.');
    expect(html).not.toContain('Only random-sampled value suites appear');
    expect(html).toContain('11 earlier eval runs and 6 guard or diagnostic runs (all time) are on the Evals page');
    // Diagnostic-only linked change is NOT treated as a causal value measurement (appears as 1 unmeasured change in Needs attention)
    expect(html).toContain('1 change shipped without a measurement');
    expect(html).not.toContain('95%');
  });

  it('E10 F1 + F3: empty state reads real counts from value_non_value_counts query (both zero and both nonzero), links single CTA to /evals, and omits random-sample claim without seed', () => {
    // Case 1: Production shape — value_work_types returns [] (filtered in SQL), while value_non_value_counts reports 14 earlier & 5 guard/diagnostic runs.
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set('value_work_types', ok([]));
    queryState.set('value_non_value_counts', ok([{ unlabelled_runs: 14, guard_or_diagnostic_runs: 5 }]));

    const htmlNonZero = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(htmlNonZero).toContain(
      'No value suite has run yet, so this page makes no value claim. 14 earlier eval runs and 5 guard or diagnostic runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren&#x27;t a random sample of your work.'
    );
    expect(htmlNonZero).toContain('Only suites labelled value appear on this page.');
    expect(htmlNonZero).not.toContain('Only random-sampled value suites appear');
    // Single primary button in ValueHeadlineCard empty state: "Build a value suite" -> /evals?view=benchmarks&runbook=value-suite
    expect(htmlNonZero).toContain('Build a value suite');
    expect(htmlNonZero).toMatch(
      /data-testid="value-headline-build-value-suite"[^>]*href="\/evals\?view=benchmarks(&amp;|&)runbook=value-suite"/
    );
    expect(htmlNonZero.match(/data-testid="value-headline-build-value-suite"/g)).toHaveLength(1);

    // Case 2: Both counts zero (fresh install with empty harbor_gate_results)
    queryState.set(
      'value_non_value_counts',
      ok([{ unlabelled_runs: 0, guard_or_diagnostic_runs: 0, other_role_runs: 0 }])
    );
    const htmlZero = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(htmlZero).toContain(
      'No value suite has run yet, so this page makes no value claim. 0 earlier eval runs and 0 guard or diagnostic runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren&#x27;t a random sample of your work.'
    );

    // Case 2b: Unknown role outside value/guard/diagnostic/targeted is counted in other_role_runs
    queryState.set(
      'value_non_value_counts',
      ok([{ unlabelled_runs: 2, guard_or_diagnostic_runs: 3, other_role_runs: 1 }])
    );
    const htmlOtherRole = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(htmlOtherRole).toContain(
      'No value suite has run yet, so this page makes no value claim. 2 earlier eval runs, 3 guard or diagnostic runs, and 1 other-role runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren&#x27;t a random sample of your work.'
    );

    // Case 3 (WP0.2): Value row WITHOUT sample_seed must NOT count as a value suite in Home/headline;
    // it shows under "not a value suite yet: no recorded sample" with a link to how to build one.
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/handpicked.yaml',
          suite_slug: 'handpicked',
          suite_digest: 'sha-hp',
          run_id: 'job-hp-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.7,
          delta: 0.15,
          est_list_cost_per_success: 0.3,
          gated_at: '2026-12-03T11:30:00Z',
          valid_trials: 40,
          tasks: 8,
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          sample_seed: null,
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 45,
          p95_sec: 90,
          trial_count: 40,
        },
      ])
    );
    const htmlNoSeed = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(htmlNoSeed).toContain('data-headline-state="empty"');
    expect(htmlNoSeed).toContain('Not a value suite yet: no recorded sample');
    expect(htmlNoSeed).toContain('handpicked.yaml');
    expect(htmlNoSeed).toContain('href="/evals?view=benchmarks&amp;runbook=value-suite"');
    expect(htmlNoSeed).not.toContain('data-testid="value-headline-row-handpicked"');
    expect(htmlNoSeed).not.toContain('random sample of your sessions (seed');
    expect(htmlNoSeed).not.toContain('Cross-time comparison against stored baseline');
  });

  it('22:09Z OBO isolation: renders Value page cleanly when cap_obs.app_actions_v1 is unreadable (Value queries never read app_actions_v1)', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set('partial_group_launches', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'PERMISSION_DENIED: User does not have SELECT on cap_obs.app_actions_v1',
    });
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/prod-value.yaml',
          suite_slug: 'prod-value',
          suite_digest: 'sha-val',
          run_id: 'job-val-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.75,
          delta: 0.15,
          est_list_cost_per_success: 0.25,
          gated_at: '2026-12-03T12:00:00Z',
          valid_trials: 40,
          tasks: 20,
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          sample_seed: 'seed-42',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 30,
          p95_sec: 60,
          trial_count: 40,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(html).toContain('prod-value.yaml');
    expect(html).not.toContain('PERMISSION_DENIED');
    expect(autoStartCalls.has('partial_group_launches')).toBe(false);
  });

  it('D5: computes Model mix (7d) shares, human sessions, and 24h gateway success rate when SQL JSON_ARRAY BIGINTs arrive as strings', () => {
    // Databricks Statement Execution API (format: "JSON_ARRAY" in @databricks/appkit defaults.js)
    // returns BIGINT columns (sum(requests), sum(sessions), sum(succeeded)) as strings at runtime.
    queryState.set(
      'service_usage_7d',
      ok([
        { service_name: 'system.ai.model-a', requests: '15889', list_cost: '34.26', currency_code: 'USD' },
        { service_name: 'system.ai.model-b', requests: '10698', list_cost: '1875.52', currency_code: 'USD' },
        { service_name: 'coding_default', requests: '7593', list_cost: '820.94', currency_code: 'USD' },
        { service_name: 'system.ai.model-c', requests: '6356', list_cost: '498.46', currency_code: 'USD' },
        { service_name: 'system.ai.model-d', requests: '5216', list_cost: '218.96', currency_code: 'USD' },
        { service_name: 'system.ai.model-e', requests: '2627', list_cost: '686.62', currency_code: 'USD' },
      ])
    );
    queryState.set(
      'sessions_7d',
      ok([
        { requester_type: 'USER', sessions: '3000' },
        { requester_type: 'USER', sessions: '1622' },
      ])
    );
    queryState.set(
      'gateway_24h',
      ok([
        { requests: '5000', succeeded: '4750' },
        { requests: '3767', succeeded: '3579' },
      ])
    );
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          active_devs_7d: '1',
          requests_7d: '48379',
          cost_per_active_dev_day: '677.44',
          unpriced_cost_rows_7d: '0',
          priced_dev_days_7d: '1',
          active_dev_days_7d: '1',
        },
        { kind: 'total_30d', sessions_30d: '14' },
        { kind: 'component', component: 'MCP (any server)', sessions_30d: '8' },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // Multi-row string sums must add numerically, not concatenate ("030001622")
    expect(html).toContain('>4,622<');
    expect(html).toContain('Last 24 hours, 8,767 requests');
    expect(html).toContain('>95%<');
    // Spend card sums string list_cost numerically across services
    expect(html).toContain('$1,875.52');
    expect(html).not.toContain('$0.00');
  });

  it('D5b: keeps null, empty-string, and non-numeric cost cells as "Unknown" (never $0.00)', () => {
    queryState.set(
      'service_usage_7d',
      ok([
        { service_name: 'system.ai.unpriced-null', requests: '100', list_cost: null, currency_code: null },
        { service_name: 'system.ai.unpriced-empty', requests: '100', list_cost: '', currency_code: null },
        { service_name: 'system.ai.unpriced-bad', requests: '100', list_cost: 'N/A', currency_code: null },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain('>Unknown<');
    expect(html).toContain('No priced cost rows in the last 7 days');
    expect(html).not.toContain('$0.00');
  });

  it('Step 4 Home: surfaces unmeasured changes in Needs attention (at page level) and shows "First run" for single-run named metrics', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'ci_runs_change_id' }, { table_name: 'harbor_gate_results' }])
    );
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-03T10:00:00Z',
          workflow: 'cap-deploy',
          target: 'prod',
          change_id: 'chg-empty-1',
          commit_sha: '1111111',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          note: null,
          verdict_id: null,
          gate_run_id: null,
          verdict: null,
          card_verdict: null,
          card_better: null,
          card_costs_more: null,
          suite_role: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: null,
          valid_trials: null,
          tasks: null,
          pre_sessions: 0,
          pre_active_devs: 0,
          post_sessions: 0,
          post_active_devs: 0,
        },
        {
          recorded_at: '2026-12-02T10:00:00Z',
          workflow: 'cap-deploy',
          target: 'prod',
          change_id: 'chg-empty-2',
          commit_sha: '2222222',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          note: null,
          verdict_id: null,
          gate_run_id: null,
          verdict: null,
          card_verdict: null,
          card_better: null,
          card_costs_more: null,
          suite_role: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: null,
          valid_trials: null,
          tasks: null,
          pre_sessions: 0,
          pre_active_devs: 0,
          post_sessions: 0,
          post_active_devs: 0,
        },
      ])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/core.yaml',
          suite_slug: 'core',
          suite_digest: 'sha-1',
          run_id: 'job-first',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'no_baseline',
          pass_at_1: 0.8,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: 0.42,
          gated_at: '2026-12-03T10:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-test',
          card_verdict: 'no_baseline',
          card_costs_more: 'false',
          p50_sec: 40,
          p95_sec: 80,
          trial_count: 10,
        },
      ])
    );
    queryState.set(
      'eval_run_metrics',
      ok([{ run_id: 'job-first', metric_name: 'schema_ok', avg_score: 0.8, trial_count: 10 }])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).not.toContain('<table');
    expect(html).toContain('2 changes shipped without a measurement');
    expect(html).toContain('href="/changes?view=change-sets#change-then-effect"');
    // Single-run named metric prints "First run" instead of "—" (4c Step 4 item)
    const metricsHtml = html.slice(html.indexOf('data-testid="home-your-metrics"'));
    expect(metricsHtml).toContain('First run');
    expect(metricsHtml).not.toContain('>—<');
  });

  it('repro control: sums real JSON_ARRAY string wire rows from sessions_7d to 14 (excluding SERVICE_PRINCIPAL rows)', () => {
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          active_devs_7d: '1',
          requests_7d: '48379',
          cost_per_active_dev_day: '677.44',
          unpriced_cost_rows_7d: '0',
          priced_dev_days_7d: '1',
          active_dev_days_7d: '1',
        },
        { kind: 'total_30d', sessions_30d: '14' },
        { kind: 'component', component: 'MCP (any server)', sessions_30d: '8' },
      ])
    );
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '7593', list_cost: '820.94' }]));
    queryState.set('gateway_24h', ok([{ requests: '8273', succeeded: '7859' }]));
    queryState.set(
      'sessions_7d',
      ok([
        {
          session_date: '2026-12-03',
          requester_type: 'SERVICE_PRINCIPAL',
          sessions: '181',
          looped: '0',
          touched_credentials: '0',
          tool_errors: '77',
          model_errors: '0',
        },
        {
          session_date: '2026-12-02',
          requester_type: 'SERVICE_PRINCIPAL',
          sessions: '150',
          looped: '0',
          touched_credentials: '0',
          tool_errors: '62',
          model_errors: '0',
        },
        {
          session_date: '2026-12-02',
          requester_type: 'USER',
          sessions: '4',
          looped: '0',
          touched_credentials: '0',
          tool_errors: '0',
          model_errors: '0',
        },
        {
          session_date: '2026-12-01',
          requester_type: 'USER',
          sessions: '6',
          looped: '1',
          touched_credentials: '0',
          tool_errors: '22',
          model_errors: '3',
        },
        {
          session_date: '2026-11-30',
          requester_type: 'USER',
          sessions: '2',
          looped: '0',
          touched_credentials: '1',
          tool_errors: '2',
          model_errors: '0',
        },
        {
          session_date: '2026-11-29',
          requester_type: 'USER',
          sessions: '2',
          looped: '1',
          touched_credentials: '1',
          tool_errors: '64',
          model_errors: '7',
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // 4 + 6 + 2 + 2 = 14 human sessions (excluding SERVICE_PRINCIPAL rows); 28px headline stat
    expect(html).toContain('text-[28px]');
    expect(html).toContain('1 of 3 steps done');
    expect(html).toContain('14 in the last 7 days');
    expect(html).toMatch(/Sessions[\s\S]*?>14</);
    expect(html).toContain('$677.44');
    expect(html).not.toContain('4,622');
    expect(html).not.toContain('0 sessions');
    // Flagged USER sessions surface in Needs attention
    expect(html).toContain('Agents touched credentials in 2 sessions');
  });

  it.each([null, 'Trace view failed'])(
    'uses Gateway IDs only as a provisional count when traces are missing (%s)',
    (error) => {
      queryState.set(
        'home_adoption_7d',
        ok([
          {
            kind: 'summary',
            active_devs_7d: '4',
            active_dev_days_7d: '7',
            priced_dev_days_7d: '6',
            cost_per_active_dev_day: '8.25',
          },
          { kind: 'harness_reporting', component: 'silent', requests_7d: '11', null_session_requests_7d: '11' },
        ])
      );
      const revalidate = vi.fn();
      queryState.set('sessions_7d', { ...ok([]), data: error ? null : [], error, revalidate });
      queryState.set(
        'fleet_sessions_fast',
        ok([
          { requester_type: 'USER', sessions: '10' },
          { requester_type: 'USER', sessions: '3' },
          { requester_type: 'SERVICE_PRINCIPAL', sessions: '41' },
        ])
      );
      const html = renderToStaticMarkup(
        <MemoryRouter>
          <ValuePage />
        </MemoryRouter>
      );
      expect(autoStartCalls.has('value_adoption_7d')).toBe(false);
      expect(autoStartCalls.get('sessions_7d')).toHaveLength(1);
      expect(autoStartCalls.get('fleet_sessions_fast')).toEqual([true]);
      expect(SWR_ALLOWED_QUERY_KEYS.has('home_adoption_7d')).toBe(true);
      const stat = html.slice(html.indexOf('home-stat-sessions'), html.indexOf('home-stat-spend-per-dev-day'));
      expect(stat).toContain('>13<');
      expect(stat).toContain('Provisional count from Gateway session IDs');
      expect(stat).toContain('Trace checks unavailable');
      expect(stat).toContain('Partial coverage because silent');
      expect(html).toContain('$8.25');
      expect(html).toContain('some developer-days unpriced');
      expect(html).toContain('Setup progress unavailable');
      expect(html).not.toContain('Nothing needs you right now.');
      expect(revalidate).not.toHaveBeenCalled();
      retryActions.get(error ? 'Retry traces' : 'Retry')?.();
      expect(revalidate).toHaveBeenCalledTimes(1);
      if (error) {
        expect(html).toContain('Retry traces');
        expect(html).toMatch(/<details data-testid="home-error-details"[^>]*>[^]*Trace view failed[^]*<\/details>/);
      }
    }
  );

  it.each([null, 'Timeout', 'PERMISSION_DENIED'])(
    'never resurrects hidden trace counts from browser storage (%s)',
    (error) => {
      vi.stubGlobal('sessionStorage', new MemoryStorage());
      try {
        writeSwrCache({
          catalog: 'test_cat',
          user: 'admin@example.com',
          queryKey: 'sessions_7d',
          params: scopedSwrParams(kit, { catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
          data: [{ requester_type: 'USER', sessions: '32', touched_credentials: '1' }],
          now: Date.now() - 180000,
        });
        queryState.set('sessions_7d', { ...ok([]), data: error ? null : [], error });
        queryState.set('fleet_sessions_fast', ok([{ requester_type: 'USER', sessions: '9' }]));
        const html = renderToStaticMarkup(
          <MemoryRouter>
            <ValuePage />
          </MemoryRouter>
        );
        expect(autoStartCalls.get('fleet_sessions_fast')).toEqual([true]);
        expect(html).toContain('Provisional count');
        expect(html).toContain('>9<');
        expect(html).not.toContain('>32<');
        expect(html).not.toContain('Agents touched credentials');
        expect(html).toContain('Setup progress unavailable');
        expect(html).not.toContain('Nothing needs you right now.');
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('keeps unrelated failures and both session diagnostics visible without fabricating counts', () => {
    queryState.set('home_adoption_7d', ok([]));
    queryState.set('sessions_7d', { ...ok([]), data: null, error: 'Trace failed' });
    queryState.set('fleet_sessions_fast', { ...ok([]), data: null, error: 'Gateway IDs failed' });
    queryState.set('gateway_24h', { ...ok([]), data: null, error: 'Gateway activity failed' });
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '12' }]));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const strip = html.slice(html.indexOf('home-stat-active-devs'), html.indexOf('home-stat-gateway-success'));
    expect(strip.match(/>Unknown</g)).toHaveLength(3);
    expect(strip).not.toContain('>0<');
    for (const failure of ['Trace failed', 'Gateway IDs failed', 'Gateway activity failed'])
      expect(html).toContain(failure);
    expect(html).toContain('Show technical details');
    expect(html).not.toContain('Provisional count');
  });

  it('keeps gateway usage and spend when session evidence is missing', () => {
    queryState.set(
      'home_adoption_7d',
      ok([
        { kind: 'summary', active_devs_7d: '4', requests_7d: '250', cost_per_active_dev_day: '18.50' },
        { kind: 'total_30d', sessions_30d: '0' },
        { kind: 'component', component: 'MCP (any server)', sessions_30d: '0' },
      ])
    );
    queryState.set('gateway_24h', ok([{ requests: '250', succeeded: '245' }]));
    queryState.set('sessions_7d', ok([]));

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const stat = html.slice(html.indexOf('home-stat-sessions'), html.indexOf('home-stat-spend-per-dev-day'));
    expect(stat).toContain('>Unknown<');
    expect(stat).toContain('Session trace data unavailable');
    expect(stat).not.toContain('>0<');
    expect(html).toContain('Sessions unavailable');
    expect(html).not.toContain('No sessions recorded yet');
    expect(html).not.toContain('0 of 3 steps done');
    expect(html).not.toContain('Nothing needs you right now.');
    expect(html).toContain('sessions (trace data unavailable)');
    expect(html.slice(html.indexOf('attention-unchecked'))).toContain('Retry');
    expect(html).not.toContain('as of 5m ago');
    expect(html).not.toContain('Agents looped');
    expect(html).not.toContain('sessions flagged in review');
    expect(html).toContain('>4<');
    expect(html).toContain('$18.50');
    expect(html).toContain('250 requests');
    expect(html).not.toContain('home-error-banner');
  });

  it('shows gateway activity before any completed developer-days or session traces are available', () => {
    queryState.set('gateway_24h', ok([{ requests: '17', succeeded: '16' }]));
    queryState.set('home_adoption_7d', ok([{ kind: 'summary', active_devs_7d: '0', requests_7d: '0' }]));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(html).toContain('17 requests');
    expect(html).toContain('Session trace data unavailable');
    expect(html).not.toContain('value-empty-adoption');
  });

  it('keeps a measured zero for human sessions when traces cover only service principals', () => {
    queryState.set('sessions_7d', ok([{ requester_type: 'SERVICE_PRINCIPAL', sessions: '3' }]));
    queryState.set('home_adoption_7d', ok([{ kind: 'summary', active_devs_7d: '1', requests_7d: '10' }]));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const stat = html.slice(html.indexOf('home-stat-sessions'), html.indexOf('home-stat-spend-per-dev-day'));
    expect(stat).toContain('>0<');
    expect(autoStartCalls.get('fleet_sessions_fast')).toEqual([false]);
    expect(html).toContain('0 of 3 steps done');
    expect(html).toContain('Nothing needs you right now.');
  });

  function mountHome() {
    vi.useFakeTimers();
    const dom = installTestDom();
    const page = () => (
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const app = mountReact(page(), dom.container);
    onTestFinished(() => {
      app.unmount();
      dom.cleanup();
      vi.useRealTimers();
    });
    function stats(root = dom.container): string[] {
      const state = root.getAttribute('data-stat-state');
      return state
        ? [state]
        : root.childNodes.flatMap((child) => (child.nodeType === 1 ? stats(child as typeof root) : []));
    }
    return {
      stats,
      text: () => dom.container.textContent,
      update: () => app.rerender(page()),
      advance: (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms);
        }),
    };
  }

  it('reveals staggered gateway, adoption and session results together, then respects refresh and access changes', () => {
    const cold = { ...ok([]), data: null, loading: true };
    queryState.set('gateway_24h', cold);
    queryState.set('home_adoption_7d', cold);
    queryState.set('sessions_7d', cold);
    const home = mountHome();
    const waiting = ['loading', 'loading', 'loading', 'loading'];
    expect(home.stats()).toEqual(waiting);
    expect(home.text()).toContain('Awaiting first rollup');
    queryState.set('gateway_24h', ok([{ requests: 100, succeeded: 97 }]));
    home.update();
    expect(home.stats()).toEqual(waiting);
    const summary = ok([{ kind: 'summary', active_devs_7d: 23, cost_per_active_dev_day: 4.75 }]);
    queryState.set('home_adoption_7d', { ...summary, isStale: true, refreshing: true, asOf: 'as of 4m ago' });
    queryState.set('sessions_7d', { ...cold, warming: true });
    home.advance(2500);
    home.update();
    expect(home.stats()).toEqual(waiting);
    expect(home.text()).toContain('Warming the SQL warehouse…');
    expect(home.text()).not.toMatch(/97%|\$4.75/);
    const sessions = ok([{ requester_type: 'USER', sessions: 312 }]);
    queryState.set('sessions_7d', sessions);
    home.update();
    expect(home.stats()).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(home.text()).toMatch(/Active developers23.*Sessions312.*\$4.75.*97%/);
    queryState.set('sessions_7d', { ...sessions, isStale: true, refreshing: true, asOf: 'as of 1m ago' });
    home.update();
    expect(home.text()).toMatch(/as of 1m ago312.*Showing cached sessions/);
    const revalidate = vi.fn();
    queryState.set('sessions_7d', { ...sessions, error: 'PERMISSION_DENIED', revalidate });
    home.update();
    expect(home.stats()).toEqual(['ready', 'unknown', 'ready', 'ready']);
    expect(home.text()).not.toContain('312');
    retryActions.get('Retry traces')?.();
    expect(revalidate).toHaveBeenCalledOnce();
    queryState.set('sessions_7d', sessions);
    home.update();
    expect(home.text()).toContain('Sessions312');
    queryState.set('gateway_24h', { ...ok([{ requests: 100, succeeded: 97 }]), error: 'HTTP 403' });
    home.update();
    expect(home.stats()).toEqual(['ready', 'ready', 'ready', 'unknown']);
    expect(home.text()).not.toContain('97%');
  });

  it('bounds the wait across fallback startup and accepts a late provisional count', () => {
    const idle = { ...ok([]), data: null };
    queryState.set('gateway_24h', ok([{ requests: 100, succeeded: 93 }]));
    queryState.set('sessions_7d', { ...idle, loading: true });
    const home = mountHome();
    home.advance(10_000);
    queryState.set('sessions_7d', ok([]));
    queryState.set('fleet_sessions_fast', idle);
    home.update();
    expect(autoStartCalls.get('fleet_sessions_fast')?.at(-1)).toBe(true);
    expect(home.text()).not.toContain('93%');
    queryState.set('fleet_sessions_fast', { ...idle, loading: true });
    home.update();
    home.advance(2000);
    expect(home.stats()).toEqual(['ready', 'loading', 'unknown', 'ready']);
    expect(home.text()).toContain('93%');
    queryState.set('fleet_sessions_fast', ok([{ requester_type: 'USER', sessions: 41 }]));
    home.update();
    expect(home.text()).toContain('Sessions41Provisional count');
  });

  it('shares one loading note across stats while setup progress still explains the pending sessions query', () => {
    queryState.set(
      'home_adoption_7d',
      ok([{ kind: 'summary', active_devs_7d: '1', cost_per_active_dev_day: '677.44' }])
    );
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '7593', list_cost: '820.94' }]));
    queryState.set('gateway_24h', ok([{ requests: '8273', succeeded: '7859' }]));
    queryState.set('sessions_7d', { ...ok([]), data: null, loading: true });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(autoStartCalls.get('fleet_sessions_fast')).toEqual([false]);
    // Must never fabricate "0" while sessions_7d has not finished yet.
    const sessionsIdx = html.indexOf('>Sessions<');
    const spendIdx = html.indexOf('>Spend per developer-day<');
    expect(html.slice(sessionsIdx, spendIdx)).not.toContain('>0<');
    expect(html).toMatch(/data-stat-state="loading"[^>]*><dt[^>]*><span[^>]*>Sessions<\/span>/);
    const strip = html.slice(html.indexOf('home-adoption-section'), html.indexOf('home-spend-card'));
    expect(strip).toContain('Loading adoption and spend…');
    expect(strip).not.toContain('Loading sessions…');
    expect(html.slice(0, html.indexOf('home-adoption-section'))).toContain('Loading sessions…');
  });

  it('sessions_7d error honesty: renders Unknown (never 0) in Sessions stat when sessions_7d fails', () => {
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          active_devs_7d: '1',
          requests_7d: '48379',
          cost_per_active_dev_day: '677.44',
          unpriced_cost_rows_7d: '0',
          priced_dev_days_7d: '1',
          active_dev_days_7d: '1',
        },
      ])
    );
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '7593', list_cost: '820.94' }]));
    queryState.set('gateway_24h', ok([{ requests: '8273', succeeded: '7859' }]));
    queryState.set('sessions_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'PERMISSION_DENIED: User does not have SELECT on cap_obs.agent_sessions',
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // A failed sessions_7d query must render Unknown (kit Stat), never fabricate 0.
    const sessionsIdx = html.indexOf('>Sessions<');
    const spendIdx = html.indexOf('>Spend per developer-day<');
    const sessionsSlice = html.slice(sessionsIdx, spendIdx);
    expect(sessionsSlice).not.toContain('>0<');
    expect(sessionsSlice).toContain('>Unknown<');
    expect(sessionsSlice).toContain('Sessions query unavailable');
    expect(autoStartCalls.get('fleet_sessions_fast')).toEqual([true]);
  });

  it('uses cached traces for the session count only and keeps setup unavailable after refresh failure', () => {
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          active_devs_7d: '1',
          requests_7d: '48379',
          cost_per_active_dev_day: '677.44',
          unpriced_cost_rows_7d: '0',
          priced_dev_days_7d: '1',
          active_dev_days_7d: '1',
        },
      ])
    );
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '7593', list_cost: '820.94' }]));
    queryState.set('gateway_24h', ok([{ requests: '8273', succeeded: '7859' }]));
    queryState.set('sessions_7d', {
      data: [
        { session_date: '2026-12-02', requester_type: 'USER', sessions: '4' },
        { session_date: '2026-12-01', requester_type: 'USER', sessions: '6' },
        { session_date: '2026-11-30', requester_type: 'USER', sessions: '2' },
        { session_date: '2026-11-29', requester_type: 'USER', sessions: '2' },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: 'as of 4m ago',
      error: 'SQL warehouse timeout on background refresh',
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    const sessionsIdx = html.indexOf('>Sessions<');
    const spendIdx = html.indexOf('>Spend per developer-day<');
    const sessionsSlice = html.slice(sessionsIdx, spendIdx);
    expect(sessionsSlice).toContain('as of 4m ago');
    expect(sessionsSlice).toContain('>14<');
    expect(sessionsSlice).toContain('Showing cached sessions (refresh failed)');
    expect(sessionsSlice).not.toContain('>Unknown<');
    expect(html).toContain('Setup progress unavailable');
    expect(html).not.toContain('1 of 3 steps done');
    expect(autoStartCalls.get('fleet_sessions_fast')).toEqual([false]);
  });

  it('Step 3/4 R1 & N1: ranks silent harnesses by request count without undercounting total/overflow at page level, keeps Adoption and spend chip Observed always, and shows Partial caution dot + "some models unpriced" under the spend stat only when partly priced', () => {
    // Branch 1: fully priced (unpriced_cost_rows_7d = 0) + 5 silent harnesses out of order
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          active_devs_7d: '2',
          requests_7d: '1000',
          cost_per_active_dev_day: '50.00',
          unpriced_cost_rows_7d: '0',
          priced_dev_days_7d: '2',
          active_dev_days_7d: '2',
        },
        { kind: 'harness_reporting', component: 'harness-low', requests_7d: '10', null_session_requests_7d: '10' },
        { kind: 'harness_reporting', component: 'harness-top', requests_7d: '500', null_session_requests_7d: '500' },
        { kind: 'harness_reporting', component: 'harness-mid', requests_7d: '200', null_session_requests_7d: '200' },
        { kind: 'harness_reporting', component: 'harness-second', requests_7d: '400', null_session_requests_7d: '400' },
        { kind: 'harness_reporting', component: 'harness-tiny', requests_7d: '5', null_session_requests_7d: '5' },
      ])
    );
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '1000', list_cost: '100.00' }]));
    queryState.set('gateway_24h', ok([{ requests: '100', succeeded: '100' }]));
    queryState.set('sessions_7d', ok([{ session_date: '2026-12-03', requester_type: 'USER', sessions: '5' }]));

    const pricedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    // N1: fully priced -> Observed section chip, no Partial chip, no caution dot under Spend stat
    expect(pricedHtml).toContain('<span>Observed</span>');
    expect(pricedHtml).not.toContain('Partial: some models unpriced');
    expect(pricedHtml).not.toContain('some models unpriced');
    const pricedSpendIdx = pricedHtml.indexOf('Spend per developer-day');
    const pricedGwIdx = pricedHtml.indexOf('Gateway success');
    expect(pricedHtml.slice(pricedSpendIdx, pricedGwIdx)).not.toContain('bg-warning');
    // R1 & 4c S1: 5 silent harnesses -> top 3 ranked by request count (500, 400, 200), total badge = 5, in-place "2 more" disclosure
    expect(pricedHtml).toContain('>5<');
    expect(pricedHtml).toContain('data-testid="attention-overflow-toggle"');
    expect(pricedHtml).toContain('2 more');
    const topIdx = pricedHtml.indexOf('harness-top (500 requests');
    const secondIdx = pricedHtml.indexOf('harness-second (400 requests');
    const midIdx = pricedHtml.indexOf('harness-mid (200 requests');
    expect(topIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(topIdx);
    expect(midIdx).toBeGreaterThan(secondIdx);
    expect(pricedHtml).not.toContain('harness-low');
    expect(pricedHtml).not.toContain('harness-tiny');

    // Branch 2: partly priced (unpriced_cost_rows_7d > 0) -> section chip STAYS Observed;
    // Partial caution dot + "some models unpriced" renders under the Spend stat only.
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          active_devs_7d: '2',
          requests_7d: '1000',
          cost_per_active_dev_day: '50.00',
          unpriced_cost_rows_7d: '3',
          priced_dev_days_7d: '2',
          active_dev_days_7d: '2',
        },
      ])
    );
    const partlyPricedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(partlyPricedHtml).toContain('<span>Observed</span>');
    expect(partlyPricedHtml).not.toContain('Partial: some models unpriced');
    const spendIdx = partlyPricedHtml.indexOf('Spend per developer-day');
    const gwIdx = partlyPricedHtml.indexOf('Gateway success');
    const spendStatHtml = partlyPricedHtml.slice(spendIdx, gwIdx);
    expect(spendStatHtml).toContain('bg-warning');
    expect(spendStatHtml).toContain('some models unpriced');
    expect(spendStatHtml).toContain('partly priced');
  });

  it('R1: Needs attention never prints a false all-clear when any check is loading, failed, or not permitted', () => {
    queryState.set(
      'sessions_7d',
      ok([{ requester_type: 'USER', sessions: '2', looped: '0', touched_credentials: '0' }])
    );
    // 1. All checks ok & empty -> says "Nothing needs you right now."
    const allOkHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(allOkHtml).toContain('Nothing needs you right now.');
    expect(allOkHtml).not.toContain('data-testid="attention-unchecked"');

    // 2. Any check loading -> shows skeleton, NEVER the all-clear
    jsonState.set('cc_actions_status', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      nextAction: null,
      reload: () => {},
    });
    const loadingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(loadingHtml).toContain('aria-label="Loading Needs attention"');
    expect(loadingHtml).not.toContain('Nothing needs you right now.');

    // 3. Failed + not-permitted checks with 0 items -> muted "Couldn't check: ..." + Retry, NEVER the all-clear
    jsonState.set('cc_actions_status', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'SQL warehouse timeout',
      nextAction: null,
      reload: () => {},
    });
    jsonState.set('cc_change_sets', {
      data: { user: 'viewer@example.com', problem: '403 Permission denied reading cap_ops/changes', changes: [] },
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
      nextAction: null,
      reload: () => {},
    });
    const failedEmptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(failedEmptyHtml).not.toContain('Nothing needs you right now.');
    expect(failedEmptyHtml).toContain('data-testid="attention-unchecked"');
    expect(failedEmptyHtml).toContain('Couldn&#x27;t check: spend cap, approvals (not permitted)');
    expect(failedEmptyHtml).toContain('Retry');

    // 4. Failed check + >=1 attention item -> shows item AND "Couldn't check: ..."
    queryState.set(
      'drift_check_latest',
      ok([{ stage: 'workspace', conclusion: 'success', plan_add: 2, plan_change: 0, plan_delete: 0 }])
    );
    const failedWithItemsHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(failedWithItemsHtml).toContain('Live workspace differs from the repo');
    expect(failedWithItemsHtml).toContain('data-testid="attention-unchecked"');
    expect(failedWithItemsHtml).toContain('Couldn&#x27;t check: spend cap, approvals (not permitted)');
  });

  it('4c H1 + S2 + S4: failed queries omit 0-step/0-run fabrications, show ONE consolidated risk banner with Retry + disclosure, and keep ONE group source info popover on Adoption and spend', () => {
    const err = {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'Warehouse 503 unavailable',
    };
    queryState.set('value_table_presence', err);
    queryState.set('home_adoption_7d', err);
    queryState.set('service_usage_7d', err);
    queryState.set('service_usage_daily_7d', err);
    queryState.set('gateway_24h', err);
    queryState.set('sessions_7d', err);
    queryState.set('eval_run_metrics', err);

    const errHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // 4c H1 (setup panel): says "Setup progress unavailable", neutral ring (no border-brand), and NO "0 of 3 steps done"
    const setupIdx = errHtml.indexOf('data-testid="value-setup-progress"');
    const bannerIdx = errHtml.indexOf('data-testid="home-error-banner"');
    const setupHtml = errHtml.slice(setupIdx, bannerIdx);
    expect(setupHtml).toContain('Setup progress unavailable');
    expect(setupHtml).not.toContain('0 of 3 steps done');
    expect(setupHtml).not.toContain('border-brand');

    // 4c H1 (hero) & Nit 2: omits 0-run clause, shows "Couldn't check for value runs" once (not duplicated in body) + Retry
    expect(errHtml).toContain('Couldn&#x27;t check for value runs');
    expect(errHtml).toContain('data-testid="value-runs-check-failed"');
    const failedBodyIdx = errHtml.indexOf('data-testid="value-runs-check-failed"');
    const failedBodySlice = errHtml.slice(failedBodyIdx, errHtml.indexOf('data-testid="value-setup-progress"'));
    expect(failedBodySlice).not.toContain('Couldn&#x27;t check for value runs');
    expect(errHtml).not.toContain('0 earlier eval runs');
    expect(errHtml).not.toContain('0 guard or diagnostic runs');

    // 4c S2: exactly ONE Maroon risk banner with Retry and raw error text behind a <details> disclosure
    expect((errHtml.match(/data-banner-variant="risk"/g) ?? []).length).toBe(1);
    expect(errHtml).toContain('data-testid="home-error-banner"');
    expect(errHtml).toContain('data-testid="home-error-details"');
    expect(errHtml).toContain('Show technical details');
    expect(errHtml).toContain('Warehouse 503 unavailable');

    // 4c S4: populated Adoption and spend section has exactly ONE info popover (on the section header, not one per stat)
    queryState.clear();
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          active_devs_7d: '3',
          requests_7d: '500',
          cost_per_active_dev_day: '20.00',
          unpriced_cost_rows_7d: '0',
          priced_dev_days_7d: '3',
          active_dev_days_7d: '3',
        },
      ])
    );
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '500', list_cost: '60.00' }]));
    queryState.set('gateway_24h', ok([{ requests: '500', succeeded: '498' }]));
    queryState.set('sessions_7d', ok([{ session_date: '2026-12-03', requester_type: 'USER', sessions: '12' }]));
    const okHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const adoptionStart = okHtml.indexOf('data-testid="home-adoption-section"');
    const spendCardStart = okHtml.indexOf('data-testid="home-spend-card"');
    const adoptionHtml = okHtml.slice(adoptionStart, spendCardStart);
    expect((adoptionHtml.match(/data-testid="source-popover"/g) ?? []).length).toBe(1);
  });

  it('Fixup 2 (H2): measured hero has ONE headline + ONE summary line with interval, E6 caveat visible by default, seed/time/run behind See the evidence, wrapping bars with By suite title, and < 90 visible words', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set('value_non_value_counts', ok([{ unlabelled_runs: 3, guard_or_diagnostic_runs: 2 }]));
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/sql-authoring-suite.yaml',
          suite_slug: 'sql-authoring-suite',
          suite_digest: 'sha-1',
          run_id: 'job-h2-1',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.84,
          baseline_pass_at_1: 0.58,
          delta: 0.26,
          ci_low: 0.12,
          ci_high: 0.4,
          mde: 0.14,
          est_list_cost_per_success: 0.18,
          gated_at: '2026-12-04T20:00:00Z',
          valid_trials: 24,
          tasks: 8,
          suite_role: 'value',
          launch_mode: 'on_change',
          card_cross_time_caveat: 'true',
          sample_seed: '42',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 130,
          p95_sec: 210,
          trial_count: 24,
        },
        {
          suite: 'suites/long-second-suite-name.yaml',
          suite_slug: 'long-second-suite-name',
          suite_digest: 'sha-2',
          run_id: 'job-h2-2',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 0.75,
          baseline_pass_at_1: 0.75,
          delta: 0,
          est_list_cost_per_success: 0.25,
          gated_at: '2026-12-04T19:00:00Z',
          valid_trials: 12,
          tasks: 4,
          suite_role: 'value',
          sample_seed: 'seed-test',
          launch_mode: 'measure_first',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: null,
          pass_at_1_basis: 'unweighted',
          p50_sec: 80,
          p95_sec: 120,
          trial_count: 12,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const heroHtml = html.slice(
      html.indexOf('data-testid="value-headline-card"'),
      html.indexOf('data-testid="home-adoption-section"')
    );

    // 1. Primary suite headline + ONE supporting line with 95% interval, tasks, cost
    expect(heroHtml).toContain('data-testid="value-headline-row-sql-authoring-suite"');
    expect(heroHtml).not.toContain('data-testid="value-headline-row-long-second-suite-name"');
    expect(heroHtml).toContain('data-testid="value-headline-summary-line"');
    expect(heroHtml).toContain('95% interval +12.0 pts to +40.0 pts');
    expect(heroHtml).toContain('n=8 tasks (24 trials)');
    expect(heroHtml).toContain('Est. list cost per solved task: $0.18');

    // 2. E6 cross-time caveat stays visible OUTSIDE <details> (never hidden behind See the evidence)
    const evidenceStart = heroHtml.indexOf('<details data-testid="value-headline-evidence"');
    expect(evidenceStart).toBeGreaterThan(-1);
    const beforeEvidence = heroHtml.slice(0, evidenceStart);
    const evidenceBlock = heroHtml.slice(evidenceStart, heroHtml.indexOf('</details>', evidenceStart) + 10);
    expect(beforeEvidence).toContain(
      'Cross-time comparison against stored baseline; unbiased value claims require a same-window Measure it first launch.'
    );

    // 3. Seed, median time, and run link live inside collapsed <details> (See the evidence)
    expect(evidenceBlock).not.toMatch(/<details[^>]*\bopen\b/);
    expect(evidenceBlock).toContain('random sample of your sessions (seed 42)');
    expect(evidenceBlock).toContain('Median agent time per task: 2m 10s');
    expect(evidenceBlock).toContain('eval job-h2-1');
    expect(beforeEvidence).not.toContain('random sample of your sessions (seed 42)');
    expect(beforeEvidence).not.toContain('Median agent time per task');

    // 4. Work-type bars: "By suite" when no chips, labels wrap (no truncate)
    const barsHtml = heroHtml.slice(heroHtml.indexOf('data-testid="home-work-type-bars"'));
    expect(barsHtml).toContain('data-testid="home-work-type-bars-title">By suite<');
    expect(barsHtml).toContain('long-second-suite-name.yaml');
    expect(barsHtml).toContain('break-words');
    expect(barsHtml).not.toContain('truncate');

    // 5. Visible word count (excluding collapsed <details> body and hidden popover text) is strictly < 90 words
    const visibleHtml = heroHtml
      .replace(/<details[\s\S]*?<\/summary>[\s\S]*?<\/details>/g, ' See the evidence ')
      .replace(/<div>Source:[\s\S]*?<\/div>/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&[a-z#0-9]+;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const visibleWords = visibleHtml.split(' ').filter(Boolean);
    expect(visibleWords.length).toBeLessThan(90);

    // 6. When work-type chips exist, bar panel title switches to "Pass rate by work type"
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'benchmark_examples' }])
    );
    queryState.set('value_work_type_chips', ok([{ suite_slug: 'sql-authoring-suite', work_types: ['SQL authoring'] }]));
    const chipsHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(chipsHtml).toContain('data-testid="home-work-type-bars-title">Pass rate by work type<');
  });

  it('WP0.2: Home and Value headline ignore suite_role=value without a recorded sample_seed, exclude it from bars/metrics, and show it under "not a value suite yet: no recorded sample" with a build link', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set(
      'value_non_value_counts',
      ok([{ unlabelled_runs: 1, guard_or_diagnostic_runs: 2, other_role_runs: 0 }])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/unseeded-val.yaml',
          suite_slug: 'unseeded-val',
          suite_digest: 'sha-unseeded',
          run_id: 'job-unseeded-99',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.6,
          delta: 0.3,
          ci_low: 0.15,
          ci_high: 0.45,
          mde: 0.1,
          est_list_cost_per_success: 0.12,
          gated_at: '2026-12-04T21:00:00Z',
          valid_trials: 40,
          tasks: 8,
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          sample_seed: null,
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 60,
          p95_sec: 120,
          trial_count: 40,
        },
      ])
    );
    queryState.set(
      'eval_run_metrics',
      ok([{ run_id: 'job-unseeded-99', metric_name: 'unseeded_custom_metric', avg_score: 0.91, trial_count: 40 }])
    );

    const unseededOnlyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(unseededOnlyHtml).toContain('data-headline-state="empty"');
    expect(unseededOnlyHtml).toContain('No measured engineering outcome yet.');
    expect(unseededOnlyHtml).toContain(
      'No value suite with a recorded random sample has run yet, so this page makes no value claim.'
    );
    expect(unseededOnlyHtml).toContain('Only value suites with a recorded sample appear on this page.');
    expect(unseededOnlyHtml).not.toContain('data-testid="value-headline-row-unseeded-val"');
    expect(unseededOnlyHtml).not.toContain('data-testid="home-work-type-bars"');
    expect(unseededOnlyHtml).not.toContain('unseeded_custom_metric');
    expect(unseededOnlyHtml).toContain('data-testid="unseeded-value-suites"');
    expect(unseededOnlyHtml).toContain('Not a value suite yet: no recorded sample');
    expect(unseededOnlyHtml).toContain('unseeded-val.yaml');
    expect(unseededOnlyHtml).toContain('job-unseeded-99');
    expect(unseededOnlyHtml).not.toContain('data-testid="unseeded-value-suite-build-link"');
    expect(unseededOnlyHtml).toContain('data-testid="value-headline-build-value-suite"');
    expect(unseededOnlyHtml).toContain('href="/evals?view=benchmarks&amp;runbook=value-suite"');

    // W2 branch check: when NO unseeded value suites exist, keep today's approved strings verbatim.
    queryState.set('value_work_types', ok([]));
    const noUnseededHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(noUnseededHtml).toContain('No value suite has run yet, so this page makes no value claim.');
    expect(noUnseededHtml).toContain('Only suites labelled value appear on this page.');
    expect(noUnseededHtml).not.toContain('data-testid="unseeded-value-suites"');

    // Mixed: one seeded value suite + one unseeded value suite -> headline/bars/metrics count ONLY the seeded suite,
    // while the unseeded suite still surfaces under "not a value suite yet: no recorded sample".
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/seeded-val.yaml',
          suite_slug: 'seeded-val',
          suite_digest: 'sha-seeded',
          run_id: 'job-seeded-100',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.65,
          delta: 0.15,
          ci_low: 0.05,
          ci_high: 0.25,
          mde: 0.08,
          est_list_cost_per_success: 0.2,
          gated_at: '2026-12-04T20:00:00Z',
          valid_trials: 40,
          tasks: 8,
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          sample_seed: 'seed-777',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 70,
          p95_sec: 140,
          trial_count: 40,
        },
        {
          suite: 'suites/unseeded-val.yaml',
          suite_slug: 'unseeded-val',
          suite_digest: 'sha-unseeded',
          run_id: 'job-unseeded-99',
          harness: 'claude-code',
          model: 'coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.6,
          delta: 0.3,
          ci_low: 0.15,
          ci_high: 0.45,
          mde: 0.1,
          est_list_cost_per_success: 0.12,
          gated_at: '2026-12-04T21:00:00Z',
          valid_trials: 40,
          tasks: 8,
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          sample_seed: null,
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          p50_sec: 60,
          p95_sec: 120,
          trial_count: 40,
        },
      ])
    );
    queryState.set(
      'eval_run_metrics',
      ok([
        { run_id: 'job-seeded-100', metric_name: 'seeded_custom_metric', avg_score: 0.88, trial_count: 40 },
        { run_id: 'job-unseeded-99', metric_name: 'unseeded_custom_metric', avg_score: 0.91, trial_count: 40 },
      ])
    );

    const mixedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(mixedHtml).toContain('data-headline-state="ready"');
    expect(mixedHtml).toContain('data-testid="value-headline-row-seeded-val"');
    expect(mixedHtml).not.toContain('data-testid="value-headline-row-unseeded-val"');
    const barsBlock = mixedHtml.slice(mixedHtml.indexOf('data-testid="home-work-type-bars"'));
    expect(barsBlock).toContain('seeded-val.yaml');
    expect(barsBlock).not.toContain('unseeded-val.yaml');
    expect(mixedHtml).toContain('seeded_custom_metric');
    expect(mixedHtml).toContain('Raw averages weight each trial equally.');
    expect(mixedHtml).not.toContain('unseeded_custom_metric');
    expect(mixedHtml).toContain('data-testid="unseeded-value-suites"');
    expect(mixedHtml).toContain('Not a value suite yet: no recorded sample');
    expect(mixedHtml).toContain('unseeded-val.yaml');
    expect(mixedHtml).not.toContain('data-testid="unseeded-value-suite-build-link"');
  });

  it('WP5.2: disables Export value statement on Home when no measured value suite exists (today prod) and when card.faithfulness is absent', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set('value_work_types', ok([]));
    queryState.set(
      'value_non_value_counts',
      ok([{ unlabelled_runs: 3, guard_or_diagnostic_runs: 1, other_role_runs: 0 }])
    );
    queryState.set('home_adoption_7d', ok([]));
    queryState.set('service_usage_7d', ok([]));
    queryState.set('service_usage_daily_7d', ok([]));
    queryState.set('gateway_24h', ok([]));
    queryState.set('sessions_7d', ok([]));
    queryState.set('drift_check_latest', ok([]));

    const emptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(emptyHtml).toContain('data-testid="value-statement-export-button"');
    expect(emptyHtml).toContain('disabled=""');
    expect(emptyHtml).toContain('No measured value suite with a recorded sample yet.');

    // Even when a seeded value suite reads Better, D6 still disables export until card.faithfulness is measured.
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/customer-value.yaml',
          suite_slug: 'customer-value',
          suite_digest: 'sha256:abc123',
          run_id: 'job-wp52-1',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          reasoning_effort: null,
          variant: 'candidate',
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.75,
          delta: 0.1,
          ci_low: 0.03,
          ci_high: 0.17,
          mde: 0.06,
          est_list_cost_per_success: 1.2,
          gated_at: '2026-12-05T01:00:00Z',
          valid_trials: 100,
          tasks: 20,
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          sample_seed: '42',
          sample_draws: '1',
          planned_power: '0.82',
          pre_registered_claim: 'better',
          card_margin: '0.05',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'no rise in input tokens per trial',
          p50_sec: 45,
          p95_sec: 90,
          trial_count: 100,
        },
      ])
    );

    const noFaithHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    expect(noFaithHtml).toContain('data-testid="value-statement-export-button"');
    expect(noFaithHtml).toContain('disabled=""');
    expect(noFaithHtml).toContain('Needs grader agreement.');
  });

  it('Home Spend card stays on skeleton while service_usage_daily_7d is loading (race & SWR), renders vertical bars when daily lands first, and labels fallback honestly', () => {
    const spendCardSlice = (html: string) => {
      const start = html.indexOf('data-testid="home-spend-card"');
      const end = html.indexOf('Needs attention', start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return html.slice(start, end);
    };

    const aggRows = [{ service_name: 'test_cat.cap_gateway.coding_default', requests: '500', list_cost: '84.50' }];
    const dailyRows = [
      {
        event_date: '2026-12-04',
        service_name: 'test_cat.cap_gateway.coding_default',
        requests: '400',
        throttled: '0',
        denied: '0',
        server_errors: '0',
        list_cost: '61.20',
        unpriced_rows: '0',
        currency_code: 'USD',
      },
    ];

    // 1. Cross-page SWR / faster service_usage_7d while service_usage_daily_7d is still loading -> skeleton, no horizontal flash
    queryState.set('service_usage_7d', {
      ...ok(aggRows),
      isStale: true,
      refreshing: true,
      asOf: 'as of just now',
    });
    queryState.set('service_usage_daily_7d', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    const swrCard = spendCardSlice(
      renderToStaticMarkup(
        <MemoryRouter>
          <ValuePage />
        </MemoryRouter>
      )
    );
    expect(swrCard).toContain('Loading daily activity');
    expect(swrCard).not.toContain('data-testid="home-spend-aggregate-fallback"');
    expect(swrCard).not.toContain('$84.50');

    // 2. Daily resolves first while service_usage_7d is still loading -> vertical bars immediately with completed-UTC subtitle
    queryState.set('service_usage_7d', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('service_usage_daily_7d', ok(dailyRows));
    const dailyFirstCard = spendCardSlice(
      renderToStaticMarkup(
        <MemoryRouter>
          <ValuePage />
        </MemoryRouter>
      )
    );
    expect(dailyFirstCard).toContain('data-testid="home-spend-daily-bars"');
    expect(dailyFirstCard).toContain('$61.20');
    expect(dailyFirstCard).toContain('last 7 completed UTC days, list price');

    // 3. Daily errored while aggregate is ready -> aggregate fallback with honest incl.-today subtitle (never completed UTC days)
    queryState.set('service_usage_7d', ok(aggRows));
    queryState.set('service_usage_daily_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'warehouse timeout',
    });
    const erroredFallbackCard = spendCardSlice(
      renderToStaticMarkup(
        <MemoryRouter>
          <ValuePage />
        </MemoryRouter>
      )
    );
    expect(erroredFallbackCard).toContain('data-testid="home-spend-aggregate-fallback"');
    expect(erroredFallbackCard).toContain('$84.50');
    expect(erroredFallbackCard).toContain('last 7 days incl. today UTC, list price');
    expect(erroredFallbackCard).not.toContain('last 7 completed UTC days');
  });

  it('A3b: renders paired 95% CIs, before/after, n=, direction arrow, kind badges, and fail-closed unknown status in Your metrics', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'harbor_gate_metric_results' }])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/fold-value.yaml',
          suite_slug: 'fold-value',
          suite_digest: 'dig-fold',
          run_id: 'job-fold-200',
          gated_at: '2026-12-09T04:00:00Z',
          harness: 'claude-code',
          model: 'cat.cap_gateway.coding_default',
          reasoning_effort: 'high',
          variant: null,
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          card_margin: '0.1',
          card_costs_more: null,
          card_faithfulness: null,
          card_incomplete_kinds: null,
          card_mcp_replay: null,
          card_fallback: null,
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.7,
          delta: 0.15,
          ci_low: 0.05,
          ci_high: 0.25,
          tasks: 8,
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          suite_role: 'value',
          launch_mode: 'measure_first',
          sample_seed: 'seed-fold',
          sample_draws: '1',
          cross_time_caveat: null,
          pre_registered_claim: 'better',
          planned_power: '0.80',
          work_types: null,
        },
      ])
    );
    queryState.set(
      'eval_run_metrics',
      ok([
        { run_id: 'job-fold-200', metric_name: 'tm_score', avg_score: 0.78, trial_count: 40 },
        { run_id: 'job-fold-200', metric_name: 'rmsd_angstrom', avg_score: 1.85, trial_count: 40 },
        { run_id: 'job-fold-200', metric_name: 'valid_structure', avg_score: 1.0, trial_count: 40 },
        { run_id: 'job-fold-200', metric_name: 'unknown_metric', avg_score: 0.9, trial_count: 40 },
      ])
    );
    queryState.set(
      'eval_gate_metric_cis',
      ok([
        {
          run_id: 'job-fold-200',
          gated_at: '2026-12-09T04:00:00Z',
          metric_name: 'tm_score',
          kind: 'continuous',
          direction: 'higher_is_better',
          range_min: 0,
          range_max: 1,
          unit: null,
          metric_spec_sha256: 'a'.repeat(64),
          suite_digest: 'dig-fold',
          arm_mean: 0.78,
          baseline_mean: 0.6,
          delta: 0.18,
          ci_low: 0.06,
          ci_high: 0.3,
          se: 0.04,
          mde: 0.12,
          n_tasks: 8,
          cand_tasks: 8,
          cand_trials: 40,
          baseline_trials: 40,
          k_min: 5,
          ci_status: 'ok',
          reason: null,
          arm: 'cand_v2',
          comparison: 'job-fold-199',
        },
        {
          run_id: 'job-fold-200',
          gated_at: '2026-12-09T04:00:00Z',
          metric_name: 'rmsd_angstrom',
          kind: 'continuous',
          direction: 'lower_is_better',
          range_min: 0,
          range_max: 20,
          unit: 'Å',
          metric_spec_sha256: 'b'.repeat(64),
          suite_digest: 'dig-fold',
          arm_mean: null,
          baseline_mean: null,
          delta: null,
          ci_low: null,
          ci_high: null,
          se: null,
          mde: null,
          n_tasks: 8,
          cand_tasks: 8,
          cand_trials: 40,
          baseline_trials: 40,
          k_min: 5,
          ci_status: 'unsupported_range',
          reason: 'range [0, 20] is not [0, 1]',
          arm: 'cand_v2',
          comparison: 'job-fold-199',
        },
        {
          run_id: 'job-fold-200',
          gated_at: '2026-12-09T04:00:00Z',
          metric_name: 'valid_structure',
          kind: 'gating',
          direction: 'higher_is_better',
          range_min: 0,
          range_max: 1,
          unit: null,
          metric_spec_sha256: 'c'.repeat(64),
          suite_digest: 'dig-fold',
          arm_mean: 1,
          baseline_mean: 1,
          delta: 0,
          ci_low: null,
          ci_high: null,
          se: 0,
          mde: 0,
          n_tasks: 8,
          cand_tasks: 8,
          cand_trials: 40,
          baseline_trials: 40,
          k_min: 5,
          ci_status: 'zero_variance_tie',
          reason: 'zero variance across paired task differences',
          arm: 'cand_v2',
          comparison: 'job-fold-199',
          provenance: 'in-container',
        },
        {
          run_id: 'job-fold-200',
          gated_at: '2026-12-09T04:00:00Z',
          metric_name: 'unknown_metric',
          kind: 'side',
          direction: 'higher_is_better',
          range_min: 0,
          range_max: 1,
          unit: null,
          metric_spec_sha256: 'd'.repeat(64),
          suite_digest: 'dig-fold',
          arm_mean: 0.9,
          baseline_mean: 0.5,
          delta: 0.4,
          ci_low: 0.2,
          ci_high: 0.6,
          se: 0.05,
          mde: 0.1,
          n_tasks: 8,
          cand_tasks: 8,
          cand_trials: 40,
          baseline_trials: 40,
          k_min: 5,
          ci_status: 'future_unrecognized',
          reason: null,
          arm: 'cand_v2',
          comparison: 'job-fold-199',
        },
      ])
    );
    queryState.set('value_non_value_counts', ok([]));
    queryState.set('home_adoption_7d', ok([]));
    queryState.set('service_usage_7d', ok([]));
    queryState.set('service_usage_daily_7d', ok([]));
    queryState.set('gateway_24h', ok([]));
    queryState.set('sessions_7d', ok([]));
    queryState.set('drift_check_latest', ok([]));

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const yourMetrics = html.slice(html.indexOf('data-testid="home-your-metrics"'));
    expect(yourMetrics).toContain('60.0% → 78.0%');
    expect(yourMetrics).toContain('+18.0 pp [+6.0, +30.0 pp]');
    expect(yourMetrics).toContain('n=8 tasks · k≥5 · 40 trials');
    expect(yourMetrics).toContain('per metric, not adjusted for multiple metrics');
    expect(yourMetrics).toContain('↓ lower is better');
    expect(yourMetrics).toContain('Range [0, 20] Å — CI unsupported');
    expect(yourMetrics).toContain('Gating component');
    expect(yourMetrics).toContain('Continuous');
    // D9: Continuous badge on ValuePage carries the "doesn't gate the pass/fail reward" tooltip
    expect(yourMetrics).toContain('title="doesn&#x27;t gate the pass/fail reward"');
    // D10: in-container provenance row on ValuePage surfaces the tamper-proof caution note (and non-in-container tm_score omits it)
    expect(yourMetrics).toContain('data-testid="home-metric-provenance"');
    expect(yourMetrics).toContain('measured inside the task container, not tamper-proof');
    const sliceRow = (metricName: string) => {
      const start = yourMetrics.indexOf(`data-testid="home-metric-row-${metricName}"`);
      expect(start).toBeGreaterThan(-1);
      const end = yourMetrics.indexOf('</li>', start);
      return yourMetrics.slice(start, end);
    };
    const tmRowSlice = sliceRow('tm_score');
    expect(tmRowSlice).toContain('title="doesn&#x27;t gate the pass/fail reward"');
    expect(tmRowSlice).not.toContain('measured inside the task container, not tamper-proof');
    const validRowSlice = sliceRow('valid_structure');
    expect(validRowSlice).not.toContain('title="doesn&#x27;t gate the pass/fail reward"');
    expect(validRowSlice).toContain('measured inside the task container, not tamper-proof');
    expect(yourMetrics).toContain('no cross-task variance (no CI)');
    expect(yourMetrics).toContain('Unavailable (unrecognized CI status)');
    expect(yourMetrics).not.toContain('+40.0 pp');
    // Popover wording when CI rows are shown must say Per-metric CIs are report-only and reference the gate's baseline runs
    expect(yourMetrics).toContain('Per-metric CIs are report-only; the gate judges the pass rate.');
    expect(yourMetrics).toContain('compare this run against the gate&#x27;s baseline runs');
    expect(yourMetrics).not.toContain('Named metrics are report-only');
    expect(yourMetrics).not.toContain('previous seeded run of this group');

    // When no CI rows match (older workspace / fallback), popover falls back to previous seeded run wording
    queryState.set('eval_gate_metric_cis', ok([]));
    const fallbackHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );
    const fallbackMetrics = fallbackHtml.slice(fallbackHtml.indexOf('data-testid="home-your-metrics"'));
    expect(fallbackMetrics).toContain('Raw averages weight each trial equally.');
    expect(fallbackMetrics).not.toContain('baseline runs');
  });

  it('Kit §9.1: Home uses KitStatStrip with 4 KitStat items and renders zero tables', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'harbor_gate_results' }]));
    queryState.set(
      'home_adoption_7d',
      ok([
        {
          kind: 'summary',
          component: 'all',
          active_devs_7d: '4',
          requests_7d: '250',
          cost_per_active_dev_day: '18.50',
          unpriced_cost_rows_7d: '0',
          priced_dev_days_7d: '4',
          active_dev_days_7d: '4',
        },
      ])
    );
    queryState.set('service_usage_7d', ok([{ service_name: 'coding_default', requests: '250', list_cost: '74.00' }]));
    queryState.set('gateway_24h', ok([{ requests: '250', succeeded: '249' }]));
    queryState.set('sessions_7d', ok([{ session_date: '2026-12-03', requester_type: 'USER', sessions: '9' }]));

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="home-adoption-strip"');
    expect(html).toContain('data-testid="home-stat-active-devs"');
    expect(html).toContain('data-testid="home-stat-sessions"');
    expect(html).toContain('data-testid="home-stat-spend-per-dev-day"');
    expect(html).toContain('data-testid="home-stat-gateway-success"');
    // Zero <table> elements anywhere on Home (/)
    expect(html).not.toMatch(/<table\b/i);
  });

  it('wires Home spend chart change markers from change_markers_daily (not last-10 value_change_effects) with exact 2/5/5/9 counts', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'ci_runs_change_id' }]));
    queryState.set(
      'service_usage_daily_7d',
      ok(
        ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'].map(
          (event_date) => ({
            event_date,
            service_name: 'cat.cap_gateway.svc_a',
            requests: '100',
            throttled: '0',
            denied: '0',
            server_errors: '0',
            list_cost: '15.00',
            unpriced_rows: '0',
            currency_code: 'USD',
          })
        )
      )
    );
    // Simulate value_change_effects LIMIT 10 truncation (5 on incomplete Dec 10 + only 5 of 9 on Dec 9, 0 on Dec 6..8).
    queryState.set(
      'value_change_effects',
      ok([
        ...Array.from({ length: 5 }, (_, i) => ({
          recorded_at: `2026-12-10T0${i + 1}:00:00Z`,
          workflow: 'cap-deploy',
          run_id: `dec10-${i}`,
        })),
        ...Array.from({ length: 5 }, (_, i) => ({
          recorded_at: `2026-12-09T1${i}:00:00Z`,
          workflow: 'cap-deploy',
          run_id: `dec09-${i}`,
        })),
      ])
    );
    // Dedicated daily marker counts (JSON_ARRAY strings coerced via query-coercion).
    queryState.set(
      'change_markers_daily',
      ok([
        { event_date: '2026-12-06', change_count: '2' },
        { event_date: '2026-12-07', change_count: '5' },
        { event_date: '2026-12-08', change_count: '5' },
        { event_date: '2026-12-09', change_count: '9' },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="home-change-marker-2026-12-06" title="2 changes applied on Dec 6"');
    expect(html).toContain('data-testid="home-change-marker-2026-12-07" title="5 changes applied on Dec 7"');
    expect(html).toContain('data-testid="home-change-marker-2026-12-08" title="5 changes applied on Dec 8"');
    expect(html).toContain('data-testid="home-change-marker-2026-12-09" title="9 changes applied on Dec 9"');
    expect(html).not.toContain('title="5 changes applied on Dec 9"');
    expect(html).not.toContain('data-testid="home-change-marker-2026-12-10"');
  });
});
