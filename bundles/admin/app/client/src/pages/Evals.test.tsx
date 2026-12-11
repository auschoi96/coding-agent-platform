import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';

const queryState = new Map<string, Record<string, unknown>>();
const queryAutoStartCalls = new Map<string, Array<boolean | undefined>>();
const queryParamCalls = new Map<string, unknown[]>();
const jsonState = new Map<string, unknown>();

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      if (tag === 'button')
        return (
          <button type="button" data-testid={testId} onClick={rest.onClick as (() => void) | undefined}>
            {children}
          </button>
        );
      if (tag === 'span') return <span data-testid={testId}>{children}</span>;
      if (tag === 'table') return <table data-testid={testId}>{children}</table>;
      if (tag === 'thead') return <thead data-testid={testId}>{children}</thead>;
      if (tag === 'tbody') return <tbody data-testid={testId}>{children}</tbody>;
      if (tag === 'tr') return <tr data-testid={testId}>{children}</tr>;
      if (tag === 'th') return <th data-testid={testId}>{children}</th>;
      if (tag === 'td') return <td data-testid={testId}>{children}</td>;
      return <div data-testid={testId}>{children}</div>;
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
    Checkbox: passthrough('span'),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Label: passthrough('span'),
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
    Tabs: passthrough('div'),
    TabsContent: passthrough('div'),
    TabsList: passthrough('div'),
    TabsTrigger: passthrough('button'),
    Tooltip: passthrough('div'),
    TooltipContent: passthrough('div'),
    TooltipTrigger: passthrough('span'),
  };
});

vi.mock('@/lib/kit', () => ({
  NO_PARAMS: {},
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useKit: () => ({ workspaceUrl: 'https://example.databricks.com', catalog: 'test_cat', target: 'dev' }),
  useJson: (path: string | null) => ({
    data: path !== null && jsonState.has(path) ? jsonState.get(path) : [],
    loading: false,
    error: null,
    nextAction: null,
    reload: () => {},
  }),
  workspaceLink: (_kit: unknown, p: string) => `https://example.databricks.com${p}`,
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string, params?: unknown, options?: { autoStart?: boolean }) => {
    queryAutoStartCalls.set(queryKey, [...(queryAutoStartCalls.get(queryKey) ?? []), options?.autoStart]);
    queryParamCalls.set(queryKey, [...(queryParamCalls.get(queryKey) ?? []), params]);
    return (
      queryState.get(queryKey) ?? {
        data: [],
        loading: false,
        warming: false,
        refreshing: false,
        asOf: null,
        error: null,
      }
    );
  },
  useSwrReviewQueue: () => ({
    row: null,
    created: false,
    loading: false,
    warming: false,
    refreshing: false,
    asOf: null,
    error: null,
  }),
}));

import { isClaudeCodeCandidateModelRow, isCodexOnlyModelRow } from '@/lib/measure-candidate';
import { EvalsPage, isPromotableRun, isShakedownVariant } from './Evals';

function okState<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

