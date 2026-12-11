import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();
const jsonState = new Map<string, Record<string, unknown>>();

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      if (tag === 'button')
        return (
          <button type="button" data-testid={testId}>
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
    Tabs: passthrough('div'),
    TabsContent: passthrough('div'),
    TabsList: passthrough('div'),
    TabsTrigger: passthrough('button'),
    Tooltip: passthrough('div'),
    TooltipContent: passthrough('div'),
    TooltipTrigger: passthrough('span'),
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
  NO_PARAMS: {},
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'final_harness_kit' } }),
  useCatalogAndEnvParams: () => ({
    catalog: { __sqlType: 'STRING', value: 'final_harness_kit' },
    env: { __sqlType: 'STRING', value: 'prod' },
  }),
  useKit: () => ({
    workspaceUrl: 'https://example.databricks.com',
    catalog: 'final_harness_kit',
    target: 'prod',
    kitFolder: '/Workspace/kit',
    probeAppId: 'probe-1',
    user: 'admin@example.invalid',
  }),
  useJson: (path: string) =>
    jsonState.get(path) ?? { data: null, loading: false, error: null, nextAction: null, reload: () => {} },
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
  useSwrJson: () => ({
    data: null,
    loading: false,
    error: null,
    reload: () => {},
  }),
  useSwrReviewQueue: () => ({
    row: null,
    pending: 0,
    created: false,
    loading: false,
    warming: false,
    refreshing: false,
    asOf: null,
    error: null,
  }),
}));

import { EvalsPage } from '@/pages/Evals';
import { OverviewPage } from '@/pages/Overview';
import { MeasurementDetailView } from '@/components/MeasurementDetailView';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { ChangeEffectSection } from '@/components/ChangeEffectSection';
import { ValueHeadlineCard } from '@/components/ValueHeadlineCard';
import { buildValueHeadlineModel } from '@/lib/value-headline';
import { buildValueStatement } from '@/lib/value-statement';
import { extractMeasurementGroups } from '../../../shared/measurement-group';

function okState<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

// Exact shapes of the two live Incomplete rows from final_harness_kit.cap_evals.harbor_gate_results (2026-12-06)
const INCOMPLETE_FAST_ROW = {
  run_id: 'job-216917625680734-fast',
  harness: 'claude-code',
  model: 'final_harness_kit.cap_gateway.coding_fast',
  variant: 'arm:fast',
  suite: 'suites/calibrated.yaml',
  trigger: 'one_time',
  verdict: 'incomplete',
  reasons: [
    'incomplete: awaiting integrity review (1 trial: 4e3738f6-daae-4168-994b-0d191f5326f0)',
    'incomplete: 13 of 50 planned trials are valid (under 80%): 2 attempts were excluded (excluded_by_cause in the report) and 37 ran on a fallback model',
    'token checks skipped: the named baseline runs final_harness_kit.cap_gateway.coding_default, this run final_harness_kit.cap_gateway.coding_fast',
    'compared with job-216917625680734, which differs in model, variant, policy_digest',
  ],
  mde: 0.6486964949204694,
  pass_at_1: 0.7222222222222222,
  baseline_pass_at_1: 0.75,
  delta: -0.028571428571428564,
  ci_low: -0.511249643379927,
  ci_high: 0.45410678623706985,
  tasks: 7,
  stable_tasks_broken: ['extract-elf'],
  valid_trials: 13,
  excluded_trials: 2,
  est_list_cost_per_success: 1.0421655555555556,
  gated_at: '2026-12-06T23:04:58.702Z',
  card_verdict: 'incomplete',
  card_better: 'false',
  card_costs_more: null,
  card_margin: '0.1',
  card_broken: 'no',
  card_broken_kinds: null,
  card_incomplete_kinds: 'awaiting_integrity_review,trial_gap',
  card_review_provenance: 'human=0,rule=0,expired=0,pending=1',
  card_comparison: 'job-216917625680734',
  card_arm: 'fast',
  card_cross_time_caveat: null,
  card_tested: '13 of 50 planned trials valid',
  measurement_group: null,
  suite_role: null,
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
  card_plan_check: null,
  card_mcp_replay: null,
};

