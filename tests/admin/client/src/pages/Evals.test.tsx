import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';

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
      if (tag === 'tr')
        return (
          <tr data-testid={testId} onClick={rest.onClick as (() => void) | undefined}>
            {children}
          </tr>
        );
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
  useKit: () => ({
    workspaceUrl: 'https://example.databricks.com',
    catalog: 'test_cat',
    target: 'dev',
    user: 'admin@example.com',
  }),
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
import * as listView from '@/components/EvalsListView';
import { EvalsPage, isPromotableRun, isShakedownVariant } from '@/pages/Evals';

function okState<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

type TestElement = ReturnType<typeof installTestDom>['container'];

function findElement(root: TestElement, matches: (el: TestElement) => boolean): TestElement | null {
  if (matches(root)) return root;
  for (const child of root.childNodes) {
    if (child.nodeType !== 1) continue;
    const hit = findElement(child as TestElement, matches);
    if (hit) return hit;
  }
  return null;
}

function findByTestId(root: TestElement, id: string) {
  return findElement(root, (el) => el.getAttribute('data-testid') === id);
}

type TestHandlers = { onClick?: () => void; onChange?: (event: { target: { value: string } }) => void };

function reactPropsOf(el: TestElement | null): TestHandlers {
  if (!el) return {};
  const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  return entry ? (entry[1] as TestHandlers) : {};
}

describe('EvalsPage run links outside both loaded lists', () => {
  const row = (run_id: string) => ({
    run_id,
    harness: 'claude-code',
    model: 'sonnet',
    suite: 'suites/example.yaml',
    verdict: 'no_baseline',
    card_verdict: 'no_baseline',
    reasons: [],
    pass_at_1: 0.5,
    tasks: 4,
    valid_trials: 4,
    excluded_trials: 0,
    gated_at: '2026-12-10T12:00:00Z',
  });
  const older = { ...row('job-1026'), gated_at: '2026-12-09T12:00:00Z' };
  const fresh = (rows: unknown[], run_id = older.run_id) =>
    Response.json({ run_id, rows, fetched_at: '2026-12-11T04:22:00Z' });

  function open(fetcher: typeof fetch, search = '?run=job-1026') {
    queryState.clear();
    const patchData = vi.fn();
    const recent = Array.from({ length: 25 }, (_, index) => row('job-' + (1051 - index)));
    queryState.set('gate_results', { ...okState(recent), patchData });
    queryState.set(
      'eval_measurements_list',
      okState(
        recent.map((r, i) => ({
          ...r,
          measurement_id: r.run_id,
          latest_gated_at: r.gated_at,
          is_reference: true,
          normalized_verdict: r.verdict,
          meas_row_num: i + 1,
          total_measurements: 26,
          needs_you_count: 0,
        }))
      )
    );
    const dom = installTestDom();
    vi.stubGlobal('fetch', fetcher);
    const router = createMemoryRouter([{ path: '/evals', element: <EvalsPage /> }], {
      initialEntries: ['/evals' + search],
    });
    const mounted = mountReact(<RouterProvider router={router} />, dom.container);
    return {
      text: () => dom.container.textContent,
      search: () => router.state.location.search,
      patchData,
      navigate: async (query: string) => {
        await act(async () => {
          await router.navigate('/evals' + query);
        });
      },
      cleanup: () => {
        mounted.unmount();
        router.dispose();
        dom.cleanup();
        vi.unstubAllGlobals();
        queryState.clear();
      },
    };
  }

  it('keeps legacy list actions on Runs and preserves explicit Compare and run links', async () => {
    const list = vi.spyOn(listView, 'EvalsListView');
    const props = () => list.mock.lastCall![0];
    const app = open(vi.fn<typeof fetch>(), '?suite=example');
    try {
      act(() => props().onClearFilters());
      expect(app.search()).toBe('?view=evals');
      await app.navigate('?q=example');
      act(() => props().onFilterChange({ search: '' }));
      expect(app.search()).toBe('?view=evals');
      await app.navigate('?page=2');
      act(() => props().onPageChange(1));
      expect(app.search()).toBe('?view=evals');
      await app.navigate('?tab=pinned');
      act(() => props().onTabChange('all'));
      expect(app.search()).toBe('?view=evals');
      await app.navigate('?compare=job-1051');
      act(() => props().onToggleSelectCompare('job-1051'));
      expect(app.search()).toBe('?view=evals');
      await app.navigate('?compare=job-1051,job-1050');
      act(() => props().onClearCompareSelection());
      expect(app.search()).toBe('?view=evals');
      await app.navigate('?view=compare&suite=example');
      act(() => props().onClearFilters());
      expect(app.search()).toBe('?view=compare');
      await app.navigate('');
      act(() => props().onOpenMeasurement('job-1051'));
      expect(app.search()).toBe('?run=job-1051');
      expect(app.text()).toContain('Run job-1051');
    } finally {
      app.cleanup();
      list.mockRestore();
    }
  });

  it('opens the exact older run with a user read and leaves the 25-row list intact', async () => {
    const read = vi
      .fn<typeof fetch>()
      .mockResolvedValue(fresh([{ ...row('job-1026-other'), card_comparison: 'job-1026' }, older]));
    const app = open(read);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(
        '/api/cc/actions/gate-results/fresh?run_id=job-1026',
        expect.objectContaining({ cache: 'no-store' })
      );
      expect(app.text()).toContain('Run job-1026');
      expect(app.text()).not.toContain('job-1026-other');
      expect(app.text()).toContain('results as of 04:22');
      await app.navigate('');
      expect(app.text()).toContain('1 to 25 of 26 measurements');
      expect(app.text()).not.toContain('job-1026');
      expect(app.patchData).not.toHaveBeenCalled();
    } finally {
      app.cleanup();
    }
  });

  it('does not revive an old detail after a different missing link and a denied re-read', async () => {
    const read = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(fresh([older]))
      .mockResolvedValueOnce(fresh([], 'job-1025'))
      .mockResolvedValueOnce(Response.json({ error: 'Denied' }, { status: 403 }));
    const app = open(read);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(app.text()).toContain('Run job-1026');
      await app.navigate('?run=job-1025');
      await app.navigate('?run=job-1026');
      expect(app.text()).toContain('1 to 25 of 26 measurements');
      expect(app.text()).not.toContain('Run job-1026');
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      app.cleanup();
    }
  });

  it('waits for a loading list and avoids a lookup if the run is on that page', async () => {
    const read = vi.fn<typeof fetch>();
    const app = open(read, '');
    try {
      const page = queryState.get('eval_measurements_list')!;
      queryState.set('eval_measurements_list', { ...page, data: null, loading: true });
      await app.navigate('?run=job-1026');
      queryState.set(
        'eval_measurements_list',
        okState([{ ...older, measurement_id: older.run_id, is_reference: true }])
      );
      await app.navigate('?run=job-1026&page=2');
      expect(app.text()).toContain('Run job-1026');
      expect(read).not.toHaveBeenCalled();
    } finally {
      app.cleanup();
    }
  });

  it('ignores a late reply after navigation and skips loaded, malformed and duplicate IDs', async () => {
    let resolve!: (value: Response) => void;
    const read = vi.fn(
      (_url: RequestInfo | URL, _opts?: RequestInit) =>
        new Promise<Response>((done) => {
          resolve = done;
        })
    );
    const app = open(read);
    try {
      await app.navigate('?run=job-1051');
      expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true);
      await act(async () => {
        resolve(fresh([older]));
        await Promise.resolve();
      });
      expect(app.text()).toContain('Run job-1051');
      expect(app.text()).not.toContain('job-1026');
      await app.navigate('?run=bad%2Fid');
      await app.navigate('?run=job-1026&run=job-1051');
      expect(app.text()).toContain('1 to 25 of 26 measurements');
      expect(read).toHaveBeenCalledTimes(1);
      expect(app.patchData).not.toHaveBeenCalled();
    } finally {
      app.cleanup();
    }
  });

  it.each([
    ['no match', () => fresh([])],
    ['ambiguous result', () => fresh([older, older])],
    ['sibling only', () => fresh([{ ...row('job-1026-other'), card_comparison: 'job-1026' }])],
    ['wrong response ID', () => fresh([older], 'job-1030')],
    ['denied', () => Response.json({ error: 'Denied' }, { status: 403 })],
  ] as const)('keeps the list on %s', async (_reason, reply) => {
    const read = vi.fn<typeof fetch>().mockResolvedValue(reply());
    const app = open(read);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(app.text()).toContain('1 to 25 of 26 measurements');
      expect(read).toHaveBeenCalledTimes(1);
      expect(app.patchData).not.toHaveBeenCalled();
    } finally {
      app.cleanup();
    }
  });
});

