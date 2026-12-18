import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      const className = typeof rest.className === 'string' ? rest.className : undefined;
      if (tag === 'button')
        return (
          <button type="button" data-testid={testId} className={className} disabled={Boolean(rest.disabled)}>
            {children}
          </button>
        );
      if (tag === 'span')
        return (
          <span data-testid={testId} className={className}>
            {children}
          </span>
        );
      if (tag === 'table')
        return (
          <table data-testid={testId} className={className}>
            {children}
          </table>
        );
      if (tag === 'thead')
        return (
          <thead data-testid={testId} className={className}>
            {children}
          </thead>
        );
      if (tag === 'tbody')
        return (
          <tbody data-testid={testId} className={className}>
            {children}
          </tbody>
        );
      if (tag === 'tr')
        return (
          <tr data-testid={testId} className={className}>
            {children}
          </tr>
        );
      if (tag === 'th')
        return (
          <th data-testid={testId} className={className}>
            {children}
          </th>
        );
      if (tag === 'td')
        return (
          <td data-testid={testId} className={className}>
            {children}
          </td>
        );
      return (
        <div data-testid={testId} className={className}>
          {children}
        </div>
      );
    }
    return MockUi;
  };
  return {
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
  };
});

import { resolveEvalsHubView } from '@/lib/navigation';
import { splitBreakableIdentifier } from '@/lib/format';
import type { ConfigVersionRow } from '@app/shared/evals-config-version';
import {
  buildMeasurementsPage,
  readPinnedMeasurementIds,
  togglePinnedMeasurementId,
  type EvalMeasurementListRow,
} from '@app/shared/evals-measurements';
import { EvalsListView } from '@/components/EvalsListView';
import {
  applyMeasureWatchFreshOutcome,
  applyMeasureWatchPollSuccess,
  createInitialMeasureRunWatch,
  MEASURE_WATCH_FALLBACK_MESSAGE,
} from '@/lib/measure-run-watch';