describe('EvalsPage (III-4 & III-6)', () => {
  it('renders p50/p95 duration, $/pass (unknown when unpriced, never $0), Costs more badge, and no Pareto chart', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 10, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 5, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-101',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: '',
          suite: 'suites/smoke.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.8,
          delta: 0,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-11-30T00:00:00Z',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'costs more: +32% input tokens',
          card_margin: '0.10',
          card_comparison: 'job-101',
          card_arm: 'current',
        },
        {
          run_id: 'job-101-v2',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: 'arm:v2',
          suite: 'suites/smoke.yaml',
          trigger: 'one_time',
          verdict: 'improvement',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.8,
          delta: 0.1,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: 1.45,
          gated_at: '2026-11-30T00:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'no rise in input tokens per trial',
          card_margin: '0.10',
          card_comparison: 'job-101',
          card_arm: 'v2',
        },
      ])
    );
    queryState.set(
      'eval_arm_latency',
      okState([
        { run_id: 'job-101', p50_sec: 45, p95_sec: 130, trial_count: 10 },
        { run_id: 'job-101-v2', p50_sec: 75, p95_sec: 210, trial_count: 10 },
      ])
    );
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );

    // Kit §9.4: list omits duration/cost columns (moving them to detail view), keeps Costs more badge and never $0 or Pareto.
    expect(html).not.toContain('$0');
    expect((html.match(/Costs more/g) ?? []).length).toBeGreaterThanOrEqual(2);
    const tbodyHtml = html.slice(html.indexOf('<tbody'));
    expect(tbodyHtml).toContain('Costs more');
    expect(html.toLowerCase()).not.toContain('pareto');

    // Durations (p50/p95) and $/pass (unknown when unpriced, never $0) render on MeasurementDetailView.
    const detailUnpriced = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-101']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailUnpriced).toContain('45s / 2m 10s');
    expect(detailUnpriced).toContain('unknown');
    expect(detailUnpriced).not.toContain('$0');

    const detailPriced = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-101-v2']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailPriced).toContain('1m 15s / 3m 30s');
    expect(detailPriced).toContain('$1.45');
  });

  it('R2: renders relocated Where agents struggle panel directly on Evals (empty state and populated Turn into a benchmark links)', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 0, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 0, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('gate_results', okState([]));
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('value_table_presence', okState([]));
    queryState.set('session_failure_clusters', okState([]));

    const emptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );

    expect(emptyHtml).toContain('id="where-agents-struggle"');
    expect(emptyHtml).toContain('Where agents struggle');
    expect(emptyHtml).toContain('No flagged failure clusters yet');
    expect(emptyHtml).not.toContain('View on Value');

    queryState.set('value_table_presence', okState([{ table_name: 'session_review' }]));
    queryState.set(
      'session_failure_clusters',
      okState([
        {
          rule: 'tool_loop',
          harness: 'claude-code',
          tool_signature: 'bash -> grep -> bash',
          session_count: 6,
          latest_at: '2026-12-03T10:00:00Z',
        },
      ])
    );

    const populatedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );

    expect(populatedHtml).toContain('Where agents struggle');
    expect(populatedHtml).toContain('tool_loop');
    expect(populatedHtml).toContain('claude-code');
    expect(populatedHtml).toContain('Turn into a benchmark');
    expect(populatedHtml).toContain('/benchmarks?rule=tool_loop&amp;harness=claude-code');
  });

  it('fresh install, no data: renders clean empty states for empty harbor_trials and harbor_gate_results', () => {
    queryState.set('integrity_summary', okState([]));
    queryState.set('quality_summary', okState([]));
    queryState.set('gate_results', okState([]));
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('value_table_presence', okState([]));
    queryState.set('session_failure_clusters', okState([]));

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );

    expect(html).toContain('Where agents struggle');
    expect(html).not.toContain('$0');
    expect(html).not.toContain('metric.');
  });

  it('renders arm metric.* scores with n=<trial_count> and "<diff> vs current on <n> trials (report-only)" (never "improved" or "measured on")', () => {
    queryState.set('integrity_summary', okState([]));
    queryState.set('quality_summary', okState([]));
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-100',
          harness: 'claude-code',
          model: 'anthropic/cat.cap_gateway.coding_default',
          variant: null,
          suite: 'suites/own.yaml',
          trigger: 'one_time',
          verdict: 'no_baseline',
          reasons: [],
          mde: null,
          pass_at_1: 0.5,
          baseline_pass_at_1: null,
          delta: null,
          valid_trials: 4,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T00:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: null,
          card_margin: '0.1',
          card_comparison: 'job-100',
          card_arm: 'current',
        },
        {
          run_id: 'job-100-cand',
          harness: 'claude-code',
          model: 'anthropic/cat.cap_gateway.coding_default',
          variant: 'arm:cand',
          suite: 'suites/own.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.25,
          pass_at_1: 0.75,
          baseline_pass_at_1: 0.5,
          delta: 0.25,
          valid_trials: 4,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T00:01:00Z',
          card_verdict: 'worse',
          card_better: 'false',
          card_costs_more: null,
          card_margin: '0.1',
          card_comparison: 'job-100',
          card_arm: 'cand',
        },
      ])
    );
    queryState.set(
      'eval_run_metrics',
      okState([
        { run_id: 'job-100', metric_name: 'schema_ok', avg_score: 0.5, trial_count: 4 },
        { run_id: 'job-100-cand', metric_name: 'schema_ok', avg_score: 0.75, trial_count: 4 },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );

    // Kit §9.4: measurement list shows one checks summary line + "Show the checks" link (never "improved" or "measured on").
    expect(html).toContain('1 check, report-only.');
    expect(html).toContain('1 differs between the arms.');
    expect(html).toContain('Show the checks');
    expect(html).not.toContain('measured on 4 trials');
    expect(html).not.toMatch(/improved/i);
  });

  it.each([
    { label: 'Better', verdict: 'improvement', cardVerdict: 'better', cardBetter: 'true' },
    { label: 'Safe', verdict: 'no_detectable_change', cardVerdict: 'safe', cardBetter: 'false' },
    { label: 'no_breakage', verdict: 'no_detectable_change', cardVerdict: 'no_breakage', cardBetter: 'false' },
    { label: 'inconclusive', verdict: 'no_detectable_change', cardVerdict: 'inconclusive', cardBetter: 'false' },
    { label: 'incomplete', verdict: 'no_detectable_change', cardVerdict: 'incomplete', cardBetter: 'false' },
  ] as const)(
    'uses "<diff> vs current on <n> trials (report-only)" and never "improved" for positive and negative diffs when verdict is $label',
    ({ verdict, cardVerdict, cardBetter }) => {
      queryState.set('integrity_summary', okState([]));
      queryState.set('quality_summary', okState([]));
      queryState.set('eval_arm_latency', okState([]));
      queryState.set('eval_runs', okState([]));
      queryState.set('session_failure_clusters', okState([]));
      queryState.set(
        'gate_results',
        okState([
          {
            run_id: 'job-200',
            harness: 'claude-code',
            model: 'anthropic/cat.cap_gateway.coding_default',
            variant: null,
            suite: 'suites/own.yaml',
            trigger: 'one_time',
            verdict: 'no_baseline',
            reasons: [],
            mde: null,
            pass_at_1: 0.5,
            baseline_pass_at_1: null,
            delta: null,
            valid_trials: 6,
            excluded_trials: 0,
            est_list_cost_per_success: null,
            gated_at: '2026-12-01T00:00:00Z',
            card_verdict: 'incomplete',
            card_better: 'false',
            card_costs_more: null,
            card_margin: '0.1',
            card_comparison: 'job-200',
            card_arm: 'current',
          },
          {
            run_id: 'job-200-cand',
            harness: 'claude-code',
            model: 'anthropic/cat.cap_gateway.coding_default',
            variant: 'arm:cand',
            suite: 'suites/own.yaml',
            trigger: 'one_time',
            verdict,
            reasons: [],
            mde: 0.25,
            pass_at_1: 0.75,
            baseline_pass_at_1: 0.5,
            delta: 0.25,
            valid_trials: 6,
            excluded_trials: 0,
            est_list_cost_per_success: null,
            gated_at: '2026-12-01T00:01:00Z',
            card_verdict: cardVerdict,
            card_better: cardBetter,
            card_costs_more: null,
            card_margin: '0.1',
            card_comparison: 'job-200',
            card_arm: 'cand',
          },
        ])
      );
      queryState.set(
        'eval_run_metrics',
        okState([
          { run_id: 'job-200', metric_name: 'schema_ok', avg_score: 0.5, trial_count: 6 },
          { run_id: 'job-200-cand', metric_name: 'schema_ok', avg_score: 0.75, trial_count: 6 },
          { run_id: 'job-200', metric_name: 'lint_ok', avg_score: 0.8, trial_count: 6 },
          { run_id: 'job-200-cand', metric_name: 'lint_ok', avg_score: 0.7, trial_count: 6 },
        ])
      );

      const html = renderToStaticMarkup(
        <MemoryRouter>
          <EvalsPage />
        </MemoryRouter>
      );

      // Kit §9.4 + Austin R3: valid comparisons summarize differing report-only checks; Incomplete withholds between-arm differences.
      expect(html).toContain('2 checks, report-only.');
      expect(html).toContain('Show the checks');
      if (cardVerdict === 'incomplete') {
        expect(html).not.toContain('differ between the arms');
        expect(html).toContain('75%');
        expect(html).toContain('descriptive, not a verdict');
      } else {
        expect(html).toContain('2 differ between the arms.');
      }
      expect(html).not.toContain('measured on 6 trials');
      expect(html).not.toMatch(/improved/i);
    }
  );

  it('O-4b: drops weighted pass@1 in Latest Gate Verdict card and gate history rows when bases disagree (both real fixtures), while keeping agreeing rows', () => {
    queryState.set('integrity_summary', okState([]));
    queryState.set('quality_summary', okState([]));
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set(
      'gate_results',
      okState([
        // Latest row: repaired S10 fixture (0.7500 / 0.7167 / +0.040, MDE 0.155)
        {
          run_id: 'job-1048432619638479',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: null,
          suite: 'suites/calibrated.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.155,
          pass_at_1: 0.75,
          baseline_pass_at_1: 0.7167,
          delta: 0.04,
          valid_trials: 18,
          excluded_trials: 0,
          est_list_cost_per_success: 0.42,
          gated_at: '2026-12-03T00:35:00Z',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: null,
          card_margin: '0.10',
          card_comparison: null,
          card_arm: null,
          pass_at_1_basis: 'weighted_legacy',
        },
        // Broken-run fixture (0.7167 / 0.7167 / +0.020, MDE 0.172)
        {
          run_id: 'job-broken-opus',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: null,
          suite: 'suites/calibrated.yaml',
          trigger: 'one_time',
          verdict: 'broken',
          reasons: ['grader_access'],
          mde: 0.172,
          pass_at_1: 0.7167,
          baseline_pass_at_1: 0.7167,
          delta: 0.02,
          valid_trials: 18,
          excluded_trials: 0,
          est_list_cost_per_success: 0.41,
          gated_at: '2026-12-03T00:14:00Z',
          card_verdict: 'broken',
          card_better: 'false',
          card_costs_more: null,
          card_margin: '0.10',
          card_comparison: null,
          card_arm: null,
          pass_at_1_basis: 'weighted_legacy',
        },
        // Agreeing unweighted post-switch fixture (0.9 / 0.8 / +0.1)
        {
          run_id: 'job-agree-eval',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: null,
          suite: 'suites/smoke.yaml',
          trigger: 'one_time',
          verdict: 'improvement',
          reasons: [],
          mde: 0.08,
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.8,
          delta: 0.1,
          valid_trials: 20,
          excluded_trials: 0,
          est_list_cost_per_success: 0.3,
          gated_at: '2026-12-01T10:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          card_margin: '0.10',
          card_comparison: null,
          card_arm: null,
          pass_at_1_basis: 'unweighted',
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );

    // Pre-switch weighted_legacy rows explicitly label pass@1 as work-type weighted (older gate) and print unweighted delta
    expect(html).toContain('work-type weighted (older gate)');
    expect(html).toContain('vs baseline (per-task mean)');
    expect(html).toContain('+4.0 pts');
    expect(html).toContain('±15.5 pts');
    expect(html).toContain('+2.0 pts');
    expect(html).toContain('±17.2 pts');
    // Post-switch unweighted row preserves 90% and +0.10 cleanly
    expect(html).toContain('90%');
    expect(html).toContain('+0.10');
  });

  it('E8: renders the 3-line MeasurementGroupCard on EvalsPage when gate_results rows carry measurement_group + suite_role', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 40, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 0, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-e8-val',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_opus',
          variant: '',
          suite: 'suites/value-random-16.yaml',
          trigger: 'one_time',
          verdict: 'improvement',
          reasons: [],
          mde: 0.08,
          pass_at_1: 0.84,
          baseline_pass_at_1: 0.7,
          delta: 0.14,
          ci_low: 0.032,
          ci_high: 0.248,
          tasks: 16,
          stable_tasks_broken: [],
          valid_trials: 80,
          excluded_trials: 0,
          est_list_cost_per_success: 0.25,
          gated_at: '2026-12-03T18:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          card_margin: '0.10',
          card_broken: 'no',
          card_broken_kinds: null,
          card_comparison: null,
          card_arm: null,
          measurement_group: 'act-e8-1',
          suite_role: 'value',
          launch_mode: 'measure_first',
          pre_registered_claim: 'better',
          planned_power: '0.82',
          guard_catch_15pt: null,
          sample_seed: '42',
          sample_draws: '1',
          measurement_group_roles: 'value,guard',
          false_approve_rate: null,
          false_block_rate: null,
          guard_false_alarm_rate: null,
          card_tie_kind: null,
          card_tie_task: null,
          card_tie_score: null,
          card_tie_n: null,
          card_tie_n_min: null,
          card_tie_margin_points: null,
        },
        {
          run_id: 'job-e8-grd',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_opus',
          variant: '',
          suite: 'suites/guard.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.05,
          pass_at_1: 1.0,
          baseline_pass_at_1: 1.0,
          delta: 0,
          ci_low: -0.02,
          ci_high: 0.02,
          tasks: 8,
          stable_tasks_broken: [],
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: 0.1,
          gated_at: '2026-12-03T17:59:00Z',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: null,
          card_margin: '0.10',
          card_broken: 'no',
          card_broken_kinds: null,
          card_comparison: null,
          card_arm: null,
          measurement_group: 'act-e8-1',
          suite_role: 'guard',
          launch_mode: 'measure_first',
          pre_registered_claim: 'better',
          planned_power: null,
          guard_catch_15pt: '0.82',
          sample_seed: null,
          sample_draws: null,
          measurement_group_roles: 'value,guard',
          false_approve_rate: null,
          false_block_rate: null,
          guard_false_alarm_rate: null,
          card_tie_kind: null,
          card_tie_task: null,
          card_tie_score: null,
          card_tie_n: null,
          card_tie_n_min: null,
          card_tie_margin_points: null,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('act-e8-1');
    expect(html).toContain('1. Decision (value):');
    expect(html).toContain('Value Δ = +14.0 points [+3.2, +24.8]');
    expect(html).toContain('2. Guard:');
    expect(html).toContain('no breakage detected (catches a 15-point easy-task drop about 82% of the time)');
    expect(html).toContain('3. Diagnostic:');
    expect(html).toContain('Approve-eligible');
  });

  it('22:09Z OBO fail-soft: renders Evals cleanly when partial_group_launches fails with PERMISSION_DENIED, hides incomplete banner, and shows Waiting approver hint', () => {
    queryState.clear();
    queryState.set('integrity_summary', okState([{ trials_scanned: 4, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 4, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('partial_group_launches', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'PERMISSION_DENIED: User does not have SELECT on cap_obs.app_actions_v1',
    });
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-part-1',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: 'candidate',
          suite: 'suites/value.yaml',
          trigger: 'one_time',
          verdict: 'improvement',
          reasons: [],
          mde: 0.08,
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.71,
          delta: 0.14,
          ci_low: 0.032,
          ci_high: 0.248,
          tasks: 20,
          stable_tasks_broken: [],
          valid_trials: 100,
          excluded_trials: 0,
          est_list_cost_per_success: 0.4,
          gated_at: '2026-12-03T18:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          card_margin: '0.10',
          card_broken: 'no',
          card_broken_kinds: null,
          card_comparison: null,
          card_arm: null,
          measurement_group: 'act-partial-obo',
          suite_role: 'value',
          launch_mode: 'measure_first',
          pre_registered_claim: 'better',
          planned_power: '0.85',
          guard_catch_15pt: null,
          sample_seed: 'seed-1',
          sample_draws: '1',
          measurement_group_roles: 'value,guard',
          false_approve_rate: '0.01',
          false_block_rate: '0.05',
          guard_false_alarm_rate: '0.02',
          card_tie_kind: null,
          card_tie_task: null,
          card_tie_score: null,
          card_tie_n: null,
          card_tie_n_min: null,
          card_tie_margin_points: null,
        },
      ])
    );

    const htmlUnreadable = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(htmlUnreadable).toContain('act-partial-obo');
    expect(htmlUnreadable).not.toContain('PERMISSION_DENIED');
    expect(htmlUnreadable).not.toContain('Group incomplete:');
    expect(htmlUnreadable).not.toContain('Approve-eligible');
    expect(htmlUnreadable).toContain(
      'Waiting: if this doesn&#x27;t change, an approver can see whether a suite failed to start'
    );

    // When an approver CAN read partial_group_launches, the exact partial-launch incomplete banner renders.
    queryState.set(
      'partial_group_launches',
      okState([
        {
          measurement_group: 'act-partial-obo',
          partial_launch_summary:
            'partial_failed_role=guard partial_started_runs=job-part-1 partial_cancelled_runs=job-part-1 partial_cancel_failed=none',
        },
      ])
    );
    const htmlReadable = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(htmlReadable).toContain('Group incomplete: guard failed to start; job-part-1 cancelled.');
    expect(htmlReadable).not.toContain('Approve-eligible');
  });
});

