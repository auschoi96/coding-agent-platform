import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();
const autoStartCalls = new Map<string, Array<boolean | undefined>>();
let mockBundlesData: unknown[] = [];

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      if (tag === 'button')
        return (
          <button type="button" data-testid={testId}>
            {children}
          </button>
        );
      if (tag === 'span') return <span data-testid={testId}>{children}</span>;
      return <div data-testid={testId}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  };
});

vi.mock('@/lib/kit', () => ({
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useKit: () => ({ workspaceUrl: 'https://example.databricks.com', catalog: 'test_cat', target: 'dev' }),
  useJson: () => ({ data: mockBundlesData, loading: false, error: null, nextAction: null, reload: () => {} }),
  workspaceLink: (_kit: unknown, p: string) => `https://example.databricks.com${p}`,
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string, _params?: unknown, options?: { autoStart?: boolean }) => {
    autoStartCalls.set(queryKey, [...(autoStartCalls.get(queryKey) ?? []), options?.autoStart]);
    if (options?.autoStart === false) {
      return { data: null, loading: false, warming: false, refreshing: false, asOf: null, error: null };
    }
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
}));

import { SWR_ALLOWED_QUERY_KEYS } from '@/lib/swr-cache';
import {
  buildAdoptCommandHint,
  buildDrawRunNowCommand,
  buildExportRunNowCommand,
  buildPlanSuiteRunNowCommand,
  extractAdoptedValueSuites,
  resolveValueSuiteBuilderLinks,
} from '@/lib/value-suite-builder';
import { ValueSuiteBuilderPanel } from './ValueSuiteBuilderPanel';

const JOBS_YML_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../evals/resources/jobs.yml');

function parseJobsYmlParameterNames(yml: string): Record<string, Set<string>> {
  const byJob: Record<string, Set<string>> = {};
  let currentJob: string | null = null;
  let inParams = false;
  for (const line of yml.split(/\r?\n/)) {
    const jobMatch = /^ {4}([a-z][a-z0-9_]*):\s*$/.exec(line);
    if (jobMatch) {
      currentJob = jobMatch[1];
      byJob[currentJob] = new Set();
      inParams = false;
      continue;
    }
    if (!currentJob) continue;
    if (/^ {6}parameters:\s*$/.test(line)) {
      inParams = true;
      continue;
    }
    if (/^ {6}[a-z][a-z0-9_]*:/.test(line)) {
      inParams = false;
      continue;
    }
    if (inParams) {
      const paramMatch = /^ {8}-\s+name:\s+([a-z0-9_]+)\s*$/.exec(line);
      if (paramMatch) {
        byJob[currentJob].add(paramMatch[1]);
      }
    }
  }
  return byJob;
}

function parseRunNowCommand(command: string): { job_id: number | string; job_parameters: Record<string, string> } {
  const m = /^databricks jobs run-now --json '([\s\S]+)'$/.exec(command);
  if (!m) throw new Error(`Expected databricks jobs run-now --json '...' command, got: ${command}`);
  return JSON.parse(m[1]) as { job_id: number | string; job_parameters: Record<string, string> };
}

function ok<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

