import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();
let mockKit: Record<string, unknown> = {
  workspaceUrl: 'https://example.databricks.com',
  catalog: 'test_cat',
  target: 'dev',
  valueGenieSpaceId: 'space-123',
};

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

vi.mock('@/lib/kit', () => ({
  NO_PARAMS: {},
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useKit: () => mockKit,
  workspaceLink: (_kit: unknown, p: string) => `https://example.databricks.com${p}`,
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

import { ValuePage } from './Value';

function ok<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

describe('ValuePage', () => {
  beforeEach(() => {
    queryState.clear();
    mockKit = {
      workspaceUrl: 'https://example.databricks.com',
      catalog: 'test_cat',
      target: 'dev',
      valueGenieSpaceId: 'space-123',
    };
  });

  it('renders populated state across all 5 panels with causal vs observed labels and unknown for unpriced costs', () => {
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
      ])
    );
    queryState.set(
      'value_session_outcomes',
      ok([
        {
          started_at: '2026-11-29T12:00:00Z',
          day: '2026-11-29',
          coding_agent: 'claude-code',
          sampled_cost: 1.5,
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
      'value_work_types',
      ok([
        {
          suite: 'suites/core.yaml',
          suite_slug: 'core',
          run_id: 'job-1',
          harness: 'claude-code',
          model: 'coding_default',
          variant: null,
          verdict: 'no_detectable_change',
          pass_at_1: 0.7,
          baseline_pass_at_1: 0.7,
          delta: 0,
          est_list_cost_per_success: 0.42,
          gated_at: '2026-12-01T10:00:00Z',
          card_verdict: 'Safe',
          card_costs_more: 'false',
          p50_sec: 45,
          p95_sec: 120,
          trial_count: 20,
          work_types: [],
          has_own_work: false,
        },
        {
          suite: 'suites/protein-fold.yaml',
          suite_slug: 'protein-fold',
          run_id: 'job-2',
          harness: 'claude-code',
          model: 'coding_default',
          variant: null,
          verdict: 'improvement',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.75,
          delta: 0.15,
          est_list_cost_per_success: null,
          gated_at: '2026-11-30T10:00:00Z',
          card_verdict: 'Better',
          card_costs_more: 'true',
          p50_sec: 60,
          p95_sec: 180,
          trial_count: 15,
          work_types: ['protein-folding-deploy'],
          has_own_work: true,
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
          requests_7d: 1200,
          tokens_7d: 500000,
          list_cost_7d: 140,
          cost_per_active_dev_day: 2.5,
          sessions_30d: 0,
        },
        {
          kind: 'component',
          component: 'skill: protein-fold-deploy',
          active_devs_7d: 0,
          active_dev_days_7d: 0,
          requests_7d: 0,
          tokens_7d: 0,
          list_cost_7d: null,
          cost_per_active_dev_day: null,
          sessions_30d: 25,
        },
        {
          kind: 'total_30d',
          component: 'all_sessions',
          active_devs_7d: 0,
          active_dev_days_7d: 0,
          requests_7d: 0,
          tokens_7d: 0,
          list_cost_7d: null,
          cost_per_active_dev_day: null,
          sessions_30d: 100,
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
    queryState.set(
      'custom_metrics',
      ok([
        {
          metric: 'protein_fold_deploy_clean_rate',
          work_type: 'protein-folding-deploy',
          value: 0.92,
          unit: 'ratio',
          scope: 'session',
          ref_id: 'sess-1',
          scorer_name: 'envs/prod/metrics/protein-fold-deploy-clean',
          recorded_at: '2026-12-01T10:00:00Z',
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain(
      'Controlled eval verdicts in isolated Sandboxes prove whether a change caused an improvement.'
    );
    expect(html).toContain('https://example.databricks.com/genie/rooms/space-123');
    expect(html).toContain('Causal · Sandbox eval');
    expect(html).toContain('Not evaluated');
    expect(html).toContain('Observed · may be confounded');
    expect(html).toContain('$/pass unknown');
    expect(html).not.toContain('$/pass $0.00');
    expect(html).toContain('protein-folding-deploy');
    expect(html).toContain('Costs more');
    expect(html).toContain('Observed gateway list cost');
    expect(html).toContain('skill: protein-fold-deploy');
    expect(html).toContain('/benchmarks?rule=looped&amp;harness=claude-code');
    expect(html).toContain('protein_fold_deploy_clean_rate');
    expect(html).toContain('92.0%');
    // Own-work suite appears before core.yaml
    expect(html.indexOf('protein-fold.yaml')).toBeLessThan(html.indexOf('core.yaml'));
  });

  it('renders actionable fresh-install empty states on all 5 panels and degrades cleanly when custom_metrics/session_review are missing', () => {
    queryState.set('value_session_outcomes', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'TABLE_OR_VIEW_NOT_FOUND: test_cat.cap_evals.session_review',
    });
    queryState.set('custom_metrics', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'TABLE_OR_VIEW_NOT_FOUND: test_cat.cap_evals.custom_metrics',
    });
    mockKit = { workspaceUrl: 'https://example.databricks.com', catalog: 'test_cat', target: 'dev' };

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValuePage />
      </MemoryRouter>
    );

    expect(html).toContain('https://example.databricks.com/genie');
    expect(html).toContain('No applied changes with before/after sessions yet.');
    expect(html).toContain('No own-work benchmark suites measured yet.');
    expect(html).toContain('No developer activity yet (usage rows arrive ~25–27 min after first request).');
    expect(html).toContain('No flagged failure clusters yet.');
    expect(html).toContain('No custom metrics recorded yet.');
    expect(html).not.toContain('TABLE_OR_VIEW_NOT_FOUND');
  });
});