const INCOMPLETE_AA_ROW = {
  ...INCOMPLETE_FAST_ROW,
  run_id: 'job-445894614792671-aa',
  model: 'final_harness_kit.cap_gateway.coding_default',
  variant: 'arm:aa',
  reasons: [
    'incomplete: awaiting integrity review (1 trial: c3ba5d03-18d1-4698-b83d-1eb99d07c742)',
    'compared with job-445894614792671, which differs in variant',
  ],
  mde: 0.08276741333333332,
  pass_at_1: 0.65,
  baseline_pass_at_1: 0.7000000000000001,
  delta: -0.039999999999999994,
  ci_low: -0.10032418666666665,
  ci_high: 0.020324186666666667,
  tasks: 10,
  stable_tasks_broken: [] as string[],
  valid_trials: 49,
  excluded_trials: 1,
  est_list_cost_per_success: 0.1940503103448276,
  gated_at: '2026-12-06T23:11:22.610Z',
  card_incomplete_kinds: 'awaiting_integrity_review',
  card_comparison: 'job-445894614792671',
  card_arm: 'aa',
  card_tested: '49 of 50 planned trials valid',
};

const NORMAL_SAFE_ROW = {
  ...INCOMPLETE_FAST_ROW,
  run_id: 'job-216917625680734',
  model: 'final_harness_kit.cap_gateway.coding_default',
  variant: 'arm:current',
  verdict: 'no_detectable_change',
  reasons: [],
  mde: 0.14484904,
  pass_at_1: 0.75,
  baseline_pass_at_1: 0.7333333333333334,
  delta: 0.02,
  ci_low: -0.08562651,
  ci_high: 0.12562651,
  tasks: 10,
  stable_tasks_broken: [] as string[],
  valid_trials: 49,
  excluded_trials: 1,
  est_list_cost_per_success: 0.13792154999999998,
  gated_at: '2026-12-06T23:04:09.366Z',
  card_verdict: 'safe',
  card_incomplete_kinds: null,
  card_review_provenance: 'human=0,rule=0,expired=0,pending=0',
  card_comparison: null,
  card_arm: 'current',
  pass_at_1_basis: 'unweighted',
};

const NORMAL_INCONCLUSIVE_ROW = {
  ...INCOMPLETE_AA_ROW,
  run_id: 'job-445894614792671',
  variant: 'arm:current',
  verdict: 'no_detectable_change',
  reasons: ['no detectable change (interval -0.1273 to +0.0273)'],
  mde: 0.1060246466666667,
  pass_at_1: 0.7000000000000001,
  baseline_pass_at_1: 0.7416666666666667,
  delta: -0.05,
  ci_low: -0.1273192633333333,
  ci_high: 0.02731926333333332,
  est_list_cost_per_success: 0.16013819047619046,
  gated_at: '2026-12-06T23:10:33.164Z',
  card_verdict: 'inconclusive',
  card_incomplete_kinds: null,
  card_review_provenance: 'human=0,rule=0,expired=0,pending=0',
  card_comparison: null,
  card_arm: 'current',
  pass_at_1_basis: 'weighted_legacy',
};

