import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();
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

vi.mock('@/lib/kit', () => ({
  NO_PARAMS: {},
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useCatalogAndEnvParams: () => ({
    catalog: { __sqlType: 'STRING', value: 'test_cat' },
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
  };
});

import { SWR_ALLOWED_QUERY_KEYS } from '@/lib/swr-cache';
import { ValuePage } from './Value';

function ok<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

describe('ValuePage', () => {
  beforeEach(() => {
    queryState.clear();
    autoStartCalls.clear();
    retainedSnapshots.clear();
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
          card_verdict: 'Better',
          card_costs_more: 'costs more: input tokens up 30% per trial',
          p50_sec: 60,
          p95_sec: 180,
          trial_count: 15,
        },
      ])
    );
    queryState.set(
      'value_adoption_7d',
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
    expect(SWR_ALLOWED_QUERY_KEYS.has(`${'custom'}_metrics`)).toBe(false);
    expect(html).toContain('Your metrics');

    expect(html).toContain(
      'Sandbox eval verdicts compare a change with the current setup on the same tasks, so they measure its effect on those tasks.'
    );
    expect(html).not.toContain('Explore in Genie');
    expect(html).not.toContain('/genie');
    // Row-scoped causal badge: exactly 1 row in <tbody> carries Causal · Sandbox eval (linked at approval)
    // (mismatched gate_run_id !== verdict_id row must NOT get the causal badge).
    const firstTbody = html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? '';
    expect(firstTbody.match(/Causal · Sandbox eval \(linked at approval\)/g)?.length).toBe(1);
    expect(firstTbody).toContain('Not evaluated');
    expect(html).toContain('Observed · may be confounded');
    expect(html).toContain('billing lags ~1 day; recent days may be low');
    expect(html).toContain('$/pass unknown');
    expect(html).not.toContain('$/pass $0.00');
    expect(html).not.toContain('>$0.00<');
    expect(html).toContain('coding_unpriced');
    expect(html).toMatch(/coding_unpriced[\s\S]*?·\s*unknown<\/span>/);
    expect(html).toContain('protein-folding-deploy');
    expect(html).toContain('Costs more');
    expect(html).toContain('Observed gateway list cost');
    expect(html).toContain(
      'Sessions not reported by antigravity (26,723 requests carry no session id). Requests and active developers still count.'
    );
    expect(html).not.toContain('Sessions not reported by claude-code');
    expect(html).toContain('>88<');
    expect(html).toContain('skill: protein-fold-deploy');
    expect(html).toContain('/benchmarks?rule=looped&amp;harness=claude-code');
    // Own-work suite appears before core.yaml
    expect(html.indexOf('protein-fold.yaml')).toBeLessThan(html.indexOf('core.yaml'));
  });

  it('renders actionable fresh-install empty states on all 4 panels when value_table_presence is empty (no Query execution failed leak)', () => {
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

    expect(html).not.toContain('Explore in Genie');
    expect(html).not.toContain('/genie');
    expect(html).toContain('No applied changes with before/after sessions yet.');
    expect(html).toContain('No own-work benchmark suites measured yet.');
    expect(html).toContain('No developer activity yet (usage rows arrive ~25–27 min after first request).');
    expect(html).toContain('No flagged failure clusters yet.');
    expect(html).toContain('Your metrics');
    expect(html).toContain('No named benchmark metrics recorded yet.');
    expect(html).toContain('Name metrics in Benchmarks');
    expect(html).toContain('href="/benchmarks"');
    expect(html).not.toContain('Query execution failed');
  });

  it('surfaces real Query execution failed errors when tables exist in value_table_presence', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'session_review' }]));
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
    expect(html).toContain('core, admin');
    expect(html).toContain('Not evaluated');
    expect(html).toMatch(/Links appear after this release(?:&#x27;|&#39;|')s Terraform stage/);
  });

  it('shows unknown for NULL spend/dev/day, partly priced when unpriced rows > 0, and escapes invisible chars in panel a & b', () => {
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
      'value_adoption_7d',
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
    expect(html).toContain('unknown');
    expect(html).toContain('unknown → unknown');
    expect(html).not.toContain('>$0.00<');
    expect(html).toContain('partly priced');
    expect(html).toContain('chg&lt;U+200B&gt;-1');
    expect(html).toContain('note&lt;U+200B&gt;-hidden');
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

  it('renders populated Panel (e) with suite, work-type chips, n= beside score, sparkline, Fold-in 2 note, invisible-char escaping, report-only source, and never "improved"', () => {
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
          card_verdict: 'Better',
          card_better: 'true',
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
        { run_id: 'job-1', metric_name: 'schema\u200B_ok', avg_score: 0.7, trial_count: 10 },
        { run_id: 'job-2', metric_name: 'schema\u200B_ok', avg_score: 0.82, trial_count: 10 },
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
      'Named metrics are report-only. The gate judges the pass rate, not this metric. The change is from the previous run of this group.'
    );
    expect(panelEHtml).toContain('schema&lt;U+200B&gt;_ok');
    expect(panelEHtml).toContain('protein-fold.yaml');
    expect(panelEHtml).toContain('<span>claude-code</span>');
    expect(panelEHtml).toContain('<span>coding_default</span>');
    expect(panelEHtml).toContain('<span>high</span>');
    expect(panelEHtml).not.toContain('·');
    expect(panelEHtml).toContain('protein-folding-deploy');
    expect(panelEHtml).toContain('82% (n=10)');
    expect(panelEHtml).toContain('<svg');
    expect(panelEHtml).toContain('+12.0 pp on 10 trials (report-only)');
    expect(panelEHtml).not.toMatch(/improved/i);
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
    expect(panelEHtml).toContain('+25.0 pp on 12 trials (report-only)');
    expect(panelEHtml).toContain('+14.0 pp on 15 trials (report-only)');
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
    'Panel (e) always renders "<delta> on <n> trials (report-only)" and NEVER "improved" when verdict is $label',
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

      const panelEHtml = html.slice(html.indexOf('Your metrics'));
      expect(panelEHtml).toContain('72% (n=10)');
      expect(panelEHtml).toContain('+12.0 pp on 10 trials (report-only)');
      expect(panelEHtml).not.toMatch(/improved/i);
    }
  );

  it('guard: the string "improved" appears only in value-headline.ts (Better pass-rate path) and format.ts (pass-rate tooltips), never in Value.tsx, Evals.tsx, or any other client source file', () => {
    const clientSrcRoot = fileURLToPath(new URL('..', import.meta.url));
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

    const valueSrc = readFileSync(new URL('./Value.tsx', import.meta.url), 'utf8');
    const evalsSrc = readFileSync(new URL('./Evals.tsx', import.meta.url), 'utf8');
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
    'Panel (e) scopes trends and deltas to the full gate slot and never mixes across $field',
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

    expect(html).toContain('Your metrics');
    expect(html).toContain('Query execution failed');
  });

  it('renders Adoption & spend as the top panel ahead of Change, then effect', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    const headlineIdx = html.indexOf('Measured business value');
    const adoptionIdx = html.indexOf('Adoption &amp; spend');
    const changeEffectIdx = html.indexOf('Change, then effect');
    const workTypeIdx = html.indexOf('By work type');
    const struggleIdx = html.indexOf('Where agents struggle');
    const metricsIdx = html.indexOf('Your metrics');

    expect(headlineIdx).toBeGreaterThan(-1);
    expect(adoptionIdx).toBeGreaterThan(headlineIdx);
    expect(changeEffectIdx).toBeGreaterThan(adoptionIdx);
    expect(workTypeIdx).toBeGreaterThan(changeEffectIdx);
    expect(struggleIdx).toBeGreaterThan(workTypeIdx);
    expect(metricsIdx).toBeGreaterThan(struggleIdx);
    // Fresh install empty state renders single Create benchmark CTA
    expect(html).toContain('No measured engineering outcome yet.');
    expect(html).toContain('Create benchmark');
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

    // 1. card_verdict='safe' + card_better='true' renders "Better" (in both Change, then effect & By work type)
    expect(html).toContain('Better');
    // 2. card_verdict='safe' + card_better='false' renders "Safe"
    expect(html).toContain('Safe');
    // 3. Reason string "input tokens up 42% per trial" shows Costs more badge (once in headline, once in By work type),
    //    while "no rise in input tokens per trial" does NOT
    const byWorkTypeHtml = html.slice(html.indexOf('By work type'));
    expect(byWorkTypeHtml.match(/Costs more/g) ?? []).toHaveLength(1);
    const headlineHtml = html.slice(html.indexOf('Measured business value'), html.indexOf('Adoption &amp; spend'));
    expect(headlineHtml.match(/Costs more/g) ?? []).toHaveLength(1);
    // 4. Gate valid_trials (24, 18) takes precedence over raw harbor_trials count (27, 20)
    expect(html).toContain('measured on 24 trials');
    expect(html).toContain('measured on 18 trials');
    expect(html).not.toContain('measured on 27 trials');
    expect(html).not.toContain('measured on 20 trials');

    // 5. O-1 Headline renders Better with "improved", Safe with co-owner non-proven wording, exact cost/time labels, and linked change
    expect(html).toContain('Measured business value');
    expect(html).toContain('agents improved from 58% to 84% (+26 pts), measured on 24 trials across 8 tasks.');
    expect(html).toContain('Est. list cost per solved task: $0.18');
    expect(html).toContain('Median agent time per task: 2m 10s');
    expect(html).toContain('Linked to change chg-better-1');
    expect(html).toContain(
      'the pass rate was 80% against 78% before (+2 pts), measured on 18 trials across 6 tasks. That&#x27;s within the margin, so it isn&#x27;t a proven gain yet. Verdict: Safe (no worse).'
    );
    expect(html).toContain('Est. list cost per solved task: unknown');
  });

  it('O-4b: drops weighted pass@1 and prints verdict numbers when bases disagree on Change-then-effect and By-work-type (both real fixtures), while keeping agreeing rows', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'harbor_gate_results' }, { table_name: 'ci_runs_change_id' }])
    );
    queryState.set('value_adoption_7d', ok([]));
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
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: null,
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
          card_verdict: 'broken',
          card_better: 'false',
          card_costs_more: null,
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

    const changeEffectHtml = html.slice(html.indexOf('Change, then effect'), html.indexOf('By work type'));
    // Mixed-basis rows in "Change, then effect" must NEVER print weighted 75% or 72% beside +4.0 / +2.0 pts
    expect(changeEffectHtml).not.toContain('75%');
    expect(changeEffectHtml).not.toContain('72%');
    expect(changeEffectHtml).toContain('+4.0 pts vs baseline (per-task mean)');
    expect(changeEffectHtml).toContain('+2.0 pts vs baseline (per-task mean)');
    // Agreeing row preserves pass@1 84% (+0.08)
    expect(changeEffectHtml).toContain('pass@1 84% (+0.08)');

    const byWorkTypeHtml = html.slice(html.indexOf('By work type'));
    // Mixed-basis cards in "By work type" drop 75% and 72% and show delta, 95% interval, and smallest detectable change
    expect(byWorkTypeHtml).not.toContain('75%');
    expect(byWorkTypeHtml).not.toContain('72%');
    expect(byWorkTypeHtml).toContain('+4.0 pts');
    expect(byWorkTypeHtml).toContain('95% interval -7.3 pts to +15.3 pts');
    expect(byWorkTypeHtml).toContain('smallest detectable ±15.5 pts');
    expect(byWorkTypeHtml).toContain('+2.0 pts');
    expect(byWorkTypeHtml).toContain('95% interval -10.5 pts to +14.5 pts');
    expect(byWorkTypeHtml).toContain('smallest detectable ±17.2 pts');
    // Agreeing suite card preserves 84% and +0.08 vs baseline
    expect(byWorkTypeHtml).toContain('84%');
    expect(byWorkTypeHtml).toContain('+0.08 vs baseline');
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

    // Value suite renders across Headline, Panel (a), Panel (b), and Panel (e) with explicit n, cost=unknown (never $0), seed note (F3), and cross-time caveat
    expect(html).toContain('prod-value.yaml');
    expect(html).toContain('value_metric_ok');
    expect(html).toContain('n=16 tasks (80 trials)');
    expect(html).toContain('n=16 tasks');
    expect(html).toContain('measured on 80 trials');
    expect(html).toContain('random sample of your sessions (seed 42)');
    expect(html).toContain('Est. list cost per solved task: unknown');
    expect(html).toContain('$/pass unknown');
    expect(html).not.toContain('$0.00');
    expect(html).toContain(
      'Cross-time comparison against stored baseline; unbiased value claims require a same-window Measure it first launch.'
    );
    // F1 + F3: populated headline also shows the query-sourced non-value counts line (all time) and never overclaims random sampling
    expect(html).toContain('Only suites labelled value appear here.');
    expect(html).not.toContain('Only random-sampled value suites appear');
    expect(html).toContain('11 earlier eval runs and 6 guard or diagnostic runs (all time) are on the Evals page');

    // Panel (a) shows diagnostic linked change honestly as Non-value suite (diagnostic), never a causal value claim
    const changeEffectHtml = html.slice(html.indexOf('Change, then effect'), html.indexOf('By work type'));
    expect(changeEffectHtml.match(/Causal · Sandbox eval \(linked at approval\)/g)).toHaveLength(1);
    expect(changeEffectHtml).toContain('Non-value suite (diagnostic)');
    expect(changeEffectHtml).toContain('Excluded from Value page');
    expect(changeEffectHtml).not.toContain('95%');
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
    // Single button in ValueHeadlineCard empty state: "Build a value suite from your sessions" -> /evals#build-value-suite
    expect(htmlNonZero).toContain('Build a value suite from your sessions');
    expect(htmlNonZero).toMatch(/data-testid="value-headline-build-value-suite"[^>]*href="\/evals#build-value-suite"/);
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

    // Case 3: Value row WITHOUT sample_seed must NOT claim "random sample of your sessions (seed ...)"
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
    expect(htmlNoSeed).toContain('handpicked.yaml');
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
      'value_adoption_7d',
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

    // 15889 / 48379 = 32.8% -> 33%, 10698 / 48379 = 22.1% -> 22%, etc. (never 0% from string concat!)
    expect(html).toContain('33%');
    expect(html).toContain('22%');
    expect(html).toContain('16%');
    expect(html).toContain('13%');
    expect(html).toContain('11%');
    expect(html).toContain('5%');
    expect(html).not.toContain('0% · $34.26');
    expect(html).not.toContain('0% · $1,875.52');
    // Multi-row string sums must add numerically, not concatenate ("030001622")
    expect(html).toContain('4,622');
    expect(html).toContain('8,767 requests (24h)');
    expect(html).toContain('95%');
  });

  it('D5b: computes Change, then effect pre/post n, Done share, and Cost / done when value_session_outcomes arrives as JSON_ARRAY strings', () => {
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'ci_runs_change_id' }, { table_name: 'harbor_gate_results' }, { table_name: 'session_review' }])
    );
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-02T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'prod',
          change_id: 'chg-string-outcomes',
          commit_sha: 'abcdef1234567',
          plan_add: '1',
          plan_change: '2',
          plan_delete: '0',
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
          pre_sessions: '12',
          pre_active_devs: '3',
          post_sessions: '15',
          post_active_devs: '4',
        },
      ])
    );
    // Real Databricks JSON_ARRAY wire shape: INT/DOUBLE columns arrive as strings!
    queryState.set(
      'value_session_outcomes',
      ok([
        // Pre-window (2 rows -> 3 + 2 = 5 judged, 2 + 2 = 4 done -> 80%, cost 4.50 + 3.50 = 8.00 -> $2.00/done)
        { started_at: '2026-11-30T10:00:00Z', sampled_judged: '3', sampled_done: '2', sampled_cost: '4.50' },
        { started_at: '2026-12-01T10:00:00Z', sampled_judged: '2', sampled_done: '2', sampled_cost: '3.50' },
        // Post-window (2 rows -> 6 + 4 = 10 judged, 5 + 4 = 9 done -> 90%, cost 9.00 + 9.00 = 18.00 -> $2.00/done)
        { started_at: '2026-12-03T10:00:00Z', sampled_judged: '6', sampled_done: '5', sampled_cost: '9.00' },
        { started_at: '2026-12-04T10:00:00Z', sampled_judged: '4', sampled_done: '4', sampled_cost: '9.00' },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // Must sum numerically (5 and 10, NOT "032" / "064") and compute cost ($2.00, NOT "unknown")
    expect(html).toContain('n=5 → 10');
    expect(html).toContain('80% → 90%');
    expect(html).toContain('$2.00 → $2.00');
    expect(html).not.toContain('unknown → unknown');
  });

  it('D5b: keeps null, empty-string, and non-numeric cost cells as "unknown" (never $0.00)', () => {
    queryState.set(
      'service_usage_7d',
      ok([
        { service_name: 'system.ai.unpriced-null', requests: '100', list_cost: null, currency_code: null },
        { service_name: 'system.ai.unpriced-empty', requests: '100', list_cost: '', currency_code: null },
        { service_name: 'system.ai.unpriced-bad', requests: '100', list_cost: 'N/A', currency_code: null },
      ])
    );
    queryState.set(
      'value_table_presence',
      ok([{ table_name: 'ci_runs_change_id' }, { table_name: 'harbor_gate_results' }, { table_name: 'session_review' }])
    );
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-02T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'prod',
          change_id: 'chg-null-cost',
          commit_sha: 'abcdef1234567',
          plan_add: '0',
          plan_change: '1',
          plan_delete: '0',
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
          pre_sessions: '2',
          pre_active_devs: '1',
          post_sessions: '2',
          post_active_devs: '1',
        },
      ])
    );
    queryState.set(
      'value_session_outcomes',
      ok([
        { started_at: '2026-12-01T10:00:00Z', sampled_judged: '2', sampled_done: '2', sampled_cost: null },
        { started_at: '2026-12-03T10:00:00Z', sampled_judged: '2', sampled_done: '2', sampled_cost: '' },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain('33% · unknown');
    expect(html).not.toContain('$0.00');
    expect(html).toContain('n=2 → 2');
    expect(html).toContain('unknown → unknown');
  });

  it('Empty-section collapse: renders 1-line compact bars for empty Value sections and collapses unevaluated no-live-data changes into an expandable summary', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'ci_runs_change_id' }]));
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

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // Honest empty Value headline words stay intact
    expect(html).toContain('No measured engineering outcome yet.');
    // Empty sections render compact 1-line bars instead of full panels
    expect(html).toContain('data-testid="value-empty-adoption"');
    expect(html).toContain('data-testid="value-empty-work-types"');
    expect(html).toContain('data-testid="value-empty-struggle"');
    expect(html).toContain('data-testid="value-empty-metrics"');
    expect(html).toContain('not measured yet');
    // Unevaluated rows with no live data collapse into expandable "2 changes not yet evaluated"
    expect(html).toContain('data-testid="unevaluated-changes-collapse"');
    expect(html).not.toMatch(/<details open=""[^>]*data-testid="unevaluated-changes-collapse"/);
    expect(html).toContain('2 changes not yet evaluated');
  });

  it('F2: unevaluatedNoLive is the exact complement of evaluatedOrLive so a NaN or negative-count row can never fall out of both lists', () => {
    queryState.set('value_table_presence', ok([{ table_name: 'ci_runs_change_id' }]));
    queryState.set(
      'value_change_effects',
      ok([
        {
          recorded_at: '2026-12-03T10:00:00Z',
          workflow: 'cap-deploy',
          target: 'prod',
          change_id: 'chg-nan-odd',
          commit_sha: '3333333',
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
          pre_sessions: Number.NaN,
          pre_active_devs: -1,
          post_sessions: Number.NaN,
          post_active_devs: 0,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="unevaluated-changes-collapse"');
    expect(html).toContain('1 change not yet evaluated');
    expect(html).toContain('chg-nan-odd');
  });

  it('repro control: sums real JSON_ARRAY string wire rows from sessions_7d to 14 (excluding SERVICE_PRINCIPAL rows)', () => {
    queryState.set(
      'value_adoption_7d',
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

    expect(html).toContain(
      'Observed (last 7 days): 1 active developer · 14 sessions · $677.44 per active developer-day.'
    );
    expect(html).not.toContain('4,622');
    expect(html).not.toContain('0 sessions');
  });

  it('sessions_7d loading race: shows loading state (never 0) in Sessions (7d) and observed headline while sessions_7d is in flight', () => {
    queryState.set(
      'value_adoption_7d',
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
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    // Must never fabricate "0" / "0 sessions" while sessions_7d has not finished yet.
    expect(html).not.toContain('1 active developer · 0 sessions');
    expect(html).not.toMatch(/Sessions \(7d\)[\s\S]*?>0</);
    expect(html).toContain('1 active developer · loading sessions…');
    expect(html).toContain('Loading sessions…');
  });

  it('sessions_7d error honesty: renders unknown (never 0) in Sessions (7d) and observed headline when sessions_7d fails', () => {
    queryState.set(
      'value_adoption_7d',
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
    expect(html).not.toContain('1 active developer · 0 sessions');
    expect(html).not.toMatch(/Sessions \(7d\)[\s\S]*?>0</);
    expect(html).toContain('1 active developer · sessions unknown');
    expect(html).toContain('Sessions query unavailable');
    expect(html).toContain('>Unknown<');
  });

  it('sessions_7d error with SWR cache: KPI tile and observed headline agree on cached count with as-of freshness', () => {
    queryState.set(
      'value_adoption_7d',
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

    // Both headline and Sessions (7d) KPI tile agree on the cached count (14) with its "as of 4m ago" freshness.
    expect(html).toContain(
      'Observed (last 7 days): 1 active developer · 14 sessions (as of 4m ago) · $677.44 per active developer-day.'
    );
    expect(html).toMatch(/Sessions \(7d\)[\s\S]*?as of 4m ago[\s\S]*?>14</);
    expect(html).toContain('Showing cached sessions (refresh failed)');
    expect(html).not.toMatch(/Sessions \(7d\)[\s\S]*?>unknown</);
    expect(html).not.toContain('sessions unknown');
  });

  it('Step 3 R1 & N1: ranks silent harnesses by request count without undercounting total/overflow, keeps Adoption & spend chip Observed always, and shows Partial caution dot + "some models unpriced" under the spend stat only when partly priced', () => {
    // Branch 1: fully priced (unpriced_cost_rows_7d = 0) + 5 silent harnesses out of order
    queryState.set(
      'value_adoption_7d',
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
    const pricedSpendIdx = pricedHtml.indexOf('Spend / active dev / day');
    const pricedGwIdx = pricedHtml.indexOf('24h gateway success');
    expect(pricedHtml.slice(pricedSpendIdx, pricedGwIdx)).not.toContain('bg-warning');
    // R1: 5 silent harnesses -> top 3 ranked by request count (500, 400, 200), total badge = 5, "2 more" -> /usage?view=fleet
    expect(pricedHtml).toContain('>5<');
    expect(pricedHtml).toContain('href="/usage?view=fleet"');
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
      'value_adoption_7d',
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
    const spendIdx = partlyPricedHtml.indexOf('Spend / active dev / day');
    const gwIdx = partlyPricedHtml.indexOf('24h gateway success');
    const spendStatHtml = partlyPricedHtml.slice(spendIdx, gwIdx);
    expect(spendStatHtml).toContain('bg-warning');
    expect(spendStatHtml).toContain('some models unpriced');
    expect(spendStatHtml).toContain('partly priced');
  });
});