describe('ValueSuiteBuilderPanel (E7-app 6-step Build a value suite panel)', () => {
  beforeEach(() => {
    queryState.clear();
    autoStartCalls.clear();
    mockBundlesData = [
      {
        bundle: 'evals',
        deployed: true,
        error: null,
        seq: 1,
        timestamp: '2026-12-03T18:00:00Z',
        cliVersion: '0.285.0',
        commit: 'abc1234',
        branch: 'main',
        originUrl: null,
        ids: {
          'jobs.cap_plan_suite': '700',
          'jobs.cap_session_review': '701',
          'experiments.cap_evals': '808',
          'jobs.cap_benchmark_generate': '702',
          'jobs.cap_draft_change': '703',
          'jobs.cap_harbor_regression': '704',
        },
      },
    ];
  });

  it('renders all 6 steps with exact link targets, copyable commands, redraw warning (draw_count > 1), OBO review counts, and adopted value suites', () => {
    queryState.set(
      'value_suite_builder_presence',
      ok([
        { table_name: 'value_sample_draws' },
        { table_name: 'session_review' },
        { table_name: 'harbor_gate_results' },
      ])
    );
    queryState.set(
      'value_sample_draws_latest',
      ok([
        {
          draw_id: 'draw-2',
          suite_name: 'prod-value-q4',
          seed: 'seed-99',
          drawn_at: '2026-12-03T19:00:00Z',
          requested_n: 30,
          eligible_n: 120,
          sampled_n: 30,
          pre_registration_digest: 'a'.repeat(64),
          draw_count: 2,
        },
      ])
    );
    queryState.set(
      'value_sample_review_status',
      ok([{ total_drawn: 30, labelled: 18, unlabelled: 12, offline_testable_yes: 14 }])
    );
    queryState.set(
      'value_work_types',
      ok([
        {
          suite: 'suites/prod-value-q4.yaml',
          suite_slug: 'prod-value-q4',
          run_id: 'job-901',
          gated_at: '2026-12-03T19:30:00Z',
          suite_role: 'value',
          sample_seed: 'seed-99',
        },
        {
          suite: 'suites/guard-anchors.yaml',
          suite_slug: 'guard-anchors',
          run_id: 'job-902',
          gated_at: '2026-12-03T19:30:00Z',
          suite_role: 'guard',
          sample_seed: null,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValueSuiteBuilderPanel />
      </MemoryRouter>
    );

    // Anchor target + SWR allowlist registration
    expect(html).toContain('id="build-value-suite"');
    expect(SWR_ALLOWED_QUERY_KEYS.has('value_suite_builder_presence')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('value_sample_draws_latest')).toBe(true);
    expect(SWR_ALLOWED_QUERY_KEYS.has('value_sample_review_status')).toBe(true);

    // Step 1: Plan N (cap-plan-suite Job link + run-now JSON with target_gain + A3 seeded random sample wording)
    expect(html).toContain('1. Plan N');
    expect(html).toContain('href="https://example.databricks.com/jobs/700"');
    expect(buildPlanSuiteRunNowCommand('700')).toBe(
      `databricks jobs run-now --json '{"job_id": 700, "job_parameters": {"pool": "WL93", "target_gain": "0.10", "margin": "0.10", "margin_rationale": "<why>", "power": "0.80", "k": "5", "sample_seed": "<seed>", "frame_start": "<start_utc>", "frame_end": "<end_utc>"}}'`
    );
    expect(html).toContain('&quot;job_id&quot;: 700');
    expect(html).toContain('&quot;target_gain&quot;: &quot;0.10&quot;');
    expect(html).toContain('&quot;frame_start&quot;: &quot;&lt;start_utc&gt;&quot;');
    expect(html).toContain('&quot;frame_end&quot;: &quot;&lt;end_utc&gt;&quot;');
    expect(html).toContain('seeded random sample');
    expect(html).toContain('then filtered to offline-testable sessions with a proved task');
    expect(html.toLowerCase()).not.toContain('uniform random sample');
    expect(html).toContain('kit-admin');

    // Step 2: Draw (Job link + run-now JSON with explicit UTC start/end and no hours + status + draw_count > 1 warning)
    expect(html).toContain('2. Draw');
    expect(html).toContain('href="https://example.databricks.com/jobs/701"');
    expect(html).toContain('&quot;job_id&quot;: 701');
    expect(html).toContain('&quot;mode&quot;: &quot;value_sample&quot;');
    expect(html).toContain('&quot;start&quot;: &quot;&lt;start_utc&gt;&quot;');
    expect(html).toContain('&quot;end&quot;: &quot;&lt;end_utc&gt;&quot;');
    expect(html).not.toContain('&quot;hours&quot;');
    expect(html).toContain('prod-value-q4');
    expect(html).toContain('seed-99');
    expect(html).toContain('30/30 sampled (120 eligible)');
    expect(html).toContain('2 draws recorded for prod-value-q4');
    expect(html).toContain('data-testid="e7-step-2-redraw-warning"');

    // Step 3: Label (MLflow queue link + 1-2 min/session + A4 proper drawn_session_ids count — no "queued sessions only" caveat)
    expect(html).toContain('3. Label');
    expect(html).toContain('href="https://example.databricks.com/ml/experiments/808"');
    expect(html).toContain('about 1–2 min per session');
    expect(html).toContain('Review queue status:');
    expect(html).not.toContain('queued sessions only');
    expect(html).toContain('18 labelled');
    expect(html).toContain('12 unlabelled');
    expect(html).toContain('14 offline-testable (of 30 drawn)');

    // Step 4: Export (4a real cap-session-review mode=value_export command with value_seed + Job link) + Generate (4b Job link + /benchmarks)
    expect(html).toContain('4. Export + generate + prove + scan');
    expect(html).not.toContain('Coming in this release');
    expect(html).toContain('data-testid="e7-step-4a-export"');
    expect(buildExportRunNowCommand('701')).toBe(
      `databricks jobs run-now --json '{"job_id": 701, "job_parameters": {"mode": "value_export", "suite_name": "<name>", "value_seed": "<seed>", "target_n": "<n>"}}'`
    );
    expect(html).toContain('&quot;mode&quot;: &quot;value_export&quot;');
    expect(html).toContain('&quot;value_seed&quot;: &quot;&lt;seed&gt;&quot;');
    expect(html).toContain('&quot;target_n&quot;: &quot;&lt;n&gt;&quot;');
    expect(html).toContain('href="https://example.databricks.com/jobs/702"');
    expect(html).toContain('href="/evals?view=benchmarks&amp;tab=create"');

    // Step 5: Adopt (verified §4 adopt command with value_export_path/value_plan_path/overwrite_task + /changes + /change-sets + adopted value suites)
    expect(html).toContain('5. Adopt');
    expect(html).toContain('href="https://example.databricks.com/jobs/703"');
    expect(buildAdoptCommandHint('703')).toBe(
      `databricks jobs run-now --json '{"job_id": 703, "job_parameters": {"action": "adopt", "change_id": "<change_id>", "base_release": "<base_release>", "installed_digest": "<installed_digest>", "primary_example_id": "<example_id>", "gen_id": "<gen_id>", "task_repo": "<task_repo>", "task_slug": "<slug>", "suite_name": "<name>", "work_type": "<work_type>", "margin": "<m>", "value_export_path": "<ranked_manifest_path>", "value_plan_path": "<value_plan_path>", "overwrite_task": "true", "note": "<note>"}}'`
    );
    expect(html).toContain('&quot;action&quot;: &quot;adopt&quot;');
    expect(html).toContain('&quot;change_id&quot;: &quot;&lt;change_id&gt;&quot;');
    expect(html).toContain('&quot;base_release&quot;: &quot;&lt;base_release&gt;&quot;');
    expect(html).toContain('&quot;installed_digest&quot;: &quot;&lt;installed_digest&gt;&quot;');
    expect(html).toContain('&quot;primary_example_id&quot;: &quot;&lt;example_id&gt;&quot;');
    expect(html).toContain('&quot;gen_id&quot;: &quot;&lt;gen_id&gt;&quot;');
    expect(html).toContain('&quot;task_repo&quot;: &quot;&lt;task_repo&gt;&quot;');
    expect(html).toContain('&quot;work_type&quot;: &quot;&lt;work_type&gt;&quot;');
    expect(html).toContain('&quot;value_export_path&quot;: &quot;&lt;ranked_manifest_path&gt;&quot;');
    expect(html).toContain('&quot;value_plan_path&quot;: &quot;&lt;value_plan_path&gt;&quot;');
    expect(html).toContain('&quot;overwrite_task&quot;: &quot;true&quot;');
    expect(html).toContain('&quot;note&quot;: &quot;&lt;note&gt;&quot;');
    expect(html).not.toContain('adopt_benchmark');
    expect(html).toContain('href="/changes"');
    expect(html).toContain('href="/change-sets"');
    expect(html).toContain('prod-value-q4.yaml · seed seed-99');
    expect(html).not.toContain('guard-anchors.yaml');

    // Step 6: First run (Measure it first /parts + cap-harbor-regression Job link)
    expect(html).toContain('6. First run');
    expect(html).toContain('href="/parts"');
    expect(html).toContain('href="https://example.databricks.com/jobs/704"');
  });

  it('degrades cleanly when tables are unreadable OBO (A5 "not readable by you" for Step 3, no redraw warning on draw_count=1, fallback URLs)', () => {
    mockBundlesData = [];
    // Only value_sample_draws present (draw_count = 1); session_review NOT readable OBO -> autoStart=false
    queryState.set('value_suite_builder_presence', ok([{ table_name: 'value_sample_draws' }]));
    queryState.set(
      'value_sample_draws_latest',
      ok([
        {
          draw_id: 'draw-1',
          suite_name: 'prod-value-v1',
          seed: 'seed-1',
          drawn_at: '2026-12-03T19:00:00Z',
          requested_n: 20,
          eligible_n: 80,
          sampled_n: 20,
          pre_registration_digest: null,
          draw_count: 1,
        },
      ])
    );

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ValueSuiteBuilderPanel />
      </MemoryRouter>
    );

    expect(autoStartCalls.get('value_sample_review_status')).toEqual([false]);
    expect(autoStartCalls.get('value_work_types')).toEqual([false]);
    expect(html).toContain('1 draw');
    expect(html).not.toContain('data-testid="e7-step-2-redraw-warning"');
    // Step 3 shows link + A5 explicit "not readable by you" when session_review isn't readable OBO
    expect(html).toContain('href="https://example.databricks.com/ml/experiments"');
    expect(html).toContain('data-testid="e7-step-3-status"');
    expect(html).toContain('not readable by you');
    // Fallback URLs and <job_id> placeholders when bundle IDs are absent
    expect(html).toContain('href="https://example.databricks.com/jobs"');
    expect(buildPlanSuiteRunNowCommand(null)).toContain('"<job_id>"');
    expect(buildDrawRunNowCommand(null)).toContain('"<job_id>"');
    expect(buildExportRunNowCommand(null)).toContain('"<job_id>"');
    expect(buildAdoptCommandHint(null)).toContain('"<job_id>"');

    // Also shows "not readable by you" when session_review query returns an OBO permission error
    queryState.set(
      'value_suite_builder_presence',
      ok([{ table_name: 'value_sample_draws' }, { table_name: 'session_review' }])
    );
    queryState.set('value_sample_review_status', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'PERMISSION_DENIED',
    });
    const htmlErr = renderToStaticMarkup(
      <MemoryRouter>
        <ValueSuiteBuilderPanel />
      </MemoryRouter>
    );
    expect(htmlErr).toContain('data-testid="e7-step-3-status"');
    expect(htmlErr).toContain('not readable by you');
  });

  it('pure helpers resolve links and deduplicate adopted value suites deterministically', () => {
    const links = resolveValueSuiteBuilderLinks({ workspaceUrl: 'https://ws.example.com/' }, []);
    expect(links.planSuiteJobUrl).toBe('https://ws.example.com/jobs');
    expect(links.sessionReviewJobUrl).toBe('https://ws.example.com/jobs');
    expect(links.evalExperimentUrl).toBe('https://ws.example.com/ml/experiments');

    const suites = extractAdoptedValueSuites([
      {
        suite: 'suites/a.yaml',
        suite_slug: 'a',
        run_id: 'job-1',
        gated_at: '2026-12-01T00:00:00Z',
        suite_role: 'value',
        sample_seed: '11',
      },
      {
        suite: 'suites/a.yaml',
        suite_slug: 'a',
        run_id: 'job-2',
        gated_at: '2026-12-02T00:00:00Z',
        suite_role: 'value',
        sample_seed: '22',
      },
      {
        suite: 'suites/g.yaml',
        suite_slug: 'g',
        run_id: 'job-3',
        gated_at: '2026-12-03T00:00:00Z',
        suite_role: 'guard',
        sample_seed: null,
      },
    ]);
    expect(suites).toEqual([
      {
        suite: 'suites/a.yaml',
        suiteSlug: 'a',
        latestRunId: 'job-2',
        gatedAt: '2026-12-02T00:00:00Z',
        sampleSeed: '22',
      },
    ]);
  });

  it('contract: every emitted run-now command matches the declared Job parameters in bundles/evals/resources/jobs.yml', () => {
    const yml = readFileSync(JOBS_YML_PATH, 'utf8');
    const declared = parseJobsYmlParameterNames(yml);

    expect(declared.cap_plan_suite?.size).toBeGreaterThan(0);
    expect(declared.cap_session_review?.size).toBeGreaterThan(0);
    expect(declared.cap_draft_change?.size).toBeGreaterThan(0);

    const cases: Array<{
      label: string;
      jobKey: 'cap_plan_suite' | 'cap_session_review' | 'cap_draft_change';
      command: string;
      requiredParams: string[];
      forbiddenParams?: string[];
    }> = [
      {
        label: 'Step 1 (cap-plan-suite)',
        jobKey: 'cap_plan_suite',
        command: buildPlanSuiteRunNowCommand('700'),
        requiredParams: [
          'pool',
          'target_gain',
          'margin',
          'margin_rationale',
          'power',
          'k',
          'sample_seed',
          'frame_start',
          'frame_end',
        ],
      },
      {
        label: 'Step 2 (cap-session-review value_sample)',
        jobKey: 'cap_session_review',
        command: buildDrawRunNowCommand('701'),
        requiredParams: [
          'mode',
          'value_sample_size',
          'suite_name',
          'value_seed',
          'pre_registration_digest',
          'start',
          'end',
        ],
        forbiddenParams: ['hours'],
      },
      {
        label: 'Step 4a (cap-session-review value_export)',
        jobKey: 'cap_session_review',
        command: buildExportRunNowCommand('701'),
        requiredParams: ['mode', 'suite_name', 'value_seed', 'target_n'],
      },
      {
        label: 'Step 5 (cap-draft-change adopt)',
        jobKey: 'cap_draft_change',
        command: buildAdoptCommandHint('703'),
        requiredParams: [
          'action',
          'change_id',
          'base_release',
          'installed_digest',
          'primary_example_id',
          'gen_id',
          'task_repo',
          'task_slug',
          'suite_name',
          'work_type',
          'margin',
          'value_export_path',
          'value_plan_path',
          'overwrite_task',
          'note',
        ],
      },
    ];

    for (const c of cases) {
      const parsed = parseRunNowCommand(c.command);
      expect(typeof parsed.job_id, c.label).toBe('number');
      const allowed = declared[c.jobKey];
      const emittedKeys = Object.keys(parsed.job_parameters);
      const unknown = emittedKeys.filter((k) => !allowed.has(k));
      expect(unknown, `${c.label} emitted parameters not declared in jobs.yml (${c.jobKey})`).toEqual([]);
      for (const req of c.requiredParams) {
        expect(emittedKeys, `${c.label} missing required parameter ${req}`).toContain(req);
      }
      for (const forbid of c.forbiddenParams ?? []) {
        expect(emittedKeys, `${c.label} must not emit forbidden parameter ${forbid}`).not.toContain(forbid);
      }
    }
  });
});