describe('Release Z item 1: Incomplete gate rows never show effect figures', () => {
  beforeEach(() => {
    queryState.clear();
    jsonState.clear();
  });

  it('EvalsPage suppresses pass@1, delta, per-task mean, and smallest detectable on Incomplete rows (-fast and -aa) in both Latest card and Recent runs table', () => {
    for (const latestRow of [INCOMPLETE_AA_ROW, INCOMPLETE_FAST_ROW]) {
      queryState.set('gate_results', okState([latestRow]));
      queryState.set('integrity_summary', okState([]));
      queryState.set('quality_summary', okState([]));
      queryState.set('eval_arm_latency', okState([]));
      queryState.set('eval_run_metrics', okState([]));
      queryState.set('partial_group_launches', okState([]));

      const html = renderToStaticMarkup(
        <MemoryRouter initialEntries={['/evals']}>
          <EvalsPage />
        </MemoryRouter>
      );
      const text = stripTags(html);

      // Must still show verdict, incomplete badge, review provenance, and reasons
      expect(text).toContain('Incomplete');
      expect(text).toContain('Awaiting integrity review');
      expect(text).toContain('Review answers: 0 human, 0 rule, 0 expired, 1 pending');

      // Austin R3 (08:59Z) + Kit §9.4: arm raw pass rate stays visible labelled "descriptive, not a verdict",
      // while ALL comparison claims (delta, vs baseline/current, per-task mean, smallest detectable, and cost) stay withheld!
      expect(text).toContain('descriptive, not a verdict');
      expect(text).toContain('No estimate');
      expect(text).not.toContain('-0.03');
      expect(text).not.toContain('-4.0 pts');
      expect(text).not.toContain('-2.9 pts');
      expect(text).not.toContain('per-task mean');
      expect(text).not.toMatch(/smallest detectable/i);
      expect(text).not.toContain('±8.3 pts');
      expect(text).not.toContain('±64.9 pts');
      expect(text).not.toContain('$1.04');
      expect(text).not.toContain('$0.19');
      const latestCardStart = text.indexOf('Latest study');
      const latestCardEnd = text.indexOf('All measurements');
      const latestCardText = text.slice(latestCardStart, latestCardEnd);
      expect(latestCardText).toContain('No estimate yet.');
      expect(latestCardText).not.toContain('-4.0 pts');
      expect(latestCardText).not.toContain('-2.9 pts');
    }

    // Grouped comparison list: Incomplete candidate arms show descriptive pass rates with "No estimate" (never delta/CI),
    // while Safe/Inconclusive rows keep their pass rates and comparisons.
    queryState.set(
      'gate_results',
      okState([INCOMPLETE_AA_ROW, NORMAL_INCONCLUSIVE_ROW, INCOMPLETE_FAST_ROW, NORMAL_SAFE_ROW])
    );
    const groupedHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    const rows = Array.from(groupedHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g))
      .map((m) => Array.from(m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)).map((c) => stripTags(c[1])))
      .filter((c) => c.length === 5);

    const aaRow = rows.find((c) => c[0]?.includes('job-445894614792671-aa'));
    const fastRow = rows.find((c) => c[0]?.includes('job-216917625680734-fast'));
    const safeRow = rows.find((c) => c[0]?.includes('job-216917625680734') && !c[0]?.includes('-fast'));
    const incRow = rows.find((c) => c[0]?.includes('job-445894614792671') && !c[0]?.includes('-aa'));

    expect(aaRow).toBeDefined();
    expect(fastRow).toBeDefined();
    // Col 1 = Passed (descriptive, not a verdict), Col 3 = Difference in pass rate (withheld -> No estimate)
    expect(aaRow![1]).toContain('65%');
    expect(aaRow![1]).toContain('descriptive, not a verdict');
    expect(aaRow![3]).toContain('No estimate');
    expect(aaRow![3]).not.toContain('-4.0 pts');
    expect(fastRow![1]).toContain('72%');
    expect(fastRow![1]).toContain('descriptive, not a verdict');
    expect(fastRow![3]).toContain('No estimate');
    expect(fastRow![3]).not.toContain('-2.9 pts');

    // Reference arms in 2-arm comparisons show descriptive pass rate and "The reference for this run" per Kit §9.4.
    expect(safeRow).toBeDefined();
    expect(safeRow![1]).toContain('75%');
    expect(safeRow![3]).toContain('The reference for this run');

    expect(incRow).toBeDefined();
    expect(incRow![1]).toContain('70%');
    expect(incRow![1]).toContain('work-type weighted (older gate)');
    expect(incRow![3]).toContain('The reference for this run');
  });

  it('MeasurementDetailView hides interval sentence, interval SVG, pass@1, and delta on Incomplete rows (-fast and -aa), showing card.worse words and valid/planned trials', () => {
    for (const row of [INCOMPLETE_FAST_ROW, INCOMPLETE_AA_ROW]) {
      const html = renderToStaticMarkup(
        <MemoryRouter>
          <MeasurementDetailView
            row={row as never}
            promotable={false}
            canMeasureAgain={false}
            onBack={vi.fn()}
            onMeasureAgain={vi.fn()}
            onProposeChange={vi.fn()}
          />
        </MemoryRouter>
      );
      const text = stripTags(html);

      expect(html).toContain('data-testid="measurement-interval-suppressed"');
      expect(html).not.toContain('data-testid="measurement-interval-chart"');
      expect(text).toContain('Not shown: the run is Incomplete.');
      expect(text).toContain('Awaiting integrity review');
      // Bug 1 + Cut 5: gate-time `Review answers at gating:` moved out of the result card into collapsed Measurement details.
      expect(text).not.toContain('Review answers: 0 human');
      expect(text).toContain('1 review item is unanswered. Answer it, then re-run the gate.');

      expect(text).not.toContain('95% interval spans');
      expect(text).not.toContain('pass@1');
      expect(text).not.toContain('72%');
      expect(text).not.toContain('65%');
      expect(text).not.toContain('vs baseline');
      expect(text).not.toContain('per-task mean');
      expect(text).not.toContain('Delta -4.0 pts');
      expect(text).not.toContain('−3 pts');
      expect(text).not.toContain('-51.1%');
      expect(text).not.toContain('-10.0%');
      expect(text).not.toContain('$1.04');
      expect(text).not.toContain('$0.19');
      expect(text).not.toContain('Est. list cost / pass:');
    }

    // -fast shows valid out of planned trials count from gate reasons
    const fastText = stripTags(
      renderToStaticMarkup(
        <MemoryRouter>
          <MeasurementDetailView
            row={INCOMPLETE_FAST_ROW as never}
            promotable={false}
            canMeasureAgain={false}
            onBack={vi.fn()}
            onMeasureAgain={vi.fn()}
            onProposeChange={vi.fn()}
          />
        </MemoryRouter>
      )
    );
    expect(fastText).toContain('13 of 50 planned trials valid');

    // Non-Incomplete rows (safe & inconclusive) stay byte-identical
    const safeHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={NORMAL_SAFE_ROW as never}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(safeHtml).toContain('data-testid="measurement-interval-chart"');
    expect(safeHtml).not.toContain('data-testid="measurement-interval-suppressed"');
    expect(stripTags(safeHtml)).toContain(
      'Pass rate did not drop beyond the 10-point safety margin. The 95% interval spans -9 to +13 points, which includes zero.'
    );
    expect(stripTags(safeHtml)).toContain('75%');
    expect(stripTags(safeHtml)).toContain('+2 pts');

    const incHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={NORMAL_INCONCLUSIVE_ROW as never}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(incHtml).toContain('data-testid="measurement-interval-chart"');
    expect(stripTags(incHtml)).toContain(
      'The 95% interval spans -13 to +3 points, which still crosses the -10-point safety margin.'
    );
    expect(stripTags(incHtml)).toContain('-5.0 pts (per-task mean)');
  });

  it('MeasurementGroupCard suppresses Value Δ and "No detectable move (...)" on Incomplete value and diagnostic children', () => {
    const groups = extractMeasurementGroups([
      {
        ...INCOMPLETE_FAST_ROW,
        measurement_group: 'mg-incomplete',
        suite_role: 'value',
        measurement_group_roles: 'value,diagnostic',
      },
      {
        ...INCOMPLETE_AA_ROW,
        measurement_group: 'mg-incomplete',
        suite_role: 'diagnostic',
        measurement_group_roles: 'value,diagnostic',
      },
    ]);
    expect(groups).toHaveLength(1);
    const group = groups[0];
    expect(group.valueChild?.delta).toBeNull();
    expect(group.valueChild?.ciLow).toBeNull();
    expect(group.valueChild?.ciHigh).toBeNull();
    expect(group.diagnosticChild?.delta).toBeNull();

    const text = stripTags(
      renderToStaticMarkup(
        <MemoryRouter>
          <MeasurementGroupCard summary={group} />
        </MemoryRouter>
      )
    );
    expect(text).toContain('Not shown: the run is Incomplete.');
    expect(text).not.toContain('Value Δ =');
    expect(text).not.toContain('-2.9 points');
    expect(text).not.toContain('-51.1');
    expect(text).not.toContain('No detectable move');
    expect(text).not.toContain('-4.0 points');
    expect(text).not.toContain('-10.0');
  });

  it('OverviewPage NightlyCanary omits pass@1 on an Incomplete canary row while preserving it on Safe rows', () => {
    queryState.set('canary_latest', okState([INCOMPLETE_FAST_ROW, { ...NORMAL_SAFE_ROW, harness: 'codex' }]));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>
    );
    const text = stripTags(html);
    expect(text).toContain('claude-code');
    expect(text).not.toContain('72%');
    expect(text).toContain('codex');
    expect(text).toContain('pass@1 75%');
  });

  it('Defense-in-depth client guards suppress effect figures on Incomplete rows in ChangeEffectSection, ValueHeadlineCard, value-headline, and value-statement', () => {
    // ChangeEffectSection
    queryState.set(
      'value_change_effects',
      okState([
        {
          recorded_at: '2026-12-06T23:05:00Z',
          workflow: 'cap-deploy',
          target: 'workspace',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: '3eedfd4f',
          url: null,
          change_id: 'chg-1',
          verdict_id: INCOMPLETE_FAST_ROW.run_id,
          note: 'incomplete test',
          gate_run_id: INCOMPLETE_FAST_ROW.run_id,
          suite: INCOMPLETE_FAST_ROW.suite,
          verdict: 'incomplete',
          pass_at_1: INCOMPLETE_FAST_ROW.pass_at_1,
          baseline_pass_at_1: INCOMPLETE_FAST_ROW.baseline_pass_at_1,
          delta: INCOMPLETE_FAST_ROW.delta,
          ci_low: INCOMPLETE_FAST_ROW.ci_low,
          ci_high: INCOMPLETE_FAST_ROW.ci_high,
          mde: INCOMPLETE_FAST_ROW.mde,
          est_list_cost_per_success: INCOMPLETE_FAST_ROW.est_list_cost_per_success,
          gated_at: INCOMPLETE_FAST_ROW.gated_at,
          valid_trials: INCOMPLETE_FAST_ROW.valid_trials,
          tasks: INCOMPLETE_FAST_ROW.tasks,
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: null,
          pre_sessions_7d: 0,
          post_sessions_7d: 0,
          pre_users_7d: 0,
          post_users_7d: 0,
          pre_review_sessions_7d: 0,
          post_review_sessions_7d: 0,
          pre_review_issues_7d: 0,
          post_review_issues_7d: 0,
        },
      ])
    );
    queryState.set(
      'value_table_presence',
      okState([{ table_name: 'harbor_gate_results' }, { table_name: 'ci_runs_change_id' }])
    );
    const ceText = stripTags(
      renderToStaticMarkup(
        <MemoryRouter>
          <ChangeEffectSection />
        </MemoryRouter>
      )
    );
    expect(ceText).toContain('Incomplete');
    expect(ceText).not.toContain('72%');
    expect(ceText).not.toContain('-0.03');
    expect(ceText).not.toContain('per-task mean');

    // value-headline.ts
    const headlineModel = buildValueHeadlineModel({
      gateRows: [
        {
          suite: 'suites/own-work.yaml',
          suite_slug: 'own-work',
          run_id: INCOMPLETE_FAST_ROW.run_id,
          verdict: 'incomplete',
          pass_at_1: INCOMPLETE_FAST_ROW.pass_at_1,
          baseline_pass_at_1: INCOMPLETE_FAST_ROW.baseline_pass_at_1,
          delta: INCOMPLETE_FAST_ROW.delta,
          ci_low: INCOMPLETE_FAST_ROW.ci_low,
          ci_high: INCOMPLETE_FAST_ROW.ci_high,
          mde: INCOMPLETE_FAST_ROW.mde,
          est_list_cost_per_success: INCOMPLETE_FAST_ROW.est_list_cost_per_success,
          gated_at: INCOMPLETE_FAST_ROW.gated_at,
          valid_trials: INCOMPLETE_FAST_ROW.valid_trials,
          tasks: INCOMPLETE_FAST_ROW.tasks,
          suite_role: 'value',
          launch_mode: 'measure_first',
          sample_seed: 'seed-1',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: null,
          p50_sec: null,
          trial_count: 13,
        },
      ],
      workTypeChipsBySlug: new Map([['own-work', ['own-work']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(headlineModel.state).toBe('ready');
    if (headlineModel.state === 'ready') {
      expect(headlineModel.items[0].sentence).not.toContain('72%');
      expect(headlineModel.items[0].sentence).not.toContain('More trials are needed');
      expect(headlineModel.items[0].sentence).toContain('Incomplete');
    }

    // ValueHeadlineCard work-type bars guard
    const cardText = stripTags(
      renderToStaticMarkup(
        <MemoryRouter>
          <ValueHeadlineCard
            model={headlineModel}
            loading={false}
            sessions7dCount={10}
            sessionsLoading={false}
            sessionsFailed={false}
            valueRunsFailed={false}
            onRetryValueRuns={vi.fn()}
            workTypeBars={[
              {
                suite: 'suites/own-work.yaml',
                label: 'own-work',
                passAt1: INCOMPLETE_FAST_ROW.pass_at_1,
                baselinePassAt1: INCOMPLETE_FAST_ROW.baseline_pass_at_1,
                delta: INCOMPLETE_FAST_ROW.delta,
                ciLow: INCOMPLETE_FAST_ROW.ci_low,
                ciHigh: INCOMPLETE_FAST_ROW.ci_high,
                mde: INCOMPLETE_FAST_ROW.mde,
                tasks: INCOMPLETE_FAST_ROW.tasks,
                gatedAt: INCOMPLETE_FAST_ROW.gated_at,
                hasWorkTypeChips: true,
                verdictRung: 'incomplete',
              } as never,
            ]}
          />
        </MemoryRouter>
      )
    );
    expect(cardText).not.toContain('72%');
    expect(cardText).not.toContain('-2.9 pts');

    // value-statement.ts
    const doc = buildValueStatement({
      suite: 'suites/own-work.yaml',
      suite_slug: 'own-work',
      run_id: INCOMPLETE_FAST_ROW.run_id,
      verdict: 'incomplete',
      pass_at_1: INCOMPLETE_FAST_ROW.pass_at_1,
      baseline_pass_at_1: INCOMPLETE_FAST_ROW.baseline_pass_at_1,
      delta: INCOMPLETE_FAST_ROW.delta,
      ci_low: INCOMPLETE_FAST_ROW.ci_low,
      ci_high: INCOMPLETE_FAST_ROW.ci_high,
      mde: INCOMPLETE_FAST_ROW.mde,
      est_list_cost_per_success: INCOMPLETE_FAST_ROW.est_list_cost_per_success,
      gated_at: INCOMPLETE_FAST_ROW.gated_at,
      valid_trials: INCOMPLETE_FAST_ROW.valid_trials,
      tasks: INCOMPLETE_FAST_ROW.tasks,
      sample_seed: 'seed-1',
      card_verdict: 'incomplete',
      card_better: 'false',
      card_costs_more: null,
    });
    expect(doc.verdict.deltaAndInterval).toBe('not measured yet');
    expect(doc.verdict.passRateComparison).toBe('not measured yet');
    expect(doc.verdict.costPerSolvedTask).toBe('not measured yet');

    // starter_only Incomplete row guard (value-headline.ts starterSuppressed)
    const starterInc = buildValueHeadlineModel({
      gateRows: [
        {
          suite: 'suites/smoke.yaml',
          suite_slug: 'smoke',
          run_id: INCOMPLETE_FAST_ROW.run_id,
          verdict: 'incomplete',
          pass_at_1: INCOMPLETE_FAST_ROW.pass_at_1,
          baseline_pass_at_1: null,
          delta: null,
          est_list_cost_per_success: 0.44,
          gated_at: INCOMPLETE_FAST_ROW.gated_at,
          valid_trials: 13,
          tasks: 7,
          suite_role: 'value',
          launch_mode: 'measure_first',
          sample_seed: 'seed-1',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: null,
          p50_sec: null,
          trial_count: 13,
        },
      ],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(starterInc.state).toBe('starter_only');
    if (starterInc.state === 'starter_only') {
      expect(starterInc.sentence).toContain('Incomplete');
      expect(starterInc.sentence).not.toContain('72%');
      expect(starterInc.estListCostLabel).toBe('Est. list cost per solved task: —');
      expect(starterInc.estListCostLabel).not.toContain('$0.44');
    }

    // Exact README screenshot fixture row (job-204-cand, est_list_cost_per_success: 0.44)
    const readmeIncompleteRow = {
      ...INCOMPLETE_FAST_ROW,
      run_id: 'job-204-cand',
      est_list_cost_per_success: 0.44,
      valid_trials: 28,
      excluded_trials: 8,
    };
    queryState.set('gate_results', okState([readmeIncompleteRow]));
    queryState.set('eval_run_metrics', okState([]));
    const readmeEvalsHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(readmeEvalsHtml).not.toContain('$0.44');
    expect(readmeEvalsHtml).toContain('No estimate');
    const readmeDetailHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={readmeIncompleteRow as never}
          promotable={false}
          canMeasureAgain={false}
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(readmeDetailHtml).not.toContain('$0.44');
    expect(readmeDetailHtml).toContain('Not shown: the run is Incomplete.');
  });

  it('F-2: suppresses per-run eval_run_metrics scores and vs-current metric diffs on Incomplete rows in EvalsPage and MeasurementDetailView, while preserving them byte-identically on Safe rows', () => {
    const metricsFixture = [
      { run_id: INCOMPLETE_FAST_ROW.run_id, metric_name: 'lint_clean', avg_score: 0.61, trial_count: 13 },
      { run_id: NORMAL_SAFE_ROW.run_id, metric_name: 'lint_clean', avg_score: 0.55, trial_count: 49 },
    ];
    queryState.set('gate_results', okState([INCOMPLETE_FAST_ROW, NORMAL_SAFE_ROW]));
    queryState.set('eval_run_metrics', okState(metricsFixture));
    queryState.set('integrity_summary', okState([]));
    queryState.set('quality_summary', okState([]));
    queryState.set('eval_arm_latency', okState([]));
    queryState.set('partial_group_launches', okState([]));

    const evalsHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    const rows = Array.from(evalsHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g))
      .map((m) => Array.from(m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)).map((c) => stripTags(c[1])))
      .filter((c) => c.length === 5);
    const fastRow = rows.find((c) => c[0]?.includes('job-216917625680734-fast'));
    const safeRow = rows.find((c) => c[0]?.includes('job-216917625680734') && !c[0]?.includes('-fast'));

    expect(fastRow).toBeDefined();
    // Austin R3 + Kit §9.4: arm descriptive pass rate stays visible, while comparison diffs & vs-current metric diffs are withheld.
    expect(fastRow![1]).toContain('72%');
    expect(fastRow![1]).toContain('descriptive, not a verdict');
    expect(fastRow![3]).toContain('No estimate');
    expect(fastRow![3]).not.toContain('lint_clean');
    expect(fastRow![3]).not.toContain('+0.06');
    expect(fastRow![3]).not.toContain('vs current');

    expect(safeRow).toBeDefined();
    expect(safeRow![1]).toContain('75%');
    expect(evalsHtml).toContain('1 check, report-only.');
    expect(evalsHtml).toContain('Show the checks');

    // MeasurementDetailView: Incomplete hides Custom metrics (report-only), Safe keeps them
    const fastDetailText = stripTags(
      renderToStaticMarkup(
        <MemoryRouter>
          <MeasurementDetailView
            row={INCOMPLETE_FAST_ROW as never}
            metrics={[{ metric_name: 'lint_clean', avg_score: 0.61, trial_count: 13 }]}
            promotable={false}
            canMeasureAgain={false}
            onBack={vi.fn()}
            onMeasureAgain={vi.fn()}
            onProposeChange={vi.fn()}
          />
        </MemoryRouter>
      )
    );
    expect(fastDetailText).not.toContain('Custom metrics (report-only)');
    expect(fastDetailText).not.toContain('metric.lint_clean');
    expect(fastDetailText).not.toContain('61%');

    const safeDetailText = stripTags(
      renderToStaticMarkup(
        <MemoryRouter>
          <MeasurementDetailView
            row={NORMAL_SAFE_ROW as never}
            metrics={[{ metric_name: 'lint_clean', avg_score: 0.55, trial_count: 49 }]}
            promotable
            canMeasureAgain
            onBack={vi.fn()}
            onMeasureAgain={vi.fn()}
            onProposeChange={vi.fn()}
          />
        </MemoryRouter>
      )
    );
    expect(safeDetailText).toContain('Suite metrics');
    expect(safeDetailText).toContain('lint_clean');
    expect(safeDetailText).toContain('55%');
    expect(safeDetailText).toContain('49');
    expect(safeDetailText).not.toContain('metric.lint_clean');
  });
});