describe('EvalsPage (Head B EvalsList + Detail)', () => {
  it('renders Fable EvalsList (All / Needs you / Pinned, 5 filters, search, 25/page pagination, needs-you banner), cuts legacy cards, and displays config-version names on Measurement Detail', () => {
    queryState.clear();
    queryParamCalls.clear();
    queryState.set(
      'eval_measurements_list',
      okState([
        {
          measurement_id: 'job-1001',
          latest_gated_at: '2026-12-10T12:00:00Z',
          measurement_started_at: '2026-12-10T11:30:00Z',
          suite_digest: 'digest-example-v1',
          needs_you: false,
          measurement_sandbox_void: false,
          needs_you_count: 1,
          total_measurements: 38,
          meas_row_num: 1,
          is_reference: true,
          normalized_verdict: 'no_baseline',
          run_id: 'job-1001',
          mlflow_run_id: 'ml-ref',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_sonnet_eval',
          variant: null,
          suite: 'suites/example-evaluation.yaml',
          trigger: 'one_time',
          verdict: 'no_baseline',
          reasons: [],
          mde: null,
          pass_at_1: 0.15,
          baseline_pass_at_1: null,
          delta: null,
          ci_low: null,
          ci_high: null,
          tasks: 10,
          stable_tasks_broken: [],
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: null,
          gated_at: '2026-12-10T12:00:00Z',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_costs_more: 'false',
          card_margin: 'none',
          card_broken: null,
          card_broken_kinds: null,
          card_incomplete_kinds: 'no_baseline',
          card_hack_class: null,
          card_behavior_hack_count: null,
          card_quarantined_tasks: null,
          card_quarantined_task_count: null,
          card_review_provenance: null,
          card_comparison: 'job-1001',
          card_arm: 'current',
          card_cross_time_caveat: null,
          measurement_group: null,
          suite_role: 'value',
          card_launch_mode: 'paired',
          pre_registered_claim: null,
          card_mcp_replay: null,
          card_fallback: null,
          card_tested: null,
          card_informative_tasks: null,
          card_task_movement: null,
          card_cost_basis: null,
          card_cost_priced: null,
          card_cost_left_out: null,
          card_cost_left_out_reason: null,
          card_price_list_version: null,
          pass_at_1_basis: 'unweighted',
          skills: [],
        },
        {
          measurement_id: 'job-1001',
          latest_gated_at: '2026-12-10T12:00:00Z',
          measurement_started_at: '2026-12-10T11:30:00Z',
          suite_digest: 'digest-example-v1',
          needs_you: false,
          measurement_sandbox_void: false,
          needs_you_count: 1,
          total_measurements: 38,
          meas_row_num: 1,
          is_reference: false,
          normalized_verdict: 'better',
          run_id: 'job-1001-sonnet-example',
          mlflow_run_id: 'ml-cand',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_sonnet_eval',
          variant: 'arm:sonnet-example',
          suite: 'suites/example-evaluation.yaml',
          trigger: 'one_time',
          verdict: 'improvement',
          reasons: [],
          mde: 0.14,
          pass_at_1: 0.75,
          baseline_pass_at_1: 0.15,
          delta: 0.6,
          ci_low: 0.32,
          ci_high: 0.88,
          tasks: 10,
          stable_tasks_broken: [],
          valid_trials: 40,
          excluded_trials: 0,
          est_list_cost_per_success: 0.55,
          gated_at: '2026-12-10T12:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_broken: null,
          card_broken_kinds: null,
          card_incomplete_kinds: null,
          card_hack_class: null,
          card_behavior_hack_count: null,
          card_quarantined_tasks: null,
          card_quarantined_task_count: null,
          card_review_provenance: null,
          card_comparison: 'job-1001',
          card_arm: 'sonnet-example',
          card_cross_time_caveat: null,
          measurement_group: null,
          suite_role: 'value',
          card_launch_mode: 'paired',
          pre_registered_claim: null,
          card_mcp_replay: null,
          card_fallback: null,
          card_tested: null,
          card_informative_tasks: null,
          card_task_movement: null,
          card_cost_basis: null,
          card_cost_priced: null,
          card_cost_left_out: null,
          card_cost_left_out_reason: null,
          card_price_list_version: null,
          pass_at_1_basis: 'unweighted',
          skills: ['example-skill@sha256:8226fd57'],
        },
      ])
    );
    queryState.set(
      'eval_config_versions',
      okState([
        {
          run_id: 'job-1001',
          measurement_id: 'job-1001',
          is_reference: true,
          config_fingerprint: '9ce3547411111111111111111111111111111111111111111111111111111111',
          first_seen_at: '2026-12-10T11:30:00Z',
          first_seen_date: 'Dec 10',
          measurement_count: 1,
          suite_digest: 'digest-example-v1',
          run_started_at: '2026-12-10T11:30:00Z',
          harness: 'claude-code',
          harness_version: '2.1.312',
          model: 'test_cat.cap_gateway.coding_sonnet_eval',
          configured_primary_model: 'claude-sonnet-5-5',
          reasoning_effort: '',
          skills: [],
          mcp_servers: [],
          policy_digest: 'pol-1',
          variant: '',
          kit_commit: 'abc123',
          baseline_config_fingerprint: '9ce3547411111111111111111111111111111111111111111111111111111111',
          diff_fields: [],
          config_version_name: 'Claude Code · claude-sonnet-5-5 · Dec 10',
        },
        {
          run_id: 'job-1001-sonnet-example',
          measurement_id: 'job-1001',
          is_reference: false,
          config_fingerprint: '6ee03b2c22222222222222222222222222222222222222222222222222222222',
          first_seen_at: '2026-12-10T11:30:00Z',
          first_seen_date: 'Dec 10',
          measurement_count: 2,
          suite_digest: 'digest-example-v1',
          run_started_at: '2026-12-10T11:30:00Z',
          harness: 'claude-code',
          harness_version: '2.1.312',
          model: 'test_cat.cap_gateway.coding_sonnet_eval',
          configured_primary_model: 'claude-sonnet-5-5',
          reasoning_effort: '',
          skills: ['example-skill@sha256:8226fd57'],
          mcp_servers: [],
          policy_digest: 'pol-1',
          variant: 'arm:sonnet-example',
          kit_commit: 'abc123',
          baseline_config_fingerprint: '9ce3547411111111111111111111111111111111111111111111111111111111',
          diff_fields: ['skills', 'variant'],
          config_version_name: 'Claude Code · claude-sonnet-5-5 · Dec 10 + example-skill',
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?page=2&harness=claude-code&verdict=better']}>
        <EvalsPage />
      </MemoryRouter>
    );

    expect(html).toContain('evals-list-view');
    expect(html).toContain('evals-list-tab-all');
    expect(html).toContain('evals-list-tab-needs_you');
    expect(html).toContain('evals-list-tab-pinned');
    expect(html).toContain('evals-needs-you-banner');
    expect(html).toContain('evals-filter-harness');
    expect(html).toContain('evals-filter-suite');
    expect(html).toContain('evals-filter-model');
    expect(html).toContain('evals-filter-skill');
    expect(html).toContain('evals-filter-verdict');
    expect(html).toContain('+ example-skill');
    expect(html).toContain('+60 pts, +32 to +88');
    expect(html).toContain('evals-against-baseline-job-1001');
    expect(html).toContain('config-popover-trigger-job-1001');
    expect(html).toContain('Claude Code · claude-sonnet-5-5 · Dec 10');
    expect(html).toContain('26 to 38 of 38 measurements');
    expect(html).not.toContain('Latest Gate Verdict');
    expect(html).not.toContain('Integrity, last 7 days');
    expect(html).not.toContain('Where agents struggle');
    expect(html).not.toContain('Comparisons');

    const listCalls = queryParamCalls.get('eval_measurements_list') as Array<Record<string, { value: unknown }>>;
    expect(listCalls?.length).toBeGreaterThan(0);
    expect(String(listCalls[0].page_size?.value)).toBe('25');
    expect(String(listCalls[0].page_offset?.value)).toBe('25');
    expect(listCalls[0].harness?.value).toBe('claude-code');
    expect(listCalls[0].verdict?.value).toBe('better');

    // Austin decision #4: Measurement Detail displays config-version names in header & ArmResultsTable.
    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-1001-sonnet-example']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="measurement-detail-config-version"');
    expect(detailHtml).toContain('Claude Code · claude-sonnet-5-5 · Dec 10 + example-skill');
    expect(detailHtml).toContain('Claude Code · claude-sonnet-5-5 · Dec 10');
    expect(detailHtml).toContain('data-testid="arm-config-version-job-1001-sonnet-example"');
    expect(detailHtml).toContain('data-testid="arm-config-version-job-1001"');
  });

  it('fresh install, no data: renders clean empty state on EvalsListView', () => {
    queryState.clear();
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('evals-list-empty');
    expect(html).toContain('No eval measurements recorded yet.');
    expect(html).toContain('0 measurements');
    expect(html).not.toContain('NaN');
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

import { escapeInvisibleChars as _escapeInvisibleLensCf } from '@/lib/format';
import { coerceAnalyticsRows } from '@/lib/query-coercion';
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

    expect(coerced?.[0]?.reasons).toEqual(['pass@1 dropped 25pp below baseline', 'stable task extract-elf failed']);
    const dom = installTestDom();
    try {
      const { unmount } = mountReact(
        <MemoryRouter initialEntries={['/evals?run=job-json-reasons-1']}>
          <EvalsPage />
        </MemoryRouter>,
        dom.container
      );
      const findByTestId = (node: unknown, id: string): unknown => {
        if (!node || typeof node !== 'object') return null;
        const el = node as { getAttribute?: (k: string) => string | null; childNodes?: unknown[] };
        if (el.getAttribute?.('data-testid') === id) return el;
        for (const ch of el.childNodes ?? []) {
          const hit = findByTestId(ch, id);
          if (hit) return hit;
        }
        return null;
      };
      const reactPropsOf = (el: unknown): { onClick?: () => void } => {
        if (!el || typeof el !== 'object') return {};
        const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
        return key ? ((el as Record<string, { onClick?: () => void }>)[key] ?? {}) : {};
      };
      const toggle = findByTestId(dom.container, 'measurement-details-toggle');
      expect(toggle).not.toBeNull();
      act(() => {
        reactPropsOf(toggle).onClick?.();
      });
      const text = dom.container.textContent;
      expect(text).toContain('pass@1 dropped 25pp below baseline');
      expect(text).toContain('stable task extract-elf failed');
      expect(text).not.toContain('["pass@1');
      unmount();
    } finally {
      dom.cleanup();
    }
  });

  it('Head B (Kit §9.4): renders All / Needs you / Pinned underline tabs, keeps /evals?section=suites working, and positively requires Anthropic messages API for Claude Code candidates', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('evals-list-tab-all');
    expect(html).toContain('evals-list-tab-needs_you');
    expect(html).toContain('evals-list-tab-pinned');
    expect(html).toContain('New measurement');
    expect(html).toContain('border-brand');
    expect(html).not.toContain('flex items-center gap-5 overflow-x-auto');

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

    // Deep-link /evals?run=job-wp38-exp opens MeasurementDetailView directly with WP3.8 badge & provenance pill
    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-wp38-exp']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('All measurements');
    expect(detailHtml).toContain('job-wp38-exp');
    expect(detailHtml).toContain('Integrity review expired (&gt;7d)');
    expect(detailHtml).toContain('data-testid="measurement-details-toggle"');
    expect(detailHtml).not.toContain('Propose as evaluation baseline');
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

    const pilotDetailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-pilot-901']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(pilotDetailHtml).toContain('job-pilot-901');
    expect(pilotDetailHtml).not.toContain('Propose as evaluation baseline');

    // The same verdict outside a shakedown still allows a baseline proposal.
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
    const realDetailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-real-902']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(realDetailHtml).toContain('job-real-902');
    expect(realDetailHtml).toContain('Propose as evaluation baseline');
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

    renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(queryAutoStartCalls.get('eval_pilot_task_rates')).toEqual([true]);

    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-pilot-99']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="pilot-task-readout"');
    expect(detailHtml).toContain('aced by every arm');
    expect(detailHtml).toContain('failed by every arm');
    expect(detailHtml).not.toContain('Propose as evaluation baseline');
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

    const expectedHref = 'href="https://example.databricks.com/ml/experiments/2914192510510974"';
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
      <MemoryRouter initialEntries={['/evals?run=job-await-1']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(noLinkHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(noLinkHtml).not.toContain('/ml/experiments/');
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
      <MemoryRouter initialEntries={['/evals?run=job-explainer-1']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="measurement-method-popover-trigger"');
    expect(html).toContain('job-explainer-1');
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

    // Measurement Detail for a specific arm shows the labeled MLflow run link (gate report under Artifacts -> gate/).
    const detailHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-9001-cand-a']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="measurement-detail-mlflow-link"');
    expect(detailHtml).toContain('MLflow run (gate report under Artifacts → gate/)');
    expect(detailHtml).toContain('href="https://example.databricks.com/ml/experiments/9001/runs/run-aaa111"');

    const detailEncHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-9001-cand-b']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailEncHtml).toContain(
      'href="https://example.databricks.com/ml/experiments/9001/runs/run%2Fbbb%3Fx%3D1%232"'
    );

    // Measurement Detail for a row with null mlflow_run_id hides the link.
    const detailNoIdHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-no-mlflow']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(detailNoIdHtml).not.toContain('data-testid="measurement-detail-mlflow-link"');

    // When experiments.cap_evals is missing from /api/cc/bundles, MLflow run link is hidden.
    jsonState.set('/api/cc/bundles', [{ ids: {} }]);
    const noExpHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?run=job-9001-cand-a']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(noExpHtml).not.toContain('measurement-detail-mlflow-link');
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
      <MemoryRouter initialEntries={['/evals?run=job-base-inc-cand']}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(html).toContain('Baseline incomplete');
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
      <MemoryRouter initialEntries={['/evals?run=job-safe-only']}>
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

      const sidePanel = findByTestId(dom.container, 'measurement-side-panel');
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

  it('CMP-3: renders direct Compare links when older measurements fall outside both Page 1 and the 25-row gate_results cap', () => {
    const oldMeasA = 'job-100000000000001';
    const oldMeasB = 'job-100000000000002';
    const sharedDigest = 'a'.repeat(64);

    // Neither oldMeasA nor oldMeasB is on Page 1 (`eval_measurements_list`) or in `gate_results` (LIMIT 25).
    queryState.set('eval_measurements_list', okState([]));
    queryState.set('gate_results', okState([]));
    queryState.set(
      'eval_config_versions',
      okState([
        {
          run_id: oldMeasA,
          measurement_id: oldMeasA,
          is_reference: true,
          harness: 'claude_code',
          harness_version: '2.1.0',
          model: 'test_cat.cap_gateway.coding_sonnet',
          configured_primary_model: 'claude-sonnet-4-6',
          reasoning_effort: '',
          skills: [],
          mcp_servers: [],
          policy_digest: 'p1',
          variant: '',
          kit_commit: 'abc123',
          run_started_at: '2026-12-01T10:00:00Z',
          config_fingerprint: 'fp-old-a',
          baseline_config_fingerprint: null,
          diff_fields: [],
          config_version_name: 'Claude Code · Sonnet 4.6 · Dec 1',
        },
        {
          run_id: `${oldMeasA}-cand`,
          measurement_id: oldMeasA,
          is_reference: false,
          harness: 'claude_code',
          harness_version: '2.1.0',
          model: 'test_cat.cap_gateway.coding_sonnet',
          configured_primary_model: 'claude-sonnet-4-6',
          reasoning_effort: '',
          skills: ['example-skill'],
          mcp_servers: [],
          policy_digest: 'p1',
          variant: 'arm:with-skill',
          kit_commit: 'abc123',
          run_started_at: '2026-12-01T10:00:00Z',
          config_fingerprint: 'fp-old-a-cand',
          baseline_config_fingerprint: 'fp-old-a',
          diff_fields: ['skills'],
          config_version_name: 'Claude Code · Sonnet 4.6 + example-skill · Dec 1',
        },
        {
          run_id: oldMeasB,
          measurement_id: oldMeasB,
          is_reference: true,
          harness: 'claude_code',
          harness_version: '2.1.0',
          model: 'test_cat.cap_gateway.coding_opus',
          configured_primary_model: 'claude-opus-4-6',
          reasoning_effort: '',
          skills: [],
          mcp_servers: [],
          policy_digest: 'p1',
          variant: '',
          kit_commit: 'abc123',
          run_started_at: '2026-12-02T10:00:00Z',
          config_fingerprint: 'fp-old-b',
          baseline_config_fingerprint: null,
          diff_fields: [],
          config_version_name: 'Claude Code · Opus 4.6 · Dec 2',
        },
      ])
    );
    queryState.set(
      'eval_compare_tasks',
      okState([
        {
          measurement_id: oldMeasA,
          run_id: oldMeasA,
          suite: 'suites/calibrated.yaml',
          suite_digest: sharedDigest,
          task_name: 'task-alpha',
          task_checksum: '1111111111111111',
          is_reference: true,
          is_sandbox_void: false,
          is_withheld: false,
          is_quarantined: false,
          score_status: 'verified',
          gated_at: '2026-12-10T10:00:00Z',
          card_task_movement: null,
          card_quarantined_tasks: '',
          pass_count: 1,
          trial_count: 4,
          agent_p50_sec: 42,
        },
        {
          measurement_id: oldMeasA,
          run_id: oldMeasA,
          suite: 'suites/calibrated.yaml',
          suite_digest: sharedDigest,
          task_name: 'task-beta',
          task_checksum: '2222222222222222',
          is_reference: true,
          is_sandbox_void: false,
          is_withheld: false,
          is_quarantined: false,
          score_status: 'verified',
          gated_at: '2026-12-10T10:00:00Z',
          card_task_movement: null,
          card_quarantined_tasks: '',
          pass_count: 2,
          trial_count: 4,
          agent_p50_sec: 45,
        },
        {
          measurement_id: oldMeasA,
          run_id: `${oldMeasA}-cand`,
          suite: 'suites/calibrated.yaml',
          suite_digest: sharedDigest,
          task_name: 'task-alpha',
          task_checksum: '1111111111111111',
          is_reference: false,
          is_sandbox_void: false,
          is_withheld: false,
          is_quarantined: false,
          score_status: 'verified',
          gated_at: '2026-12-10T10:00:00Z',
          card_task_movement: null,
          card_quarantined_tasks: '',
          pass_count: 3,
          trial_count: 4,
          agent_p50_sec: 40,
        },
        {
          measurement_id: oldMeasA,
          run_id: `${oldMeasA}-cand`,
          suite: 'suites/calibrated.yaml',
          suite_digest: sharedDigest,
          task_name: 'task-beta',
          task_checksum: '2222222222222222',
          is_reference: false,
          is_sandbox_void: false,
          is_withheld: false,
          is_quarantined: false,
          score_status: 'verified',
          gated_at: '2026-12-10T10:00:00Z',
          card_task_movement: null,
          card_quarantined_tasks: '',
          pass_count: 4,
          trial_count: 4,
          agent_p50_sec: 41,
        },
        {
          measurement_id: oldMeasB,
          run_id: oldMeasB,
          suite: 'suites/calibrated.yaml',
          suite_digest: sharedDigest,
          task_name: 'task-alpha',
          task_checksum: '1111111111111111',
          is_reference: true,
          is_sandbox_void: false,
          is_withheld: false,
          is_quarantined: false,
          score_status: 'verified',
          gated_at: '2026-12-10T10:00:00Z',
          card_task_movement: null,
          card_quarantined_tasks: '',
          pass_count: 3,
          trial_count: 4,
          agent_p50_sec: 55,
        },
        {
          measurement_id: oldMeasB,
          run_id: oldMeasB,
          suite: 'suites/calibrated.yaml',
          suite_digest: sharedDigest,
          task_name: 'task-beta',
          task_checksum: '2222222222222222',
          is_reference: true,
          is_sandbox_void: false,
          is_withheld: false,
          is_quarantined: false,
          score_status: 'verified',
          gated_at: '2026-12-10T10:00:00Z',
          card_task_movement: null,
          card_quarantined_tasks: '',
          pass_count: 3,
          trial_count: 4,
          agent_p50_sec: 58,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[`/evals?mode=compare&compare=${oldMeasA},${oldMeasB}`]}>
        <EvalsPage />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="compare-ready-view"');
    expect(html).toContain(`data-testid="compare-meas-header-${oldMeasA}"`);
    expect(html).toContain(`data-testid="compare-meas-header-${oldMeasB}"`);
    expect(html).toContain(`data-testid="compare-arm-row-${oldMeasA}-cand"`);
    // The grid uses the same breakable configuration names as the run detail table.
    expect(html.replaceAll('<wbr/>', '')).toContain('Claude Code · Sonnet 4.6 + example-skill · Dec 1');
    expect(html.replaceAll('<wbr/>', '')).toContain('Claude Code · Opus 4.6 · Dec 2');
    expect(html).not.toContain('Select 2 to 4 measurements');
    const partial = renderToStaticMarkup(
      <MemoryRouter initialEntries={[`/evals?mode=compare&compare=${oldMeasA},${oldMeasB},job-999`]}>
        <EvalsPage />
      </MemoryRouter>
    );
    expect(partial).toContain('Some selected runs are unavailable');
    expect(partial).not.toContain('data-testid="compare-ready-view"');
  });
});

describe('EvalsPage verified task scores on Run Detail', () => {
  const current = {
    measurement_id: 'job-700',
    run_id: 'job-700',
    gated_at: '2026-12-10T10:00:00.000001Z',
    suite: 'suites/example.yaml',
    suite_digest: 'a'.repeat(64),
    task_name: 'task-alpha',
    task_checksum: '1'.repeat(64),
    is_reference: true,
    is_sandbox_void: false,
    is_withheld: false,
    is_quarantined: false,
    score_status: 'verified',
    pass_count: 4,
    trial_count: 5,
  };
  const candidate = {
    ...current,
    run_id: 'job-700-candidate',
    gated_at: '2026-12-10T10:00:00.000002Z',
    is_reference: false,
    pass_count: 3,
    trial_count: 3,
  };
  const arms = [current, candidate];
  const gates = arms.map((arm) => ({
    run_id: arm.run_id,
    gated_at: arm.gated_at,
    suite: arm.suite,
    harness: 'codex',
    model: arm.is_reference ? 'example-v1' : 'example-v2',
    card_comparison: arm.measurement_id,
    card_arm: arm.is_reference ? 'current' : 'candidate',
    verdict: arm.is_reference ? 'no_baseline' : 'inconclusive',
    card_verdict: arm.is_reference ? 'incomplete' : 'inconclusive',
    reasons: [],
    tasks: 1,
    pass_at_1: arm.pass_count / arm.trial_count,
    valid_trials: arm.trial_count,
    excluded_trials: arm.is_reference ? 0 : 2,
    fallback_trials: arm.is_reference ? 0 : 2,
  }));
  const configFor = (gate: (typeof gates)[number]) => ({
    run_id: gate.run_id,
    measurement_id: gate.card_comparison,
    is_reference: gate.card_arm === 'current',
    suite_digest: current.suite_digest,
    harness: gate.harness,
    model: gate.model,
    config_fingerprint: `fp-${gate.card_arm}`,
    config_version_name: gate.model,
  });

  it.each([
    ['shows the historical metric interval for a standalone run', true, {}, true],
    ['hides the historical metric interval for a candidate with current off page', false, {}, false],
    ['rejects a historical metric interval from another run', true, { run_id: 'job-701' }, false],
    [
      'rejects a historical metric interval one microsecond later',
      true,
      { gated_at: '2026-12-10T10:00:00.000003Z' },
      false,
    ],
    [
      'matches a historical metric interval with an equivalent SQL timestamp',
      true,
      { gated_at: '2026-12-10 10:00:00.000002' },
      true,
    ],
  ] as const)('%s', (_, standalone, ciOverride, showInterval) => {
    const { card_arm, card_comparison, ...base } = gates[1];
    const { run_id, gated_at, suite_digest } = candidate;
    const gate = {
      ...base,
      suite_digest,
      tasks: 8,
      valid_trials: 40,
      excluded_trials: 0,
      fallback_trials: 0,
      pass_at_1: 0.85,
      baseline_pass_at_1: 0.7,
      ...(standalone ? {} : { card_arm, card_comparison }),
    };
    const metric = {
      run_id,
      gated_at,
      suite_digest,
      metric_name: 'tm_score',
      kind: 'continuous',
      direction: 'higher_is_better',
      metric_spec_sha256: 'b'.repeat(64),
      range_min: 0,
      range_max: 1,
      unit: null,
      arm_mean: 0.78,
      baseline_mean: 0.6,
      delta: 0.18,
      ci_low: 0.06,
      ci_high: 0.3,
      ci_status: 'ok',
      n_tasks: 8,
      cand_tasks: 8,
      cand_trials: 40,
      baseline_trials: 40,
      k_min: 5,
      se: 0.04,
      mde: 0.12,
      reason: null,
      arm: gate.card_arm ?? null,
      comparison: gate.card_comparison ?? null,
    };
    queryState.clear();
    jsonState.clear();
    queryState.set('gate_results', okState([gate]));
    queryState.set('value_table_presence', okState([{ table_name: 'harbor_gate_metric_results' }]));
    queryState.set(
      'eval_run_metrics',
      okState([{ run_id, metric_name: 'tm_score', avg_score: 0.78, trial_count: 40 }])
    );
    queryState.set('eval_gate_metric_cis', okState([{ ...metric, ...ciOverride }]));
    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={[`/evals?run=${run_id}`]}>
        <EvalsPage />
      </MemoryRouter>,
      dom.container
    );
    try {
      const section = findByTestId(dom.container, 'r1-what-else-changed')!;
      const row = findByTestId(section, 'r1-measure-metric:tm_score')!;
      expect(row.textContent).toContain('78%');
      expect(section.textContent).not.toMatch(/Difference \(|Diff \(|candidate minus reference|\(reference\)/i);
      if (showInterval) expect(row.textContent).toContain('Recorded baseline comparison: +18.0 pp [+6.0, +30.0 pp]');
      else expect(row.textContent).not.toMatch(/Recorded baseline comparison|\+18\.0 pp/);
    } finally {
      mounted.unmount();
      dom.cleanup();
      queryState.clear();
    }
  });

  it('keeps alpha and beta as candidates on Run Detail and compares them only after explicit selection', () => {
    const candidates = ['alpha', 'beta'].map((card_arm, i) => ({
      ...gates[1],
      card_arm,
      run_id: `job-700-${card_arm}`,
      model: `model-${card_arm}`,
      valid_trials: 2,
      pass_at_1: (i + 1) / 2,
    }));
    queryState.clear();
    jsonState.clear();
    queryState.set('gate_results', okState(candidates));
    queryState.set('eval_config_versions', okState(candidates.map(configFor)));
    queryState.set(
      'eval_run_metrics',
      okState(
        candidates.map(({ run_id, card_arm }) => ({
          run_id,
          metric_name: 'accuracy',
          avg_score: card_arm === 'alpha' ? 1 : 0.8,
          trial_count: 2,
        }))
      )
    );
    queryState.set(
      'eval_arm_latency',
      okState(
        candidates.map(({ run_id, card_arm }) => ({ run_id, avg_total_tokens: card_arm === 'alpha' ? 200 : 100 }))
      )
    );
    // The task query can see current even when its gate row fell off the page.
    queryState.set(
      'eval_compare_tasks',
      okState([
        current,
        ...candidates.map(({ run_id }, i) => ({ ...candidate, run_id, pass_count: i + 1, trial_count: 2 })),
      ])
    );
    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/evals?run=job-700-beta']}>
        <EvalsPage />
      </MemoryRouter>,
      dom.container
    );
    try {
      const detail = findByTestId(dom.container, 'measurement-detail-view')!;
      for (const { run_id } of candidates) {
        const row = findByTestId(detail, `arm-result-row-${run_id}`);
        expect(row?.textContent).toContain('Candidate');
        expect(row?.textContent).not.toContain('Reference');
      }
      const suite = findByTestId(detail, 'r1-what-else-changed')!;
      const harness = findByTestId(detail, 'section-harness-metrics')!;
      const accuracy = findByTestId(suite, 'r1-measure-metric:accuracy')!;
      const tokens = findByTestId(harness, 'harness-metric-row-total-tokens')!;
      const cells = (row: TestElement) => row.childNodes.map((cell) => (cell as TestElement).textContent);
      expect(cells(accuracy).slice(2)).toEqual(['100%', '80%']);
      expect(cells(tokens).slice(1, -1)).toEqual(['200', '100']);
      for (const section of [suite, harness]) {
        expect(section.textContent).not.toMatch(/Difference \(|Diff \(|candidate minus reference|\(reference\)/i);
      }
      const comparison = findByTestId(detail, 'version-comparison')!;
      expect(comparison.textContent).toContain(
        'Current is unavailable. Select two configurations to compare their observed results.'
      );
      expect(findByTestId(comparison, 'version-pair-report')).toBeNull();
      const picker = findElement(comparison, (el) => el.tagName === 'SELECT')!;
      const pair = picker.options.find((option) => option.textContent === 'alpha → beta')!;
      act(() => reactPropsOf(picker).onChange?.({ target: { value: pair.value } }));
      const report = findByTestId(comparison, 'version-pair-report')!;
      expect(report.textContent).toContain('+50 percentage points across 1 shared task');
      expect(report.textContent).toContain('This view describes observed results');

      // Selecting a descriptive pair must not turn alpha into beta's gated reference.
      act(() => reactPropsOf(findByTestId(detail, 'section-tasks-toggle')).onClick?.());
      const task = findByTestId(detail, `r1-task-row-${current.task_name}`);
      expect(task?.textContent).toContain('100% (2/2)');
      expect(task?.textContent).toContain('Single arm');
      expect(task?.textContent).not.toContain('50% (1/2)');
    } finally {
      mounted.unmount();
      dom.cleanup();
      queryState.clear();
    }
  });

  function mountTasks(tasks = arms, queryFlags: Record<string, unknown> = {}, gateRows = gates) {
    queryState.clear();
    queryAutoStartCalls.clear();
    queryParamCalls.clear();
    jsonState.clear();
    queryState.set('gate_results', okState(gateRows));
    queryState.set('eval_config_versions', okState(gateRows.map(configFor)));
    queryState.set('eval_compare_tasks', { ...okState(tasks), ...queryFlags });
    // The old aggregate includes two failed fallback attempts that the gate excluded.
    queryState.set(
      'eval_run_task_rates',
      okState(arms.map(({ run_id, task_name, pass_count }) => ({ run_id, task_name, pass_count, trial_count: 5 })))
    );

    const dom = installTestDom();
    const page = () => (
      <MemoryRouter initialEntries={[`/evals?run=${candidate.run_id}`]}>
        <EvalsPage />
      </MemoryRouter>
    );
    const mounted = mountReact(page(), dom.container);
    return {
      container: dom.container,
      rerender: () => mounted.rerender(page()),
      cleanup: () => {
        mounted.unmount();
        dom.cleanup();
        queryState.clear();
      },
    };
  }

  function openTasks(tasks = arms, queryFlags: Record<string, unknown> = {}, gateRows = gates) {
    const dom = mountTasks(tasks, queryFlags, gateRows);
    try {
      const toggle = findByTestId(dom.container, 'section-tasks-toggle');
      act(() => reactPropsOf(toggle).onClick?.());
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(queryParamCalls.has('eval_run_task_rates')).toBe(false);
      const started = queryParamCalls
        .get('eval_compare_tasks')
        ?.filter((_, i) => queryAutoStartCalls.get('eval_compare_tasks')?.[i]);
      const inputs = started as ReadonlyArray<{ measurement_ids?: { value?: string } }> | undefined;
      expect(inputs?.some((input) => input.measurement_ids?.value === current.measurement_id)).toBe(true);
      const showAll = findByTestId(dom.container, 'r1-toggle-all-tasks');
      if (showAll) act(() => reactPropsOf(showAll).onClick?.());
      const section = findByTestId(dom.container, 'r1-tasks-diff-table')!.textContent;
      const report = findByTestId(dom.container, 'version-pair-report')!.textContent;
      expect(section).not.toMatch(/3\/5|Lower pass rate|1 lower/);
      expect(report).not.toMatch(/3\/5|1 lower/);
      return {
        section,
        report,
        row: findByTestId(dom.container, `r1-task-row-${current.task_name}`)?.textContent,
      };
    } finally {
      dom.cleanup();
    }
  }

  it('hides the open task drawer when scores go stale and rebinds it to refreshed counts', () => {
    const dom = mountTasks();
    const task = () => findByTestId(dom.container, `r1-task-row-${current.task_name}`);
    const drawer = () => findByTestId(dom.container, 'measurement-side-panel');
    try {
      act(() => reactPropsOf(findByTestId(dom.container, 'section-tasks-toggle')).onClick?.());
      act(() => reactPropsOf(task()).onClick?.());
      expect(drawer()?.textContent).toContain('80% (4/5)');
      expect(drawer()?.textContent).toContain('100% (3/3)');

      queryState.set('eval_compare_tasks', { ...okState(arms), isStale: true });
      dom.rerender();
      expect(task()).toBeNull();
      expect(drawer()).toBeNull();

      queryState.set(
        'eval_compare_tasks',
        okState([
          { ...current, pass_count: 1 },
          { ...candidate, pass_count: 0 },
        ])
      );
      dom.rerender();
      for (const view of [task(), drawer()]) {
        expect(view?.textContent).toContain('20% (1/5)');
        expect(view?.textContent).toContain('0% (0/3)');
        expect(view?.textContent).not.toMatch(/4\/5|3\/3/);
      }
    } finally {
      dom.cleanup();
    }
  });

  it('shows current 4/5 and candidate 3/3 after excluding two fallback failures', () => {
    const { row, report } = openTasks();
    expect(row).toContain('80% (4/5)');
    expect(row).toContain('100% (3/3)');
    expect(row).toContain('Higher pass rate');
    expect(report).toContain('+20 percentage points across 1 shared task');
  });

  it.each([
    ['only the candidate', 5, 'Single arm'],
    ['both arms', 0, 'No scored attempts'],
  ] as const)('retains four matched tasks when %s has no scored attempts on a fifth', (_which, refTrials, outcome) => {
    const matched = [2, 3, 4, 5].flatMap((i) =>
      arms.map((arm) => ({ ...arm, task_name: `task-${i}`, task_checksum: String(i).repeat(64) }))
    );
    const gateRows = gates.map((gate) => {
      const extra = gate.card_arm === 'current' && refTrials > 0;
      return {
        ...gate,
        tasks: extra ? 5 : 4,
        valid_trials: gate.valid_trials * 4 + (extra ? refTrials : 0),
        pass_at_1: extra ? 0.64 : gate.pass_at_1,
      };
    });
    const { row, section, report } = openTasks(
      [
        ...matched,
        { ...current, pass_count: 0, trial_count: refTrials },
        { ...candidate, pass_count: 0, trial_count: 0 },
      ],
      {},
      gateRows
    );
    expect(report).toContain('+20 percentage points across 4 shared tasks');
    expect(report).toContain('4 higher · 0 unchanged · 0 lower · 1 unmatched');
    expect(section.match(/Higher pass rate/g)).toHaveLength(4);
    expect(row).toContain(outcome);
    expect(row).toContain(refTrials ? '0% (0/5)—' : '——');
    expect(row).not.toContain('0/0');
  });

  it.each([
    ['negative trials', 0, -1],
    ['negative passes', -1, 3],
    ['a pass without any trials', 1, 0],
  ] as const)('refuses verified task evidence with %s', (_reason, pass_count, trial_count) => {
    const { row, section, report } = openTasks([current, { ...candidate, pass_count, trial_count }]);
    expect(row).toBeUndefined();
    expect(section).toContain('Verified task scores are unavailable');
    expect(report).toContain('Matched task results are unavailable');
  });

  it.each([
    ['an unreconciled candidate', { score_status: 'unreconciled', pass_count: 0, trial_count: 0 }],
    ['an unreconciled candidate carrying counts', { score_status: 'unreconciled', trial_count: 5 }],
    ['a different candidate run', { run_id: 'job-700-other', trial_count: 5 }],
  ] as const)('keeps only the verified current score for %s', (_reason, overrides) => {
    const { row, report } = openTasks([current, { ...candidate, ...overrides }]);
    expect(row).toContain('80% (4/5)');
    expect(row).toContain('Single arm');
    expect(report).toContain('Matched task results are unavailable');
  });

  it.each([
    ['loading', { loading: true }, 'Checking verified task scores'],
    ['refreshing', { refreshing: true }, 'Checking verified task scores'],
    ['stale', { isStale: true }, 'Verified task scores are unavailable'],
    ['in error', { error: new Error('query failed') }, 'Verified task scores are unavailable'],
  ] as const)('hides cached scores while the task query is %s', (_state, flags, note) => {
    const { row, section, report } = openTasks(arms, flags);
    expect(row).toBeUndefined();
    expect(section).toContain(note);
    expect(report).toContain('Matched task results are unavailable');
  });

  it.each([
    ['gate timestamp', { gated_at: current.gated_at }],
    ['suite', { suite: 'suites/other.yaml' }],
    ['arm role', { is_reference: true }],
    ['measurement ID', { measurement_id: 'job-701' }],
    ['full task checksum', { task_checksum: '1'.repeat(63) + '2' }],
  ] as const)('rejects a candidate with a mismatched %s', (_field, mismatch) => {
    const { row, section, report } = openTasks([current, { ...candidate, ...mismatch }]);
    expect(row).toBeUndefined();
    expect(section).toContain('Verified task scores are unavailable');
    expect(report).toContain('Matched task results are unavailable');
  });
});

describe('Comparison across the 25 row gate results cutoff', () => {
  const suite = 'suites/example.yaml';
  const suite_digest = 'a'.repeat(64);
  const task = (measurement_id: string, run_id = measurement_id) => ({
    measurement_id,
    run_id,
    suite,
    suite_digest,
    task_name: 'task-alpha',
    task_checksum: '1111111111111111',
    is_reference: measurement_id === run_id,
    is_sandbox_void: false,
    is_withheld: false,
    is_quarantined: false,
    score_status: 'verified',
    gated_at: '2026-12-10T10:00:00Z',
    card_task_movement: '+1/=0/-0',
    pass_count: measurement_id === run_id ? 1 : 3,
    trial_count: 4,
  });
  const current = task('job-100');
  const candidate = task('job-100', 'job-100-cand');
  const other = task('job-101');
  const allTasks = [current, candidate, other];
  const gateRow = (arm: typeof current) => ({
    run_id: arm.run_id,
    suite,
    gated_at: arm.gated_at,
    harness: 'codex',
    model: 'example',
    card_comparison: arm.measurement_id,
    card_arm: arm.is_reference ? 'current' : 'candidate',
    verdict: arm.is_withheld ? 'incomplete' : arm.is_reference ? 'no_baseline' : 'improvement',
    card_verdict: arm.is_reference || arm.is_withheld ? 'incomplete' : 'better',
    card_task_movement: arm.card_task_movement,
    delta: arm.is_reference ? null : 0.6,
    pass_at_1: arm.pass_count / arm.trial_count,
    tasks: 3,
  });
  const recent = Array.from({ length: 24 }, (_, i) => gateRow(task('job-' + (130 - i))));

  function renderComparison(tasks = allTasks, lastGate = current, listed: typeof allTasks = [], isStale = false) {
    queryState.clear();
    queryState.set('gate_results', okState([...recent, gateRow(lastGate)]));
    queryState.set(
      'eval_measurements_list',
      okState(
        listed.map((arm) => ({
          ...gateRow(arm),
          measurement_id: arm.measurement_id,
          suite_digest,
          is_reference: arm.is_reference,
          latest_gated_at: '2026-12-10T10:00:00Z',
          meas_row_num: 1,
          total_measurements: 26,
        }))
      )
    );
    queryState.set('eval_compare_tasks', { ...okState(tasks), isStale });
    return renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?view=compare&mode=compare&compare=job-100,job-101']}>
        <EvalsPage />
      </MemoryRouter>
    );
  }

  it.each([current, candidate])('scores both arms when only $run_id is in gate results', (lastGate) => {
    const html = renderComparison(allTasks, lastGate);
    expect(html).toContain('data-testid="compare-ready-view"');
    expect(html).toContain('data-testid="compare-arm-row-job-100"');
    expect(html).toContain('data-testid="compare-arm-row-job-100-cand"');
    expect(html).toContain('75%');
  });

  it('refuses mixed gate revisions, including differences within the same millisecond', () => {
    const newer = { ...current, gated_at: '2026-12-10T10:00:00.000001Z' };
    for (const html of [
      renderComparison(allTasks, newer),
      renderComparison(allTasks, current, [candidate, newer]),
      renderComparison([{ ...current, gated_at: '' }, candidate, other]),
      renderComparison([...allTasks, { ...newer, task_name: 'other-case' }]),
    ]) {
      expect(html).toContain('Refresh comparison');
      expect(html).not.toContain('compare-ready-view');
    }
  });

  it('retains the complete candidate and the recorded paired count on and off page with an incomplete sibling', () => {
    const incomplete = {
      ...task('job-100', 'job-100-pending'),
      is_withheld: true,
      score_status: 'withheld',
      pass_count: 0,
      trial_count: 0,
    };
    for (const listed of [[], [current, candidate, incomplete]]) {
      const html = renderComparison([...allTasks, incomplete], candidate, listed);
      expect(html).toContain('compare-ready-view');
      expect(html).toContain('75%');
      expect(html).toContain('Withheld');
      expect(html).toContain('gated: +60 on 1 task');
      expect(html).not.toContain('gated: +60 on 3 tasks');
    }
  });

  it('checks the checksum of an arm beyond the cutoff', () => {
    const html = renderComparison([current, { ...candidate, task_checksum: '2222222222222222' }, other]);
    expect(html).toContain('task-alpha</span> is left out');
    expect(html).toContain('Task checksums differ');
    expect(html).toContain('0 shared tasks');
    expect(html).not.toContain('75%');
  });

  it('blocks stale task evidence even when the selected IDs still match', () => {
    const html = renderComparison(allTasks, current, [], true);
    expect(html).toContain('Some selected runs are unavailable');
    expect(html).not.toContain('data-testid="compare-ready-view"');
  });

  it('keeps the explicit limit warning when the task query may be truncated', () => {
    const html = renderComparison([...allTasks, ...Array.from({ length: 3997 }, () => candidate)]);
    expect(html).toContain('This comparison reached the task limit');
    expect(html).not.toContain('data-testid="compare-ready-view"');
  });

  it('accepts a complete list measurement with the same runs in a different order', () => {
    expect(renderComparison(allTasks, current, [candidate, current])).toContain('data-testid="compare-ready-view"');
  });

  it.each([
    ['missing gate arm in tasks', [candidate, other], []],
    ['extra task arm on the current page', allTasks, [current]],
    ['missing task arm on the current page', [current, other], [current, candidate]],
    ['different run IDs with equal counts', allTasks, [current, task('job-100', 'job-100-old')]],
    ['stale measurement ID', [current, candidate, task('job-999')], []],
    ['unexpected measurement in tasks', [...allTasks, task('job-999')], []],
    ['one run in two measurements', [current, candidate, { ...other, run_id: candidate.run_id }], []],
    ['ambiguous arm identity', [...allTasks, { ...candidate, task_name: 'task-beta', is_reference: true }], []],
    ['unnamed arm', [current, { ...candidate, run_id: '' }, other], []],
    ['conflicting arm digests', [current, { ...candidate, suite_digest: 'b'.repeat(64) }, other], []],
    ['conflicting list role', allTasks, [current, { ...candidate, is_reference: true }]],
    ['conflicting gate role', [{ ...current, is_reference: false }, candidate, other], []],
  ] as const)('refuses a partial comparison for %s', (_reason, tasks, listed) => {
    const html = renderComparison([...tasks], current, [...listed]);
    expect(html).toContain('Some selected runs are unavailable');
    expect(html).not.toContain('data-testid="compare-ready-view"');
  });
});