function makeRow(overrides: Partial<EvalMeasurementListRow> = {}): EvalMeasurementListRow {
  return {
    measurement_id: 'm-20261209-sonnet-skill',
    latest_gated_at: '2026-12-09T12:00:00Z',
    measurement_started_at: '2026-12-09T11:30:00Z',
    suite_digest: 'digest-platform-v1',
    needs_you: false,
    measurement_sandbox_void: false,
    needs_you_count: 2,
    total_measurements: 38,
    meas_row_num: 1,
    is_reference: false,
    normalized_verdict: 'better',
    run_id: 'job-2001',
    mlflow_run_id: 'ml-2001',
    harness: 'claude-code',
    model: 'test_cat.cap_models.sonnet',
    variant: 'skill',
    suite: 'evals/suites/platform-tasks',
    trigger: 'manual',
    verdict: 'improvement',
    reasons: [],
    mde: 0.12,
    pass_at_1: 0.9,
    baseline_pass_at_1: 0.3,
    delta: 0.6,
    ci_low: 0.32,
    ci_high: 0.88,
    tasks: 10,
    stable_tasks_broken: [],
    valid_trials: 40,
    excluded_trials: 0,
    est_list_cost_per_success: 0.52,
    gated_at: '2026-12-09T12:00:00Z',
    card_verdict: 'safe',
    card_better: 'true',
    card_costs_more: 'false',
    card_margin: '0.05',
    card_broken: null,
    card_broken_kinds: null,
    card_incomplete_kinds: null,
    card_hack_class: null,
    card_behavior_hack_count: null,
    card_quarantined_tasks: null,
    card_quarantined_task_count: null,
    card_review_provenance: null,
    card_comparison: 'm-20261209-sonnet-skill',
    card_arm: 'skill',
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
    skills: ['platform-skill@1.0'],
    ...overrides,
  };
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

describe('EvalsListView (Head B)', () => {
  it('offers Study Studio for an empty All view only after successful loading', () => {
    const render = (tab: 'all' | 'pinned', search = '', loading = false, error: string | null = null) =>
      renderToStaticMarkup(
        <EvalsListView
          page={buildMeasurementsPage([], { page: 1, pageSize: 25 })}
          activeTab={tab}
          loading={loading}
          error={error}
          onStartStudio={vi.fn()}
          onTabChange={vi.fn()}
          pinnedIds={[]}
          onTogglePin={vi.fn()}
          selectedCompareIds={[]}
          onToggleSelectCompare={vi.fn()}
          onClearCompareSelection={vi.fn()}
          filters={{ search, harness: '', suite: '', model: '', skill: '', verdict: '' }}
          filterOptions={{ harnesses: [], suites: [], models: [], skills: [] }}
          onFilterChange={vi.fn()}
          onClearFilters={vi.fn()}
          onPageChange={vi.fn()}
          onOpenMeasurement={vi.fn()}
          onNewMeasurement={vi.fn()}
        />
      );
    const action = 'Get started with Study Studio';
    expect(render('all')).toContain(action);
    expect(render('all', 'filter')).not.toContain(action);
    expect(render('pinned')).not.toContain(action);
    expect(render('all', '', true)).not.toContain(action);
    expect(render('all', '', false, 'No access')).not.toContain(action);
  });

  it('renders Fable EvalsList structure: All / Needs you / Pinned tabs (no Comparisons tab), needs-you banner, 5 filters, Pinned/Latest dividers, and 25/page pagination', () => {
    const rows: EvalMeasurementListRow[] = [
      makeRow({
        measurement_id: 'm-20261209-sonnet-skill',
        meas_row_num: 1,
        run_id: 'job-2001-ref',
        is_reference: true,
        card_arm: 'current',
        card_verdict: 'no_baseline',
        normalized_verdict: 'no_baseline',
      }),
      makeRow({
        measurement_id: 'm-20261209-sonnet-skill',
        meas_row_num: 1,
        run_id: 'job-2001-cand',
        is_reference: false,
      }),
      makeRow({
        measurement_id: 'm-20261210-sol-skill',
        meas_row_num: 2,
        run_id: 'job-2002-cand',
        harness: 'codex',
        needs_you: true,
        card_verdict: 'incomplete',
        normalized_verdict: 'incomplete',
        card_incomplete_kinds: 'awaiting_integrity_review',
        card_quarantined_tasks: 'task-q@12345678',
      }),
    ];

    const page = buildMeasurementsPage(rows, { page: 1, pageSize: 25 });
    const html = renderToStaticMarkup(
      <EvalsListView
        page={page}
        activeTab="all"
        onTabChange={vi.fn()}
        pinnedIds={['m-20261209-sonnet-skill']}
        onTogglePin={vi.fn()}
        selectedCompareIds={['m-20261209-sonnet-skill', 'm-20261210-sol-skill']}
        onToggleSelectCompare={vi.fn()}
        onClearCompareSelection={vi.fn()}
        onCopyCompareLink={vi.fn()}
        filters={{ search: '', harness: '', suite: '', model: '', skill: '', verdict: '' }}
        filterOptions={{
          harnesses: ['claude-code', 'codex'],
          suites: ['evals/suites/platform-tasks'],
          models: ['test_cat.cap_models.sonnet'],
          skills: ['platform-skill'],
        }}
        onFilterChange={vi.fn()}
        onClearFilters={vi.fn()}
        onPageChange={vi.fn()}
        onOpenMeasurement={vi.fn()}
        onNewMeasurement={vi.fn()}
        reviewQueuesHref="https://example.databricks.com/ml/experiments/1/review"
      />
    );

    // Tabs: All, Needs you, Pinned — NO Comparisons tab (Austin decision #2).
    expect(html).toContain('evals-list-tab-all');
    expect(html).toContain('evals-list-tab-needs_you');
    expect(html).toContain('evals-list-tab-pinned');
    expect(html).not.toContain('Comparisons');

    // Needs-you banner, 5 filters, search, selection bar, Pinned/Latest dividers, 1 to 25 of 38 pagination.
    expect(html).toContain('evals-needs-you-banner');
    expect(html).toContain('2 measurements need you.');
    expect(html).toContain('evals-search-input');
    expect(html).toContain('evals-filter-harness');
    expect(html).toContain('evals-filter-suite');
    expect(html).toContain('evals-filter-model');
    expect(html).toContain('evals-filter-skill');
    expect(html).toContain('evals-filter-verdict');
    expect(html).toContain('evals-section-divider-pinned');
    expect(html).toContain('evals-section-divider-latest');
    expect(html).toContain('+60 pts, +32 to +88');
    expect(html).toContain('1 task quarantined');
    expect(html).toContain('1 to 25 of 38 measurements');
    expect(html).toContain('All 2 ran on the same task set, so they can be compared.');
  });

  it('B_M2 guard (Owner fix c): reference arm reads "current" or "Reference" and NEVER reads "Incomplete"', () => {
    const rows: EvalMeasurementListRow[] = [
      makeRow({
        measurement_id: 'm-ref-only',
        meas_row_num: 1,
        run_id: 'job-ref-only',
        is_reference: true,
        card_arm: 'current',
        card_verdict: 'incomplete',
        normalized_verdict: 'incomplete',
        needs_you_count: 0,
        total_measurements: 1,
      }),
    ];
    const page = buildMeasurementsPage(rows, { page: 1, pageSize: 25 });
    const html = renderToStaticMarkup(
      <EvalsListView
        page={page}
        activeTab="all"
        onTabChange={vi.fn()}
        pinnedIds={[]}
        onTogglePin={vi.fn()}
        selectedCompareIds={[]}
        onToggleSelectCompare={vi.fn()}
        onClearCompareSelection={vi.fn()}
        filters={{ search: '', harness: '', suite: '', model: '', skill: '', verdict: '' }}
        filterOptions={{ harnesses: [], suites: [], models: [], skills: [] }}
        onFilterChange={vi.fn()}
        onClearFilters={vi.fn()}
        onPageChange={vi.fn()}
        onOpenMeasurement={vi.fn()}
        onNewMeasurement={vi.fn()}
      />
    );

    const refBlock = html.slice(html.indexOf('evals-reference-arm-m-ref-only'));
    expect(refBlock).toContain('current');
    expect(refBlock).not.toContain('Incomplete');
  });

  it('B_M1 guard: per-user pins never leak across users', () => {
    const store = makeMemoryStorage();
    togglePinnedMeasurementId('alice@databricks.com', 'm-secret-pin', store);
    expect(readPinnedMeasurementIds('alice@databricks.com', store)).toEqual(['m-secret-pin']);
    expect(readPinnedMeasurementIds('bob@databricks.com', store)).toEqual([]);
  });

  it('B_M3 guard (Owner fix b): /evals?section=suites resolves to Benchmarks hub view so old Suites links keep working', () => {
    expect(resolveEvalsHubView(new URLSearchParams('section=suites'))).toBe('benchmarks');
    expect(resolveEvalsHubView(new URLSearchParams('view=benchmarks&tab=suites'))).toBe('benchmarks');
    expect(resolveEvalsHubView(new URLSearchParams(''))).toBe('studio');
    expect(resolveEvalsHubView(new URLSearchParams('view=evals'))).toBe('evals');
    expect(resolveEvalsHubView(new URLSearchParams('tab=needs_you'))).toBe('evals');
  });

  it('renders live watched runs at the top of page 1 (including empty list, fallback, and failed) without breaking server-side 25/page pagination', () => {
    const t0 = 1_765_000_000_000;
    const runningWatch = applyMeasureWatchPollSuccess(
      createInitialMeasureRunWatch({
        databricksRunId: 5001,
        measurementId: 'job-5001',
        jobKey: 'cap_harbor_regression',
        harness: 'claude-code',
        suite: 'suites/example-evaluation.yaml',
        title: 'Measure example-skill',
        armSummary: 'current vs with-skill',
        runPageUrl: 'https://example.cloud.databricks.com/jobs/1/runs/5001',
        launchedAtMs: t0,
      }),
      {
        databricks_run_id: 5001,
        job_name: 'cap-harbor-regression',
        life_cycle_state: 'RUNNING',
        result_state: null,
        state_message: null,
        run_page_url: 'https://example.cloud.databricks.com/jobs/1/runs/5001',
        done: false,
        succeeded: false,
        start_time: t0 + 5_000,
        end_time: null,
      },
      t0 + 65_000
    );

    const fallbackWatch = applyMeasureWatchFreshOutcome(
      applyMeasureWatchPollSuccess(
        createInitialMeasureRunWatch({
          databricksRunId: 5002,
          measurementId: 'job-5002',
          jobKey: 'cap_harbor_codex',
          harness: 'codex',
          suite: 'suites/example-evaluation.yaml',
          title: 'Measure codex-skill',
          armSummary: 'current vs with-skill',
          runPageUrl: 'https://example.cloud.databricks.com/jobs/2/runs/5002',
          launchedAtMs: t0,
        }),
        {
          databricks_run_id: 5002,
          job_name: 'cap-harbor-codex',
          life_cycle_state: 'TERMINATED',
          result_state: 'SUCCESS',
          state_message: null,
          run_page_url: 'https://example.cloud.databricks.com/jobs/2/runs/5002',
          done: true,
          succeeded: true,
          start_time: t0,
          end_time: t0 + 180_000,
        }
      ),
      { ok: false, reason: 'error' }
    );

    const failedWatch = applyMeasureWatchPollSuccess(
      createInitialMeasureRunWatch({
        databricksRunId: 5003,
        measurementId: 'job-5003',
        jobKey: 'cap_harbor_regression',
        harness: 'claude-code',
        suite: 'suites/example-evaluation.yaml',
        title: 'Measure broken-candidate',
        armSummary: 'current vs candidate',
        runPageUrl: 'https://example.cloud.databricks.com/jobs/1/runs/5003',
        launchedAtMs: t0,
      }),
      {
        databricks_run_id: 5003,
        job_name: 'cap-harbor-regression',
        life_cycle_state: 'TERMINATED',
        result_state: 'FAILED',
        state_message: 'Sandbox startup timed out',
        run_page_url: 'https://example.cloud.databricks.com/jobs/1/runs/5003',
        done: true,
        succeeded: false,
        start_time: t0,
        end_time: t0 + 90_000,
      }
    );

    // 1. Even on an empty page 1, watched rows render in the table with live state, elapsed time, fallback, and failed error.
    const emptyPage = buildMeasurementsPage([], { page: 1, pageSize: 25 });
    const emptyHtml = renderToStaticMarkup(
      <EvalsListView
        page={emptyPage}
        activeTab="all"
        onTabChange={vi.fn()}
        pinnedIds={[]}
        onTogglePin={vi.fn()}
        selectedCompareIds={[]}
        onToggleSelectCompare={vi.fn()}
        onClearCompareSelection={vi.fn()}
        filters={{ search: '', harness: '', suite: '', model: '', skill: '', verdict: '' }}
        filterOptions={{ harnesses: [], suites: [], models: [], skills: [] }}
        onFilterChange={vi.fn()}
        onClearFilters={vi.fn()}
        onPageChange={vi.fn()}
        onOpenMeasurement={vi.fn()}
        onNewMeasurement={vi.fn()}
        watchedRuns={[runningWatch, fallbackWatch, failedWatch]}
        onDismissWatchedRun={vi.fn()}
        nowMs={t0 + 125_000}
      />
    );
    expect(emptyHtml).toContain('evals-measurements-table');
    expect(emptyHtml).toContain('evals-watched-row-job-5001');
    expect(emptyHtml).toContain('Running');
    expect(emptyHtml).toContain('2m 00s');
    expect(emptyHtml).toContain('evals-watched-fallback-job-5002');
    expect(emptyHtml).toContain(MEASURE_WATCH_FALLBACK_MESSAGE);
    expect(emptyHtml).toContain('evals-watched-error-job-5003');
    expect(emptyHtml).toContain('Sandbox startup timed out');
    expect(emptyHtml).toContain('evals-watched-dismiss-job-5002');
    expect(emptyHtml).toContain('evals-watched-dismiss-job-5003');

    // 2. On page 2, watched rows do NOT inject and server-side 25/page pagination summary stays intact.
    const page2Rows = [
      makeRow({
        measurement_id: 'job-6001',
        meas_row_num: 26,
        run_id: 'job-6001-cand',
        is_reference: false,
        total_measurements: 60,
        needs_you_count: 0,
      }),
    ];
    const page2 = buildMeasurementsPage(page2Rows, { page: 2, pageSize: 25 });
    const page2Html = renderToStaticMarkup(
      <EvalsListView
        page={page2}
        activeTab="all"
        onTabChange={vi.fn()}
        pinnedIds={[]}
        onTogglePin={vi.fn()}
        selectedCompareIds={[]}
        onToggleSelectCompare={vi.fn()}
        onClearCompareSelection={vi.fn()}
        filters={{ search: '', harness: '', suite: '', model: '', skill: '', verdict: '' }}
        filterOptions={{ harnesses: [], suites: [], models: [], skills: [] }}
        onFilterChange={vi.fn()}
        onClearFilters={vi.fn()}
        onPageChange={vi.fn()}
        onOpenMeasurement={vi.fn()}
        onNewMeasurement={vi.fn()}
        watchedRuns={[runningWatch]}
        nowMs={t0 + 125_000}
      />
    );
    expect(page2Html).not.toContain('evals-watched-row-job-5001');
    expect(page2Html).toContain('evals-measurement-row-job-6001');
    expect(page2Html).toContain('26 to 50 of 60 measurements');
  });

  it('wraps long three-part service names, variant+arm labels, and suite names with table-fixed, overflow-wrap:anywhere, and <wbr/>', () => {
    const segs = splitBreakableIdentifier('example_harness_kit.cap_gateway.coding_opus?');
    expect(segs.join('')).toBe('example_harness_kit.cap_gateway.coding_opus?');
    expect(segs).toEqual(['example_', 'harness_', 'kit.', 'cap_', 'gateway.', 'coding_', 'opus?']);

    const variantSegs = splitBreakableIdentifier('shakedown-pilot-20261209+arm:opus');
    expect(variantSegs.join('')).toBe('shakedown-pilot-20261209+arm:opus');
    expect(variantSegs).toEqual(['shakedown-pilot-20261209+', 'arm:', 'opus']);

    const rows: EvalMeasurementListRow[] = [
      makeRow({
        measurement_id: 'job-9001',
        run_id: 'job-9001-ref',
        is_reference: true,
        card_comparison: 'job-9001',
        card_arm: 'example_harness_kit.cap_gateway.coding_default',
        model: 'example_harness_kit.cap_gateway.coding_default',
        variant: null,
        suite: 'envs/prod/suites/example-value-study-v2.yaml',
        skills: [],
      }),
      makeRow({
        measurement_id: 'job-9001',
        run_id: 'job-9001-cand',
        is_reference: false,
        card_comparison: 'job-9001',
        card_arm: 'Claude Code + shakedown-pilot-20261209+arm:opus',
        model: 'example_harness_kit.cap_gateway.coding_opus',
        variant: 'shakedown-pilot-20261209+arm:opus',
        suite: 'envs/prod/suites/example-value-study-v2.yaml',
        skills: [],
      }),
    ];
    const refConfig: ConfigVersionRow = {
      run_id: 'job-9001-ref',
      measurement_id: 'job-9001',
      is_reference: true,
      config_fingerprint: 'a'.repeat(64),
      config_version_name: 'Claude Code · example_harness_kit.cap_gateway.coding_default',
      harness: 'claude-code',
      harness_version: '2.1.0',
      model: 'example_harness_kit.cap_gateway.coding_default',
      configured_primary_model: 'example_harness_kit.cap_gateway.coding_default',
      reasoning_effort: '',
      skills: [],
      mcp_servers: [],
      policy_digest: '',
      variant: '',
      kit_commit: '',
      first_seen_at: '2026-12-09T10:00:00Z',
      first_seen_date: '2026-12-09',
      measurement_count: 3,
      suite_digest: 'digest-platform-v1',
      run_started_at: '2026-12-09T10:00:00Z',
      baseline_config_fingerprint: null,
      diff_fields: [],
    };
    const configByRunId = new Map<string, ConfigVersionRow>([['job-9001-ref', refConfig]]);
    const page = buildMeasurementsPage(rows, { page: 1, pageSize: 25, configByRunId });
    const html = renderToStaticMarkup(
      <EvalsListView
        page={page}
        activeTab="all"
        onTabChange={vi.fn()}
        pinnedIds={[]}
        onTogglePin={vi.fn()}
        selectedCompareIds={[]}
        onToggleSelectCompare={vi.fn()}
        onClearCompareSelection={vi.fn()}
        filters={{ search: '', harness: '', suite: '', model: '', skill: '', verdict: '' }}
        filterOptions={{ harnesses: [], suites: [], models: [], skills: [] }}
        onFilterChange={vi.fn()}
        onClearFilters={vi.fn()}
        onPageChange={vi.fn()}
        onOpenMeasurement={vi.fn()}
        onNewMeasurement={vi.fn()}
        configByRunId={configByRunId}
      />
    );

    expect(html).toContain('table-fixed');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).not.toContain('max-w-[300px]');
    expect(html).toContain('example_<wbr/>harness_<wbr/>kit.<wbr/>cap_<wbr/>gateway.<wbr/>coding_<wbr/>opus?');
    expect(html).toContain('shakedown-pilot-20261209+<wbr/>arm:<wbr/>opus');
    expect(html).toContain('against ');
    expect(html).toContain('example_<wbr/>harness_<wbr/>kit.<wbr/>cap_<wbr/>gateway.<wbr/>coding_<wbr/>default');
  });
});