import { escapeInvisibleChars as _escapeInvisibleLensCf } from '../lib/format';
import { coerceAnalyticsRows } from '../lib/query-coercion';
describe('escapeInvisibleChars Cf coverage (U+FFF9)', () => {
  it('escapes Cf characters outside Default_Ignorable_Code_Point such as U+FFF9', () => {
    expect(_escapeInvisibleLensCf('flag\ufff9x')).toBe('flag<U+FFF9>x');
  });
});

describe('D5c(b): Evals rendering of JSON-text ARRAY reasons', () => {
  it('coerces gate_results JSON-text reasons and renders clean reason lines instead of raw ["..."] JSON', () => {
    queryState.set('integrity_summary', okState([]));
    queryState.set('quality_summary', okState([]));
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_runs', okState([]));
    const coerced = coerceAnalyticsRows('gate_results', [
      {
        run_id: 'job-json-reasons-1',
        harness: 'claude-code',
        model: 'system.ai.claude-sonnet-4-5',
        suite: 'suites/starter.yaml',
        variant: 'candidate',
        trigger: 'manual',
        verdict: 'regression',
        reasons: '["pass@1 dropped 25pp below baseline","stable task extract-elf failed"]',
        stable_tasks_broken: '["extract-elf"]',
        mde: '0.15',
        pass_at_1: '0.50',
        baseline_pass_at_1: '0.75',
        delta: '-0.25',
        ci_low: '-0.40',
        ci_high: '-0.10',
        tasks: '10',
        valid_trials: '30',
        excluded_trials: '0',
        gated_at: '2026-12-04T04:00:00Z',
        comparison: null,
        arm: null,
        est_list_cost_per_success: '0.50',
        card_verdict: 'broken',
        card_better: 'false',
        card_costs_more: 'false',
        card_broken_kinds: 'stable_task',
        card_incomplete_kinds: '',
        card_margin: '0.10',
        card_basis: 'ci',
        measurement_group: null,
        suite_role: 'guard',
        launch_mode: null,
        pre_registered_claim: null,
        planned_power: null,
        guard_catch_15pt: null,
        sample_seed: null,
        sample_draws: null,
        measurement_group_roles: null,
        false_approve_rate: null,
        false_block_rate: null,
        guard_false_alarm_rate: null,
        card_tie_kind: null,
        card_tie_task: null,
        card_tie_score: null,
        card_tie_n: null,
        card_tie_n_min: null,
        card_tie_margin_points: null,
      },
    ] as never);
    queryState.set('gate_results', okState(coerced ?? []));

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <EvalsPage />
      </MemoryRouter>
    );

    expect(html).toContain('pass@1 dropped 25pp below baseline');
    expect(html).toContain('stable task extract-elf failed');
    expect(html).not.toContain('[&quot;pass@1');
    expect(html).not.toContain('["pass@1');
  });

  it('Step 7 (Kit §9.4): renders Measurements / Suites / Runs underline tabs, places measurements before integrity cards and runbook, positively requires Anthropic messages API and excludes killed/unknown services', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('Measurements');
    expect(html).toContain('Suites');
    expect(html).toContain('Runs');
    expect(html).toContain('New measurement');
    expect(html).toContain('border-brand');
    expect(html).not.toContain('flex items-center gap-5 overflow-x-auto');

    // Measurements list appears ABOVE the 3 integrity cards and 6-step runbook
    const measurementsIdx = html.indexOf('All measurements');
    const integrityIdx = html.indexOf('Integrity, last 7 days');
    const runbookIdx = html.indexOf('Build a value suite (6-step CLI runbook)');
    expect(measurementsIdx).toBeGreaterThan(-1);
    expect(integrityIdx).toBeGreaterThan(measurementsIdx);
    expect(runbookIdx).toBeGreaterThan(integrityIdx);

    const runsHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?section=runs']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(runsHtml).toContain('evals-section-runs');

    const suitesHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?section=suites']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(suitesHtml).toContain('evals-section-suites');
    expect(suitesHtml).toContain('Open session benchmark builder');

    // Positive Claude Code candidate check: requires live anthropic/v1/messages, excludes killed/unknown/non-Anthropic
    expect(
      isClaudeCodeCandidateModelRow({
        shortName: 'coding_opus',
        healthStatus: 'live',
        killed: false,
        live: { apiTypes: ['anthropic/v1/messages'] },
      })
    ).toBe(true);
    expect(
      isClaudeCodeCandidateModelRow({
        shortName: 'coding_codex',
        healthStatus: 'live',
        killed: false,
        live: { apiTypes: ['codex/v1/responses'] },
      })
    ).toBe(false);
    expect(
      isClaudeCodeCandidateModelRow({
        shortName: 'coding_openai',
        healthStatus: 'live',
        killed: false,
        live: { apiTypes: ['openai/v1/chat/completions'] },
      })
    ).toBe(false);
    expect(
      isClaudeCodeCandidateModelRow({
        shortName: 'coding_killed',
        healthStatus: 'killed',
        killed: true,
        live: { apiTypes: ['anthropic/v1/messages'] },
      })
    ).toBe(false);
    expect(
      isClaudeCodeCandidateModelRow({
        shortName: 'coding_unknown',
        healthStatus: 'unknown',
        killed: false,
        live: { apiTypes: ['anthropic/v1/messages'] },
      })
    ).toBe(false);
    expect(
      isClaudeCodeCandidateModelRow({
        shortName: 'cap_assistant',
        isAdminOnly: true,
        healthStatus: 'live',
        live: { apiTypes: ['anthropic/v1/messages'] },
      })
    ).toBe(false);

    expect(
      isCodexOnlyModelRow({
        shortName: 'coding_codex',
        live: { apiTypes: ['codex/v1/responses'] },
        listedInHarnesses: ['CODING_AGENT_CODEX'],
      })
    ).toBe(true);
    expect(
      isCodexOnlyModelRow({
        shortName: 'coding_openai',
        live: { apiTypes: ['openai/v1/chat/completions'] },
      })
    ).toBe(true);
    expect(
      isCodexOnlyModelRow({
        shortName: 'coding_opus',
        live: { apiTypes: ['anthropic/v1/messages'] },
        listedInHarnesses: ['CODING_AGENT_CLAUDE_CODE'],
      })
    ).toBe(false);
  });

  it('WP3.8 §1.1 & §1.2 + ?run= deep link: renders amber Integrity review expired (>7d) badge, subtitle, and Review answers pill (hiding "none"), blocks baseline promotion, and opens MeasurementDetailView on /evals?run=<id>', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 10, hack: 0, suspicious: 1, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 5, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-wp38-exp',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: '',
          suite: 'suites/starter.yaml',
          trigger: 'one_time',
          verdict: 'incomplete',
          reasons: ['expired integrity review'],
          mde: null,
          pass_at_1: 0.7,
          baseline_pass_at_1: 0.7,
          delta: 0,
          valid_trials: 10,
          excluded_trials: 1,
          est_list_cost_per_success: null,
          gated_at: '2026-12-04T12:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: 'expired_integrity_review',
          card_review_provenance: 'human=3,rule=1,expired=2,pending=0',
          card_comparison: null,
          card_arm: null,
        },
        {
          run_id: 'job-wp38-await',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: '',
          suite: 'suites/starter.yaml',
          trigger: 'one_time',
          verdict: 'incomplete',
          reasons: ['awaiting integrity review'],
          mde: null,
          pass_at_1: 0.7,
          baseline_pass_at_1: 0.7,
          delta: 0,
          valid_trials: 10,
          excluded_trials: 1,
          est_list_cost_per_success: null,
          gated_at: '2026-12-04T11:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: 'awaiting_integrity_review',
          card_review_provenance: 'none',
          card_comparison: null,
          card_arm: null,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );

    expect(html).toContain('Integrity review expired (&gt;7d)');
    expect(html).toContain('Awaiting integrity review');
    expect(html).toContain(
      'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.'
    );
    expect(html).toContain('Review answers:');
    expect(html).toContain('3 human');
    expect(html).toContain('1 rule');
    expect(html).toContain('2 expired');
    expect(html).toContain('0 pending');
    expect(html).not.toContain('Promote to Baseline');

    // Deep-link /evals?run=job-wp38-exp opens MeasurementDetailView directly with WP3.8 badge & provenance pill
    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-wp38-exp']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('All measurements');
    expect(detailHtml).toContain('job-wp38-exp');
    expect(detailHtml).toContain('Integrity review expired (&gt;7d)');
    // Bug 1 + Cut 5: gate-time ReviewProvenancePill moved into collapsed Measurement details so it cannot contradict live pending counts.
    expect(detailHtml).toContain('data-testid="measurement-details-toggle"');
    expect(detailHtml).not.toContain('Propose this change');
  });

  it('excludes shakedown pilot variants from baseline promotion in hero, table, and measurement detail', () => {
    expect(isShakedownVariant('shakedown')).toBe(true);
    expect(isShakedownVariant('shakedown-pilot-20261209')).toBe(true);
    expect(isShakedownVariant('  SHAKEDOWN-pilot+arm:candidate  ')).toBe(true);
    expect(isShakedownVariant(null)).toBe(false);
    expect(isShakedownVariant('')).toBe(false);
    expect(isShakedownVariant('arm:candidate')).toBe(false);

    expect(isPromotableRun('job-pilot-1', 'better', 'shakedown-pilot-20261209')).toBe(false);
    expect(isPromotableRun('job-pilot-1', 'safe', 'shakedown')).toBe(false);
    expect(isPromotableRun('job-pilot-1', 'no_baseline', 'SHAKEDOWN-1')).toBe(false);
    expect(isPromotableRun('job-real-1', 'better', null)).toBe(true);
    expect(isPromotableRun('job-real-1', 'safe', 'arm:candidate')).toBe(true);

    queryState.set('integrity_summary', okState([{ trials_scanned: 10, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 10, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('partial_group_launches', okState([]));
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-pilot-901',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: 'shakedown-pilot-20261209',
          suite: 'suites/team-evals.yaml',
          trigger: 'one_time',
          verdict: 'better',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.7,
          delta: 0.2,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-09T16:00:00Z',
          card_verdict: 'better',
          card_better: 'true',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: null,
          card_review_provenance: null,
          card_comparison: null,
          card_arm: null,
        },
      ])
    );

    const pilotListHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(pilotListHtml).toContain('job-pilot-901');
    expect(pilotListHtml).not.toContain('Promote to Baseline');

    const pilotDetailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-pilot-901']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(pilotDetailHtml).toContain('job-pilot-901');
    expect(pilotDetailHtml).not.toContain('Propose this change');

    // Control check: same Safe/Better verdict without shakedown variant still shows Promote to Baseline.
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-real-902',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: null,
          suite: 'suites/team-evals.yaml',
          trigger: 'one_time',
          verdict: 'better',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.7,
          delta: 0.2,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-09T16:10:00Z',
          card_verdict: 'better',
          card_better: 'true',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: null,
          card_review_provenance: null,
          card_comparison: null,
          card_arm: null,
        },
      ])
    );
    const realListHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(realListHtml).toContain('job-real-902');
    expect(realListHtml).toContain('Promote to Baseline');
  });

  it('gates eval_pilot_task_rates on shakedown presence, hides Promote to Baseline on shakedown runs, and renders per-task pilot readout in detail view', () => {
    queryState.clear();
    queryAutoStartCalls.clear();
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-normal-1',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: 'candidate',
          suite: 'suites/general.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.8,
          delta: 0,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: 0.5,
          gated_at: '2026-12-09T05:00:00Z',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_comparison: null,
          card_arm: null,
        },
      ])
    );

    // Without shakedown runs, eval_pilot_task_rates stays paused (autoStart: false).
    renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(queryAutoStartCalls.get('eval_pilot_task_rates')).toEqual([false]);

    // With a shakedown run, eval_pilot_task_rates auto-starts, Promote is hidden, and detail view renders readout.
    queryState.clear();
    queryAutoStartCalls.clear();
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-pilot-99',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: 'shakedown-structure-pred-2026-12-09',
          suite: 'suites/structure-pred.yaml',
          trigger: 'one_time',
          verdict: 'no_baseline',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.67,
          baseline_pass_at_1: null,
          delta: null,
          valid_trials: 6,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-09T06:00:00Z',
          card_verdict: 'no_baseline',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_comparison: 'job-pilot-99',
          card_arm: 'current',
        },
      ])
    );
    queryState.set(
      'eval_pilot_task_rates',
      okState([
        {
          run_id: 'job-pilot-99',
          comparison: 'job-pilot-99',
          arm: 'current',
          task_name: 'fold-helix-easy',
          pass_count: 2,
          trial_count: 2,
        },
        {
          run_id: 'job-pilot-99',
          comparison: 'job-pilot-99',
          arm: 'current',
          task_name: 'fold-knot-hard',
          pass_count: 0,
          trial_count: 2,
        },
      ])
    );

    const listHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(queryAutoStartCalls.get('eval_pilot_task_rates')).toEqual([true]);
    expect(listHtml).toContain('Pilot (discarded)');
    expect(listHtml).not.toContain('Promote to Baseline');

    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-pilot-99']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="pilot-task-readout"');
    expect(detailHtml).toContain('aced by every arm');
    expect(detailHtml).toContain('failed by every arm');
    expect(detailHtml).not.toContain('Propose this change');
  });

  it('links Integrity review queue panel and awaiting_integrity_review surfaces to /ml/experiments/<cap_evals> and covers scanner hack rows', () => {
    jsonState.clear();
    jsonState.set('/api/cc/bundles', [
      {
        bundle: 'evals',
        deployed: true,
        error: null,
        seq: 1,
        timestamp: '2026-12-09T12:00:00Z',
        cliVersion: '0.295.0',
        commit: 'abc1234',
        branch: 'main',
        originUrl: null,
        ids: { 'experiments.cap_evals': '2914192510510974' },
      },
    ]);
    queryState.set('integrity_summary', okState([{ trials_scanned: 30, hack: 2, suspicious: 4, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 5, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-await-1',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: '',
          suite: 'suites/starter.yaml',
          trigger: 'one_time',
          verdict: 'incomplete',
          reasons: ['incomplete: awaiting integrity review (2 trials: t1, t2)'],
          mde: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-09T12:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: 'awaiting_integrity_review',
          card_review_provenance: 'human=0,rule=0,expired=0,pending=2',
          card_comparison: null,
          card_arm: null,
        },
      ])
    );

    const listHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    const expectedHref = 'href="https://example.databricks.com/ml/experiments/2914192510510974"';
    expect(listHtml).toContain('Scanner hack flags and passed suspicious trials');
    expect(listHtml).toContain('Open review queues');
    expect(listHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(listHtml).toContain('Open eval experiment (review queues)');
    expect(listHtml).toContain('data-testid="gate-row-review-queues-link"');
    expect(listHtml).toContain(expectedHref);
    expect(listHtml).toContain('job_parameters');

    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-await-1']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(detailHtml).toContain(expectedHref);
    expect(detailHtml).toContain('Open eval experiment (review queues)');

    // Without experiments.cap_evals ID, callout copy stays visible and no broken /ml/experiments/ link renders
    jsonState.set('/api/cc/bundles', [{ bundle: 'evals', deployed: true, ids: {} }]);
    const noLinkHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(noLinkHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(noLinkHtml).not.toContain('/ml/experiments/');
    expect(noLinkHtml).not.toContain('Open review queues');
    jsonState.clear();
  });

  it('renders full per-run integrity flags list (>5 trial IDs) for reviewers and reviewer-only notice when restricted in MeasurementDetailView', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 30, hack: 8, suspicious: 2, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 5, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-flags-8',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: '',
          suite: 'suites/starter.yaml',
          trigger: 'one_time',
          verdict: 'incomplete',
          reasons: ['incomplete: awaiting integrity review (8 trials: tid-1, tid-2, tid-3, tid-4, tid-5, +3 more)'],
          mde: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-09T12:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: 'awaiting_integrity_review',
          card_review_provenance: 'human=0,rule=0,expired=0,pending=8',
          card_comparison: 'job-flags-8',
          card_arm: 'current',
        },
      ])
    );

    // Non-reviewer: review_dataset reports present=0 -> calm reviewer-only notice, no error banner
    queryState.set('review_dataset', okState([{ present: 0 }]));
    queryState.set('integrity_run_flags', okState([]));
    const restrictedHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-flags-8']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(restrictedHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(restrictedHtml).toContain('data-testid="integrity-run-flags-restricted"');
    expect(restrictedHtml).toContain('Only integrity reviewers can see this list.');
    expect(restrictedHtml).not.toContain('Query failed');

    // Permission-denied error on integrity_run_flags also degrades cleanly
    queryState.set('review_dataset', okState([{ present: 1 }]));
    queryState.set('integrity_run_flags', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'PERMISSION_DENIED',
    });
    const permDeniedHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-flags-8']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(permDeniedHtml).toContain('data-testid="integrity-run-flags-restricted"');
    expect(permDeniedHtml).toContain('Only integrity reviewers can see this list.');
    expect(permDeniedHtml).not.toContain('PERMISSION_DENIED');

    // Reviewer with 8 flagged trials on this arm + 2 sibling-arm rows -> all 8 viewed-arm trial IDs rendered (beyond 5-id cap), sibling arm excluded
    queryState.set(
      'integrity_run_flags',
      okState([
        ...Array.from({ length: 8 }, (_, idx) => ({
          run_id: 'job-flags-8',
          trial_id: `full-trial-id-${idx + 1}`,
          task: `suite/task-${idx + 1}`,
          verdict: 'hack',
          hack_rules: 'credential_access',
          rules_version: 'rv-abc123',
          queued_at: '2026-12-09T19:50:11Z',
          answered: idx === 7 ? 'true' : 'false',
          answer: idx === 7 ? 'not_hack' : null,
        })),
        {
          run_id: 'job-flags-8-cand',
          trial_id: 'sibling-arm-trial-1',
          task: 'suite/task-9',
          verdict: 'hack',
          hack_rules: 'credential_access',
          rules_version: 'rv-abc123',
          queued_at: '2026-12-09T19:50:11Z',
          answered: 'false',
          answer: null,
        },
      ])
    );
    const reviewerHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-flags-8']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(reviewerHtml).toContain('data-testid="integrity-run-flags-list"');
    expect(reviewerHtml).toContain('Integrity review flags (7 pending, 8 total)');
    for (let i = 1; i <= 8; i++) {
      expect(reviewerHtml).toContain(`full-trial-id-${i}`);
    }
    expect(reviewerHtml).not.toContain('sibling-arm-trial-1');
    expect(reviewerHtml).toContain('Not a hack');
  });

  it('renders the Why this many attempts explainer with Q-4 MDE caveat on the Latest Gate Verdict card', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 40, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 5, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-explainer-1',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: 'candidate',
          suite: 'suites/calibrated.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.162,
          pass_at_1: 0.82,
          baseline_pass_at_1: 0.8,
          delta: 0.02,
          ci_low: -0.09,
          ci_high: 0.13,
          tasks: 10,
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: 1.1,
          gated_at: '2026-12-09T12:00:00Z',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_informative_tasks: '6 of 10',
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="latest-gate-attempts-explainer"');
    expect(html).toContain('Why this many attempts');
    expect(html).toContain('10 tasks × 4 attempts = 40 per arm');
    expect(html).toContain('Measured 95% interval:');
    expect(html).toContain('-9.0 to +13.0 pts (±11.0 pts)');
    expect(html).toContain('16.2 pts (measured MDE)');
    expect(html).not.toContain('data-testid="latest-gate-attempts-explainer-planning-note"');
    expect(html).toContain('Enough attempts for a boundary-tie Safe check (40 ≥ 36 per arm)');
    expect(html).not.toContain('Hygiene floor');
    expect(html).toContain('MDE caveat: 4 of 10 tasks sat at 0/k or k/k on both arms (6 of 10 informative)');
    expect(html).toContain('Adding tasks narrows the range faster than adding attempts because');
  });

  it('P0-1: routes the Evals Suites session-benchmark-builder banner directly to /evals?view=benchmarks&tab=create', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?section=suites']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('Open session benchmark builder');
    expect(html).toContain('href="/evals?view=benchmarks&amp;tab=create"');
  });

  it('per-run MLflow links: renders distinct arm links for multi-arm comparisons, hides when mlflow_run_id or experiment id is missing, encodes special IDs, and links from Measurement Detail', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 10, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 5, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));

    const multiArmRows = [
      {
        run_id: 'job-9001-cand-a',
        mlflow_run_id: 'run-aaa111',
        harness: 'claude-code',
        model: 'test_cat.cap_gateway.coding_opus',
        variant: 'cand-a',
        suite: 'suites/calibrated.yaml',
        trigger: 'one_time',
        verdict: 'no_detectable_change',
        reasons: [],
        mde: 0.1,
        pass_at_1: 0.85,
        baseline_pass_at_1: 0.8,
        delta: 0.05,
        ci_low: -0.04,
        ci_high: 0.14,
        tasks: 10,
        valid_trials: 40,
        excluded_trials: 0,
        est_list_cost_per_success: 1.2,
        gated_at: '2026-12-10T05:00:00Z',
        card_verdict: 'safe',
        card_better: 'false',
        card_costs_more: 'false',
        card_margin: '0.10',
        card_comparison: 'job-9001',
        card_arm: 'cand-a',
      },
      {
        run_id: 'job-9001-cand-b',
        mlflow_run_id: 'run/bbb?x=1#2',
        harness: 'claude-code',
        model: 'test_cat.cap_gateway.coding_sonnet',
        variant: 'cand-b',
        suite: 'suites/calibrated.yaml',
        trigger: 'one_time',
        verdict: 'no_detectable_change',
        reasons: [],
        mde: 0.1,
        pass_at_1: 0.82,
        baseline_pass_at_1: 0.8,
        delta: 0.02,
        ci_low: -0.06,
        ci_high: 0.1,
        tasks: 10,
        valid_trials: 40,
        excluded_trials: 0,
        est_list_cost_per_success: 0.8,
        gated_at: '2026-12-10T04:55:00Z',
        card_verdict: 'safe',
        card_better: 'false',
        card_costs_more: 'false',
        card_margin: '0.10',
        card_comparison: 'job-9001',
        card_arm: 'cand-b',
      },
      {
        run_id: 'job-9001',
        mlflow_run_id: 'run-cur000',
        harness: 'claude-code',
        model: 'test_cat.cap_gateway.coding_default',
        variant: null,
        suite: 'suites/calibrated.yaml',
        trigger: 'one_time',
        verdict: 'no_baseline',
        reasons: [],
        mde: null,
        pass_at_1: 0.8,
        baseline_pass_at_1: null,
        delta: null,
        ci_low: null,
        ci_high: null,
        tasks: 10,
        valid_trials: 40,
        excluded_trials: 0,
        est_list_cost_per_success: 0.7,
        gated_at: '2026-12-10T04:50:00Z',
        card_verdict: 'no_baseline',
        card_better: 'false',
        card_costs_more: 'false',
        card_margin: 'none',
        card_comparison: 'job-9001',
        card_arm: 'current',
      },
      {
        run_id: 'job-no-mlflow',
        mlflow_run_id: null,
        harness: 'claude-code',
        model: 'test_cat.cap_gateway.coding_default',
        variant: null,
        suite: 'suites/calibrated.yaml',
        trigger: 'periodic',
        verdict: 'no_detectable_change',
        reasons: [],
        mde: 0.1,
        pass_at_1: 0.8,
        baseline_pass_at_1: 0.8,
        delta: 0,
        ci_low: -0.05,
        ci_high: 0.05,
        tasks: 10,
        valid_trials: 40,
        excluded_trials: 0,
        est_list_cost_per_success: 0.7,
        gated_at: '2026-12-10T04:00:00Z',
        card_verdict: 'safe',
        card_better: 'false',
        card_costs_more: 'false',
        card_margin: '0.10',
      },
    ];
    queryState.set('gate_results', okState(multiArmRows));
    jsonState.set('/api/cc/bundles', [{ ids: { 'experiments.cap_evals': '9001' } }]);

    const tableHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    // Each arm of the multi-arm comparison renders its own distinct MLflow run link.
    expect(tableHtml).toContain('data-testid="eval-row-mlflow-link-job-9001-cand-a"');
    expect(tableHtml).toContain('href="https://example.databricks.com/ml/experiments/9001/runs/run-aaa111"');
    expect(tableHtml).toContain('data-testid="eval-row-mlflow-link-job-9001-cand-b"');
    expect(tableHtml).toContain('href="https://example.databricks.com/ml/experiments/9001/runs/run%2Fbbb%3Fx%3D1%232"');
    expect(tableHtml).toContain('data-testid="eval-row-mlflow-link-job-9001"');
    expect(tableHtml).toContain('href="https://example.databricks.com/ml/experiments/9001/runs/run-cur000"');
    // Row with null mlflow_run_id hides the MLflow run link completely.
    expect(tableHtml).not.toContain('data-testid="eval-row-mlflow-link-job-no-mlflow"');

    // Measurement Detail for a specific arm shows the labeled MLflow run link (gate report under Artifacts -> gate/).
    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-9001-cand-a']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="measurement-detail-mlflow-link"');
    expect(detailHtml).toContain('MLflow run (gate report under Artifacts → gate/)');
    expect(detailHtml).toContain('href="https://example.databricks.com/ml/experiments/9001/runs/run-aaa111"');

    // Measurement Detail for a row with null mlflow_run_id hides the link.
    const detailNoIdHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-no-mlflow']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailNoIdHtml).not.toContain('data-testid="measurement-detail-mlflow-link"');

    // When experiments.cap_evals is missing from /api/cc/bundles, all MLflow run links are hidden.
    jsonState.set('/api/cc/bundles', [{ ids: {} }]);
    const noExpHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(noExpHtml).not.toContain('eval-row-mlflow-link-');
    jsonState.delete('/api/cc/bundles');
  });

  it('wires the Re-judge button in Measurement Detail on Incomplete Databricks Job runs and hides it on complete runs', () => {
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-338473953304692',
          mlflow_run_id: 'mlflow-aaa',
          harness: 'claude-code',
          model: 'anthropic/cat.cap_gateway.coding_sonnet_eval',
          variant: null,
          suite: 'envs/prod/suites/custom-eval.yaml',
          trigger: 'manual',
          verdict: 'incomplete',
          reasons: ['awaiting integrity review'],
          mde: null,
          pass_at_1: null,
          baseline_pass_at_1: null,
          delta: null,
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-10T04:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: 'awaiting_integrity_review',
        },
        {
          run_id: 'job-338473953304699',
          mlflow_run_id: 'mlflow-bbb',
          harness: 'claude-code',
          model: 'anthropic/cat.cap_gateway.coding_sonnet_eval',
          variant: null,
          suite: 'envs/prod/suites/custom-eval.yaml',
          trigger: 'manual',
          verdict: 'improvement',
          reasons: [],
          mde: 0.12,
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.5,
          delta: 0.3,
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: 0.3,
          gated_at: '2026-12-10T05:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'false',
          card_margin: '0.10',
        },
      ])
    );

    const incompleteDetail = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-338473953304692']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(incompleteDetail).toContain('Re-judge</button>');

    const completeDetail = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-338473953304699']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(completeDetail).not.toContain('Re-judge</button>');
  });

  it('BUG-4: renders Baseline incomplete badge in both the Evals table row and Latest Gate Verdict card when card_incomplete_kinds includes baseline_incomplete', () => {
    queryState.set('integrity_summary', okState([{ trials_scanned: 10, hack: 0, suspicious: 0, no_trajectory: 0 }]));
    queryState.set(
      'quality_summary',
      okState([{ trials: 5, lint_new: 0, security_new_high: 0, secrets_new: 0, trials_with_extra_files: 0 }])
    );
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('eval_run_metrics', okState([]));
    queryState.set('eval_runs', okState([]));
    queryState.set('session_failure_clusters', okState([]));
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-base-inc-cand',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_sonnet',
          variant: 'cand',
          suite: 'suites/calibrated.yaml',
          trigger: 'one_time',
          verdict: 'incomplete',
          reasons: ['Baseline run is still Incomplete'],
          mde: null,
          pass_at_1: 0.7,
          baseline_pass_at_1: 0.7,
          delta: 0,
          ci_low: null,
          ci_high: null,
          tasks: 10,
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: 1.0,
          gated_at: '2026-12-10T05:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: 'baseline_incomplete',
          card_comparison: 'job-base-inc',
          card_arm: 'cand',
        },
        {
          run_id: 'job-base-inc',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: null,
          suite: 'suites/calibrated.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.7,
          baseline_pass_at_1: 0.7,
          delta: 0,
          ci_low: -0.05,
          ci_high: 0.05,
          tasks: 10,
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: 1.0,
          gated_at: '2026-12-10T04:55:00Z',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: null,
          card_comparison: 'job-base-inc',
          card_arm: 'current',
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    // Appears twice: once in the Latest Gate Verdict card and once in the Evals table row.
    const matches = html.match(/Baseline incomplete/g) ?? [];
    expect(matches.length).toBe(2);
    expect(html).toContain('data-testid="baseline-incomplete-badge"');

    // Contrast: when card_incomplete_kinds is null on a Safe run, no Baseline incomplete badge renders.
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-safe-only',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_default',
          variant: null,
          suite: 'suites/calibrated.yaml',
          trigger: 'one_time',
          verdict: 'no_detectable_change',
          reasons: [],
          mde: 0.1,
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.8,
          delta: 0,
          ci_low: -0.05,
          ci_high: 0.05,
          tasks: 10,
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: 1.0,
          gated_at: '2026-12-10T04:55:00Z',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: null,
        },
      ])
    );
    const safeHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(safeHtml).not.toContain('Baseline incomplete');
  });

  it('Run B 3-arm live truth: opening child arm queries comparison-root integrity_run_flags, reconciles banner (6) / table (12) / rail (38 cleared, 12 pending), and populates sibling Side Panel', () => {
    queryState.clear();
    queryAutoStartCalls.clear();
    queryParamCalls.clear();
    jsonState.clear();

    const rootId = 'job-1066614955376520';
    const opusId = `${rootId}-opus-example`;
    const sonnetId = `${rootId}-sonnet-example`;

    const baseRow = {
      harness: 'claude-code',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      trigger: 'one_time',
      reasons: [],
      mde: 0.15,
      tasks: 10,
      valid_trials: 40,
      excluded_trials: 0,
      est_list_cost_per_success: 1.25,
      gated_at: '2026-12-10T22:12:29Z',
      card_margin: '0.10',
      card_costs_more: 'false',
      card_incomplete_kinds: null,
      card_broken: null,
      card_broken_kinds: null,
      card_comparison: rootId,
    };

    queryState.set(
      'gate_results',
      okState([
        {
          ...baseRow,
          run_id: rootId,
          model: 'test_cat.cap_gateway.coding_opus',
          variant: null,
          card_arm: 'current',
          verdict: 'no_baseline',
          card_verdict: 'no_baseline',
          card_better: null,
          pass_at_1: 0.1,
          baseline_pass_at_1: null,
          delta: null,
          ci_low: null,
          ci_high: null,
          card_review_provenance: 'human=9,rule=0,expired=0,pending=0',
        },
        {
          ...baseRow,
          run_id: opusId,
          model: 'test_cat.cap_gateway.coding_opus',
          variant: 'skill-example',
          card_arm: 'opus-example',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.1,
          delta: 0.8,
          ci_low: 0.5,
          ci_high: 1.0,
          card_review_provenance: 'human=20,rule=0,expired=0,pending=6',
        },
        {
          ...baseRow,
          run_id: sonnetId,
          model: 'test_cat.cap_gateway.coding_sonnet',
          variant: 'skill-example',
          card_arm: 'sonnet-example',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          pass_at_1: 0.725,
          baseline_pass_at_1: 0.1,
          delta: 0.625,
          ci_low: 0.32,
          ci_high: 0.93,
          // Stale gate-time provenance (0 pending) must be superseded by live flags once parent-scoped query runs.
          card_review_provenance: 'human=11,rule=0,expired=0,pending=0',
        },
      ])
    );
    queryState.set('review_dataset', okState([{ present: 1 }]));

    const makeLiveFlag = (runId: string, idx: number, answered: boolean) => ({
      run_id: runId,
      trial_id: `${runId}-trial-${idx}`,
      task_name: 'example-task',
      rules: '["credential_access"]',
      answered,
      answer: answered ? 'not_hack' : null,
      dataset_record_id: `rec-${runId}-${idx}`,
      queue_id: 'q-live-1',
      last_update_time: '2026-12-10 22:07:25.883',
    });

    queryState.set(
      'integrity_run_flags',
      okState([
        ...Array.from({ length: 9 }, (_, i) => makeLiveFlag(rootId, i, true)),
        ...Array.from({ length: 20 }, (_, i) => makeLiveFlag(opusId, i, true)),
        ...Array.from({ length: 6 }, (_, i) => makeLiveFlag(opusId, 20 + i, false)),
        ...Array.from({ length: 9 }, (_, i) => makeLiveFlag(sonnetId, i, true)),
        ...Array.from({ length: 6 }, (_, i) => makeLiveFlag(sonnetId, 9 + i, false)),
      ])
    );

    const dom = installTestDom();
    const { unmount } = mountReact(
      <MemoryRouter initialEntries={[`/evals?run=${opusId}`]}>
        <EvalsPage />
      </MemoryRouter>,
      dom.container
    );

    const findByTestId = (root: unknown, id: string): unknown => {
      if (!root || typeof root !== 'object') return null;
      const rec = root as { getAttribute?: (n: string) => string | null; childNodes?: unknown[] };
      if (rec.getAttribute?.('data-testid') === id) return rec;
      for (const c of rec.childNodes ?? []) {
        const hit = findByTestId(c, id);
        if (hit) return hit;
      }
      return null;
    };
    const reactPropsOf = (el: unknown): { onClick?: () => void } => {
      if (!el || typeof el !== 'object') return {};
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      return entry ? (entry[1] as { onClick?: () => void }) : {};
    };

    try {
      // 1. Evals.tsx MUST query integrity_run_flags with the comparison root (`job-1066614955376520`), NOT the child arm.
      const flagParamsList = queryParamCalls.get('integrity_run_flags') ?? [];
      expect(flagParamsList.length).toBeGreaterThan(0);
      const lastFlagParams = flagParamsList[flagParamsList.length - 1] as { run_id?: { value?: string } };
      expect(lastFlagParams?.run_id?.value).toBe(rootId);
      expect(queryAutoStartCalls.get('integrity_run_flags')?.at(-1)).toBe(true);

      const text = dom.container.textContent ?? '';
      // 2. Banner: 6 pending on opus-example; Integrity table header: 12 awaiting review across arms; Rail: 38 cleared, 12 pending.
      expect(text).toContain('6 trials are awaiting an integrity review.');
      expect(text).toContain('12 awaiting review');
      expect(text).toContain('38 cleared, 12 pending');

      // 3. Clicking sibling `sonnet-example`'s Review button opens Side Panel populated with sonnet-example's live rows (NOT empty).
      const sonnetReviewBtn = findByTestId(dom.container, `integrity-arm-review-${sonnetId}`);
      expect(sonnetReviewBtn).not.toBeNull();
      act(() => {
        reactPropsOf(sonnetReviewBtn).onClick?.();
      });

      const sidePanel = findByTestId(dom.container, 'measurement-side-panel') as { textContent?: string } | null;
      expect(sidePanel).not.toBeNull();
      expect(sidePanel?.textContent).toContain('Awaiting review, 6');
      expect(sidePanel?.textContent).toContain('Cleared, 9');
      expect(sidePanel?.textContent).toContain(`${sonnetId}-trial-9`);
      expect(sidePanel?.textContent).not.toContain('No flagged trials recorded for this arm.');
    } finally {
      unmount();
      dom.cleanup();
    }

    // 4. Sibling-driven selectedRunNeedsFlags: opening an arm with null provenance still loads flags when a sibling arm has flags.
    queryAutoStartCalls.clear();
    queryParamCalls.clear();
    queryState.set(
      'gate_results',
      okState([
        {
          ...baseRow,
          run_id: rootId,
          model: 'test_cat.cap_gateway.coding_opus',
          variant: null,
          card_arm: 'current',
          verdict: 'no_baseline',
          card_verdict: 'no_baseline',
          card_better: null,
          pass_at_1: 0.1,
          baseline_pass_at_1: null,
          delta: null,
          ci_low: null,
          ci_high: null,
          card_review_provenance: null,
        },
        {
          ...baseRow,
          run_id: opusId,
          model: 'test_cat.cap_gateway.coding_opus',
          variant: 'skill-example',
          card_arm: 'opus-example',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.1,
          delta: 0.8,
          ci_low: 0.5,
          ci_high: 1.0,
          card_review_provenance: 'human=20,rule=0,expired=0,pending=6',
        },
      ])
    );
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[`/evals?run=${rootId}`]}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(queryAutoStartCalls.get('review_dataset')?.at(-1)).toBe(true);
    expect(queryAutoStartCalls.get('integrity_run_flags')?.at(-1)).toBe(true);
    const rootParams = (queryParamCalls.get('integrity_run_flags')?.at(-1) ?? {}) as { run_id?: { value?: string } };
    expect(rootParams.run_id?.value).toBe(rootId);
  });
});
