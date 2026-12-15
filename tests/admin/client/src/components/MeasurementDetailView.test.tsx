import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <span data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</span>
  ),
  Button: ({
    children,
    variant,
    onClick,
    ...rest
  }: {
    children?: ReactNode;
    variant?: string;
    onClick?: () => void;
    [k: string]: unknown;
  }) => (
    <button
      type="button"
      data-variant={variant ?? 'default'}
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  ),
  Card: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Table: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <table {...rest}>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <th {...rest}>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
}));

import {
  MeasurementDetailView,
  type MeasurementDetailArmEntry,
  type MeasurementDetailRow,
} from '@/components/MeasurementDetailView';
import { VersionComparison } from '@/components/VersionComparison';
import { StudyProposalHandoffProvider } from '@/lib/study-proposal-handoff';
import { normalizeConfigSnapshot, type ConfigVersionRow } from '@app/shared/evals-config-version';
import { act } from 'react';
import { installTestDom, mountReact } from '../lib/test-dom';
import { combineGroupVerdicts } from '@app/shared/measurement-group';

function makeRow(overrides: Partial<MeasurementDetailRow> = {}): MeasurementDetailRow {
  return {
    run_id: 'job-2026',
    harness: 'claude-code',
    model: 'test_cat.cap_gateway.coding_opus',
    variant: 'candidate',
    suite: 'suites/general.yaml',
    trigger: 'one_time',
    verdict: 'no_detectable_change',
    reasons: [],
    mde: 0.1,
    pass_at_1: 0.84,
    baseline_pass_at_1: 0.8,
    delta: 0.04,
    ci_low: -0.07,
    ci_high: 0.15,
    tasks: 10,
    stable_tasks_broken: 0,
    valid_trials: 50,
    excluded_trials: 0,
    est_list_cost_per_success: 1.35,
    gated_at: '2026-12-05T01:00:00Z',
    card_verdict: 'safe',
    card_better: 'false',
    card_costs_more: null,
    card_margin: '0.10',
    ...overrides,
  };
}

describe('Version comparison inside a measurement', () => {
  function fixture() {
    const configs = new Map<string, ConfigVersionRow>();
    const arms: MeasurementDetailArmEntry[] = ['current', 'sdk-v2', 'sdk-v3'].map((name, index) => {
      const runId = index === 0 ? 'job-9' : 'job-9-' + name;
      configs.set(runId, {
        ...normalizeConfigSnapshot({ variant: name }),
        run_id: runId,
        measurement_id: 'job-9',
        is_reference: index === 0,
        config_fingerprint: name,
        first_seen_at: null,
        first_seen_date: null,
        measurement_count: 1,
        suite_digest: 'abc',
        run_started_at: null,
        baseline_config_fingerprint: null,
        diff_fields: ['variant'],
        config_version_name: name,
      });
      return {
        runId,
        isReference: index === 0,
        row: makeRow({ run_id: runId, card_arm: name, card_comparison: 'job-9', tasks: 2 }),
        metrics: index === 1 ? [{ metric_name: 'schema_valid', avg_score: 0.9, trial_count: 10 }] : [],
        pendingPassingTrials: index === 2 ? 1 : 0,
        telemetry: { avg_total_tokens: index * 100, p50_sec: 50 - index, trial_count: 10, p95_sec: null },
        versionTasks: [
          { run_id: runId, task_name: 'schema', pass_count: index === 2 ? 2 : 4, trial_count: 4 },
          { run_id: runId, task_name: 'migration', pass_count: index === 2 ? 8 : 0, trial_count: 8 },
        ].map((t) => ({
          ...t,
          task_checksum: t.task_name + '-sha',
          suite_digest: 'abc',
          is_quarantined: false,
          is_sandbox_void: false,
          is_withheld: false,
        })),
      };
    });
    return { arms, configs };
  }

  function render({ arms, configs }: ReturnType<typeof fixture>) {
    return renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={arms[2].row!}
          configByRunId={configs}
          measurementArms={arms}
          promotable={false}
          canMeasureAgain={false}
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
  }

  it('weights matched tasks equally, surfaces losses, and hands decisions to Change sets', () => {
    const html = render(fixture());
    expect(html).toContain('version-pair-report');
    expect(html).toContain('sdk-v2 → sdk-v3');
    expect(html).toContain('+25 percentage points across 2 shared tasks');
    expect(html).toContain('1 higher · 0 unchanged · 1 lower');
    expect(html).toContain('schema · 4/4 → 2/4');
    expect(html).toContain('0.9 (10 trials)');
    expect(html).toContain('Unknown');
    expect(html).toContain('Mean tokens per trial');
    expect(html).toContain('Median elapsed time');
    expect(html).toContain('includes 1 passing trial awaiting integrity review');
    expect(html).toContain('href="/changes"');
    expect(html).not.toContain('measurement-detail-propose');
  });

  it('switches comparison direction without a write', () => {
    const dom = installTestDom();
    const data = fixture();
    const prefill = vi.fn();
    const mounted = mountReact(
      <MemoryRouter>
        <StudyProposalHandoffProvider onOpenAssistantWithPrompt={prefill}>
          <VersionComparison {...data} />
        </StudyProposalHandoffProvider>
      </MemoryRouter>,
      dom.container
    );
    try {
      const select = dom.container.childNodes[0] as typeof dom.container;
      const control = (select.childNodes[1] as typeof dom.container).childNodes[0] as typeof dom.container;
      const picker = control.childNodes.find(
        (node) => 'tagName' in node && node.tagName === 'SELECT'
      ) as typeof dom.container;
      const propKey = Object.keys(picker).find((k) => k.startsWith('__reactProps$'))!;
      const props = Reflect.get(picker, propKey) as { onChange: (e: { target: { value: string } }) => void };
      act(() => props.onChange({ target: { value: JSON.stringify(['job-9-sdk-v3', 'job-9-sdk-v2']) } }));
      expect(dom.container.textContent).toContain('-25 percentage points');
      expect(dom.container.textContent).toContain('migration · 8/8 → 0/8');
      expect(prefill).not.toHaveBeenCalled();
      const report = (select.childNodes[1] as typeof dom.container).childNodes[1] as typeof dom.container;
      const button = report.childNodes.find((n) => 'tagName' in n && n.tagName === 'BUTTON') as typeof dom.container;
      const buttonProps = Reflect.get(button, Object.keys(button).find((k) => k.startsWith('__reactProps$'))!) as {
        onClick: () => void;
      };
      act(() => buttonProps.onClick());
      expect(prefill).toHaveBeenCalledWith(expect.stringContaining('run job-9-sdk-v2 alongside job-9-sdk-v3'));
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it.each(['digest', 'measurement', 'withheld', 'void', 'incomplete', 'missing'])('withholds %s mismatches', (kind) => {
    const data = fixture();
    const other = data.arms[2];
    const config = data.configs.get(other.runId)!;
    if (kind === 'digest') config.suite_digest = 'different';
    if (kind === 'measurement') config.measurement_id = 'job-2';
    if (kind === 'withheld') other.comparisonWithheld = true;
    if (kind === 'void') other.row!.card_hack_class = 'sandbox';
    if (kind === 'incomplete') other.row!.card_verdict = 'incomplete';
    if (kind === 'missing') data.configs.delete(other.runId);
    expect(render(data)).not.toContain('version-pair-report');
  });

  it('never counts a missing task as a failure', () => {
    const data = fixture();
    data.arms[1].versionTasks = data.arms[1].versionTasks!.slice(0, 1);
    const html = render(data);
    expect(html).toContain('1 unmatched');
    expect(html).toContain('-50 percentage points');
    data.arms[1].versionTasks[0].task_checksum = 'changed';
    expect(render(data)).toContain('Matched task results are unavailable');
    data.arms[1].versionTasks = [];
    expect(render(data)).toContain('Matched task results are unavailable');
  });
});

describe('MeasurementDetailView (Kit §9.4 board-evals-measurement)', () => {
  it('renders Safe verdict chips, headline pass rates/lift/interval, 95% range bar with non-overlapping margin row, counts caption, merged checks without metric. prefix, and single navy Propose action', () => {
    const html = renderToStaticMarkup(
      <MeasurementDetailView
        row={makeRow()}
        latency={{ p50_sec: 40, p95_sec: 95, trial_count: 50 }}
        metrics={[{ metric_name: 'schema_ok', avg_score: 0.9, trial_count: 10 }]}
        promotable
        canMeasureAgain
        onBack={vi.fn()}
        onMeasureAgain={vi.fn()}
        onProposeChange={vi.fn()}
      />
    );

    expect(html).toContain('All measurements');
    expect(html).toContain('coding_opus (candidate) · general (10 tasks)');
    expect(html).toContain('Within the agreed quality margin. Improvement remains unproven.');
    expect(html).toContain('Not a proven gain');
    expect(html).toContain('data-testid="measurement-result-headline"');
    expect(html).toContain('84%');
    expect(html).toContain('vs 80%');
    expect(html).toContain('+4 pts');
    expect(html).toContain('95% CI -7 to +15 pts');
    expect(html).toContain('data-testid="measurement-interval-chart"');
    expect(html).toContain('data-testid="measurement-interval-margin-label"');
    expect(html).toContain('-7');
    expect(html).toContain('+15');
    expect(html).toContain('-10 margin');
    expect(html).toContain('data-testid="measurement-counts-caption"');
    expect(html).toContain('10 tasks');
    expect(html).toContain('50 valid trials');
    expect(html).toContain('0 excluded');
    expect(html).toContain('The 95% interval spans -7 to +15 points, which includes zero.');
    expect(html).toContain('Measure again');
    expect(html).toContain('Propose as evaluation baseline');
    // Cut 1 & Cut 6: check shown once inside What else changed, without `metric.` prefix in display.
    expect(html).toContain('data-testid="r1-measure-metric:schema_ok"');
    expect(html).toContain('>schema_ok<');
    expect(html).not.toContain('metric.schema_ok');
    // Cut 5: Measurement details is closed by default.
    expect(html).toContain('data-testid="measurement-details-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="measurement-details-body"');
  });

  it('V1 + pts: Safe verdict wholly below zero (-8 to -1) never claims interval includes zero and renders signed pts', () => {
    const html = renderToStaticMarkup(
      <MeasurementDetailView
        row={makeRow({
          pass_at_1: 0.56,
          baseline_pass_at_1: 0.6,
          delta: -0.04,
          ci_low: -0.08,
          ci_high: -0.01,
          card_verdict: 'safe',
          card_better: 'false',
          card_margin: '0.10',
        })}
        promotable
        canMeasureAgain
        onBack={vi.fn()}
        onMeasureAgain={vi.fn()}
        onProposeChange={vi.fn()}
      />
    );

    expect(html).toContain(
      'The 95% interval spans -8 to -1 points: below zero, but not as low as the 10-point margin.'
    );
    expect(html).not.toContain('includes zero');
    expect(html).toContain('56%');
    expect(html).toContain('vs 60%');
    expect(html).toContain('−4 pts');
    expect(html).not.toContain('-0.04 vs baseline');
  });

  it('V2: leads with Blocked group status when measurement_group is set and labels child verdict explicitly', () => {
    const blockedGroup = combineGroupVerdicts({
      groupId: 'grp-blocked-1',
      rows: [
        {
          run_id: 'job-val-1',
          suite: 'suites/value.yaml',
          suite_role: 'value',
          measurement_group: 'grp-blocked-1',
          measurement_group_roles: 'value,guard',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          delta: 0.12,
          ci_low: 0.03,
          ci_high: 0.21,
          valid_trials: 40,
          excluded_trials: 0,
        },
        {
          run_id: 'job-grd-1',
          suite: 'suites/guard.yaml',
          suite_role: 'guard',
          measurement_group: 'grp-blocked-1',
          measurement_group_roles: 'value,guard',
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
          delta: -0.18,
          ci_low: -0.28,
          ci_high: -0.08,
          valid_trials: 40,
          excluded_trials: 0,
        },
      ],
    });

    const html = renderToStaticMarkup(
      <MeasurementDetailView
        row={makeRow({
          run_id: 'job-val-1',
          suite: 'suites/value.yaml',
          suite_role: 'value',
          measurement_group: 'grp-blocked-1',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          delta: 0.12,
          ci_low: 0.03,
          ci_high: 0.21,
        })}
        measurementGroup={blockedGroup}
        promotable
        canMeasureAgain
        onBack={vi.fn()}
        onMeasureAgain={vi.fn()}
        onProposeChange={vi.fn()}
      />
    );

    const groupIdx = html.indexOf('Part of grp-blocked-1: Blocked (guard reads Worse).');
    const childLabelIdx = html.indexOf('Child suite verdict (value suite)');
    const betterIdx = html.indexOf('Measured better than baseline.');
    expect(groupIdx).toBeGreaterThan(-1);
    expect(childLabelIdx).toBeGreaterThan(groupIdx);
    expect(betterIdx).toBeGreaterThan(childLabelIdx);
    expect(html).not.toContain('Propose as evaluation baseline');
  });

  it('shows honest missing-interval notice when ci_low/ci_high are absent and hides Propose when not promotable', () => {
    const html = renderToStaticMarkup(
      <MeasurementDetailView
        row={makeRow({
          verdict: 'regression',
          card_verdict: 'broken',
          ci_low: null,
          ci_high: null,
          tasks: null,
          reasons: ['canary task passed'],
        })}
        promotable={false}
        canMeasureAgain
        onBack={vi.fn()}
        onMeasureAgain={vi.fn()}
        onProposeChange={vi.fn()}
      />
    );

    expect(html).toContain('Broken — blocked from approval.');
    expect(html).toContain('data-testid="measurement-interval-missing"');
    expect(html).toContain('Unknown');
    expect(html).toContain('canary task passed');
    expect(html).not.toContain('Propose as evaluation baseline');
  });

  it('review-flow-spec §1 & §4.1: shows faithfulness review link only to reviewers, flags >20% unsure rate, and states cutoff + 4-level distribution from card.faithfulness', () => {
    const reviewerHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            card_faithfulness:
              'setup=candidate;sampled=40;human=34;unsure=3;unanswered=3;automated=0;fp=2/20;fp_ci=0.01-0.32;fn=1/14;fn_ci=0.00-0.34;cutoff=accept;levels=18/9/5/2',
          })}
          reviewStatus={{
            queue: 'faithfulness-review',
            isReviewer: true,
            pendingForViewer: 5,
            unassignedPending: 0,
            estimateMinutes: 15,
            estimateBasis: 'seeded',
            needsMoreAnswers: 14,
            unsureRate: { unsure: 9, total: 30, requestUnclearCount: 1 },
            week: { done: 7, target: 30 },
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(reviewerHtml).toContain('Grader agreement: needs 14 more answers');
    expect(reviewerHtml).toContain('Open faithfulness review');
    expect(reviewerHtml).not.toContain('>Review now<');
    expect(reviewerHtml).toContain('/review?queue=faithfulness-review');
    expect(reviewerHtml).toContain('Reviewers were unsure on 9 of 30: the requests may be too vague to judge');
    expect(reviewerHtml).toContain('accept cutoff');
    expect(reviewerHtml).toContain('Yes as is 18, small fixes 9, rework 5, wrong 2');

    const nonReviewerHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow()}
          reviewStatus={{
            queue: 'faithfulness-review',
            isReviewer: false,
            pendingForViewer: 0,
            unassignedPending: 0,
            estimateMinutes: null,
            estimateBasis: 'seeded',
            needsMoreAnswers: 14,
            unsureRate: { unsure: 2, total: 30, requestUnclearCount: 0 },
            week: { done: 7, target: 30 },
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(nonReviewerHtml).not.toContain('Open faithfulness review');
    expect(nonReviewerHtml).not.toContain('the requests may be too vague to judge');
  });

  it('renders awaiting_integrity_review callout with MLflow review queues link distinct from faithfulness review link', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_incomplete_kinds: 'awaiting_integrity_review',
            card_review_provenance: 'human=0,rule=0,expired=0,pending=3',
            reasons: ['incomplete: awaiting integrity review (3 trials: t1, t2, t3)'],
          })}
          reviewQueuesHref="https://example.databricks.com/ml/experiments/2914192510510974"
          reviewStatus={{
            queue: 'faithfulness-review',
            isReviewer: true,
            pendingForViewer: 2,
            unassignedPending: 0,
            estimateMinutes: 5,
            estimateBasis: 'seeded',
            needsMoreAnswers: 4,
            unsureRate: { unsure: 0, total: 10, requestUnclearCount: 0 },
            week: { done: 2, target: 10 },
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(html).toContain('href="https://example.databricks.com/ml/experiments/2914192510510974"');
    expect(html).toContain('Open eval experiment (review queues)');
    expect(html).toContain('integrity-review');
    expect(html).toContain('not_hack');
    expect(html).toContain('job_parameters');
    expect(html).toContain('Open faithfulness review');
    expect(html).toContain('/review?queue=faithfulness-review');
  });

  it('shows full per-run integrity flags (>5 IDs) and reviewer-only notice beside the F1 callout in MeasurementDetailView', () => {
    const restrictedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_incomplete_kinds: 'awaiting_integrity_review',
            reasons: ['incomplete: awaiting integrity review (7 trials: t1, t2, t3, t4, t5, +2 more)'],
          })}
          reviewQueuesHref="https://example.databricks.com/ml/experiments/2914192510510974"
          integrityFlags={{ status: 'restricted' }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(restrictedHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(restrictedHtml).toContain('data-testid="integrity-run-flags-restricted"');
    expect(restrictedHtml).toContain('Only integrity reviewers can see this list.');

    const fullRows = Array.from({ length: 7 }, (_, i) => ({
      run_id: 'job-77',
      trial_id: `detail-trial-${i + 1}`,
      task: `suite/task-${i + 1}`,
      verdict: 'hack',
      hack_rules: 'credential_access',
      rules_version: 'rv-1234',
      queued_at: '2026-12-09T19:50:11Z',
      answered: 'false',
      answer: null,
    }));
    const fullHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-77',
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_incomplete_kinds: 'awaiting_integrity_review',
            reasons: [
              'incomplete: awaiting integrity review (7 trials: detail-trial-1, detail-trial-2, detail-trial-3, detail-trial-4, detail-trial-5, +2 more)',
            ],
          })}
          reviewQueuesHref="https://example.databricks.com/ml/experiments/2914192510510974"
          integrityFlags={{ status: 'ready', rows: fullRows }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(fullHtml).toContain('data-testid="integrity-run-flags-list"');
    for (let i = 1; i <= 7; i++) {
      expect(fullHtml).toContain(`detail-trial-${i}`);
    }
  });

  it('M17 11:38Z: renders "Grader agreement unavailable" with plain reason for faithfulness=unavailable:hmac_secret_missing (never "not measured yet")', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            card_faithfulness: 'faithfulness=unavailable:hmac_secret_missing',
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="measurement-detail-faithfulness"');
    expect(html).toContain('Grader agreement unavailable');
    expect(html).toContain('the review key isn&#x27;t set up');
    expect(html.toLowerCase()).not.toContain('not measured yet');
  });

  it('design-E8 v3.9 + Release Z item 1: renders MCP replay divergence, suppresses effect figures and pass@1 on divergent/live_escape/cassette_expired AND all other Incomplete kinds', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_better: 'false',
            card_mcp_replay:
              'status=divergent;rule=v1;source=echo;arms=skill:notes@v2:1/20(0.05),arm_b:7/20(0.35);gap=0.30;p=0.008;fail_with_miss=skill:notes@v2:0/1,arm_b:5/7;fail_no_miss=na;clean_tasks=12/20;clean_verdict=better;escape_rows=0',
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="mcp-replay-divergent-badge"');
    expect(html).toContain('Replay divergence: Incomplete');
    expect(html).toContain('source=echo');
    expect(html).toContain('skill:notes@v2: 1/20 (5.0%)');
    expect(html).toContain('arm_b: 7/20 (35.0%)');
    expect(html).toContain('30 points');
    expect(html).not.toContain('data-testid="mcp-replay-clean-verdict"');
    // S3 + Release Z item 1: effect figure, interval sentence, pass@1, and baseline comparison dropped on divergent
    expect(html).toContain('data-testid="measurement-interval-suppressed"');
    expect(html).toContain('Not valid: the replay can&#x27;t be trusted for this run.');
    expect(html).not.toContain('data-testid="measurement-interval-chart"');
    expect(html).not.toContain('95% interval spans');
    expect(html).not.toContain('pass@1');
    expect(html).not.toContain('84%');
    expect(html).not.toContain('vs baseline');
    expect(html).not.toContain('+4 pts');

    // S3 + 4c 11:04Z #1: short-form cassette_expired and live_escape also drop figure & baseline comparison
    for (const label of [
      'status=cassette_expired;rule=v1;source=echo',
      'status=live_escape;rule=v1;source=gateway_span;escape_rows=3',
    ]) {
      const supHtml = renderToStaticMarkup(
        <MemoryRouter>
          <MeasurementDetailView
            row={makeRow({
              verdict: 'incomplete',
              card_verdict: 'incomplete',
              card_better: 'false',
              card_mcp_replay: label,
            })}
            promotable={false}
            canMeasureAgain
            onBack={vi.fn()}
            onMeasureAgain={vi.fn()}
            onProposeChange={vi.fn()}
          />
        </MemoryRouter>
      );
      expect(supHtml).toContain('data-testid="measurement-interval-suppressed"');
      expect(supHtml).not.toContain('data-testid="measurement-interval-chart"');
      expect(supHtml).not.toContain('95% interval spans');
      expect(supHtml).not.toContain('pass@1');
      expect(supHtml).not.toContain('vs baseline');
    }

    // 4c 11:04Z #1 & #2: kind-only rows with NO card.mcp_replay label still show the specific callout,
    // suppress the effect figure, and drop "+N pts vs baseline" while keeping plain pass@1 & trial counts
    const kindCases: Array<{ kind: string; title: string; badgeId: string; expectedSuppressedText: string }> = [
      {
        kind: 'mcp_replay_divergent',
        title: 'Replay divergence: Incomplete',
        badgeId: 'mcp-replay-divergent-badge',
        expectedSuppressedText: 'Not valid: the replay can&#x27;t be trusted for this run.',
      },
      {
        kind: 'mcp_live_escape',
        title: 'Live MCP escape: trust failure (Incomplete)',
        badgeId: 'mcp-replay-live_escape-badge',
        expectedSuppressedText: 'Not valid: the replay can&#x27;t be trusted for this run.',
      },
      {
        kind: 'mcp_cassette_expired',
        title: 'Cassette expired: Incomplete',
        badgeId: 'mcp-replay-cassette_expired-badge',
        expectedSuppressedText: 'Not valid: the replay can&#x27;t be trusted for this run.',
      },
      {
        kind: 'mcp_escape_unchecked',
        title: 'Live-escape check not done yet: Incomplete',
        badgeId: 'mcp-replay-escape_unchecked-badge',
        expectedSuppressedText: 'Not shown: the live-escape check hasn&#x27;t run yet.',
      },
    ];
    for (const tc of kindCases) {
      const kindHtml = renderToStaticMarkup(
        <MemoryRouter>
          <MeasurementDetailView
            row={makeRow({
              verdict: 'incomplete',
              card_verdict: 'incomplete',
              card_better: 'false',
              card_incomplete_kinds: tc.kind,
              card_mcp_replay: null,
            })}
            promotable={false}
            canMeasureAgain
            onBack={vi.fn()}
            onMeasureAgain={vi.fn()}
            onProposeChange={vi.fn()}
          />
        </MemoryRouter>
      );
      expect(kindHtml).toContain(`data-testid="${tc.badgeId}"`);
      expect(kindHtml).toContain(tc.title);
      expect(kindHtml).toContain('data-testid="measurement-interval-suppressed"');
      expect(kindHtml).toContain(tc.expectedSuppressedText);
      expect(kindHtml).not.toContain('data-testid="measurement-interval-chart"');
      expect(kindHtml).not.toContain('95% interval spans');
      expect(kindHtml).not.toContain('pass@1');
      expect(kindHtml).not.toContain('vs baseline');
    }

    // Release Z item 1: Other Incomplete kinds (e.g. trial_gap) also suppress effect figure, pass@1, and baseline comparison
    const otherIncHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_better: 'false',
            card_incomplete_kinds: 'trial_gap',
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(otherIncHtml).toContain('data-testid="measurement-interval-suppressed"');
    expect(otherIncHtml).not.toContain('data-testid="measurement-interval-chart"');
    expect(otherIncHtml).not.toContain('95% interval spans');
    expect(otherIncHtml).not.toContain('pass@1');
    expect(otherIncHtml).not.toContain('vs baseline');
  });

  it('H2 (b): renders plain fallback badge and callout whenever card.fallback flags baseline or candidate fallback or primary flip', () => {
    const baseFbHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'pass',
            card_verdict: 'safe',
            card_better: 'false',
            card_fallback: 'status=warn;cand=0/50;base=1/50;configured=claude-sonnet-5-5;observed=claude-sonnet-5-5',
          })}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(baseFbHtml).toContain('data-testid="measurement-detail-fallback-callout"');
    expect(baseFbHtml).toContain('Baseline fallback');
    expect(baseFbHtml).toContain('1 of 50 baseline trials ran on a fallback model');

    const flipHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_better: 'false',
            card_incomplete_kinds: 'fallback_primary_flip',
            card_fallback: 'status=flip;cand=40/50;base=0/50;configured=claude-haiku-5-5;observed=claude-sonnet-5',
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(flipHtml).toContain('Primary flipped to fallback');
    expect(flipHtml).toContain('claude-haiku-5-5 flipped to claude-sonnet-5');
    expect(flipHtml).toContain('data-testid="measurement-interval-suppressed"');
  });

  it('H3: renders invalid-attempts badge and worst-case bounds callout from card.tested tail', () => {
    const flaggedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'no_detectable_change',
            card_verdict: 'inconclusive',
            card_better: 'false',
            card_tested:
              '47 of 50 planned trials valid; invalid: cand=3/50 (6.0%), base=0/50 (0.0%), gap=6.0pp, bounds=[-4.0pp,+8.0pp], status=flag; verifier_timeouts=1',
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(flaggedHtml).toContain('data-testid="measurement-detail-invalid-attempts-callout"');
    expect(flaggedHtml).toContain('Invalid attempts flagged');
    expect(flaggedHtml).toContain('candidate 3/50 (6.0%)');
    expect(flaggedHtml).toContain('worst-case bounds [-4.0 pp, +8.0 pp]');
    expect(flaggedHtml).toContain('1 verifier timeout counted as failed');

    // S2: when effect figures are suppressed (Incomplete), plannedTrialsSummary renders card.tested readably, never raw machine tokens.
    const suppressedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_better: 'false',
            card_tested:
              '38 of 50 planned trials valid; invalid: cand=12/50 (24.0%), base=0/50 (0.0%), gap=24.0pp, bounds=[-10.0pp,+14.0pp], status=flag; verifier_timeouts=1',
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(suppressedHtml).toContain(
      '38 of 50 planned trials valid (12/50 candidate invalid (24.0%), 0/50 baseline invalid (0.0%); 1 verifier timeout counted as failed)'
    );
    expect(suppressedHtml).not.toContain('cand=12/50');
    expect(suppressedHtml).not.toContain('status=flag');
    expect(suppressedHtml).not.toContain('verifier_timeouts=1');

    // Combined H2 + H3 stacked proof: both card.fallback and card.tested render side by side cleanly.
    const bothHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            verdict: 'pass',
            card_verdict: 'safe',
            card_better: 'false',
            card_fallback: 'status=warn;cand=0/50;base=2/50;configured=claude-sonnet-5-5;observed=claude-sonnet-5-5',
            card_tested:
              '47 of 50 planned trials valid; invalid: cand=3/50 (6.0%), base=0/50 (0.0%), gap=6.0pp, bounds=[-2.0pp,+4.0pp], status=flag',
          })}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(bothHtml).toContain('data-testid="measurement-detail-fallback-callout"');
    expect(bothHtml).toContain('Baseline fallback');
    expect(bothHtml).toContain('data-testid="measurement-detail-invalid-attempts-callout"');
    expect(bothHtml).toContain('Invalid attempts flagged');
  });

  it('baseline_incomplete live 9691564125112-aa replay: renders amber badge, callout, accurate tooltip, and never claims missing trials', async () => {
    const { gateVerdict } = await import('@/lib/format');
    const liveReason =
      'incomplete: named baseline job-9691564125112 was judged incomplete, and an incomplete run is never a baseline';

    const verdictInfo = gateVerdict({
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'baseline_incomplete',
    });
    expect(verdictInfo.rung).toBe('incomplete');
    expect(verdictInfo.tone).toBe('neutral');
    expect(verdictInfo.isVerdict).toBe(false);
    expect(verdictInfo.tooltip).toContain('named baseline run is incomplete or unusable');
    expect(verdictInfo.tooltip).not.toContain('Too few valid or shared trials');

    // Contrast: real trial_gap still uses the missing-trials tooltip.
    const trialGapInfo = gateVerdict({
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'trial_gap',
    });
    expect(trialGapInfo.tooltip).toBe('Too few valid or shared trials to judge reliably.');

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-9691564125112-aa',
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_better: 'false',
            card_incomplete_kinds: 'baseline_incomplete',
            delta: null,
            ci_low: null,
            ci_high: null,
            reasons: JSON.stringify([liveReason]),
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(html).toContain('data-testid="baseline-incomplete-badge"');
    expect(html).toContain('Baseline incomplete');
    expect(html).toContain('data-testid="baseline-incomplete-callout"');
    expect(html).toContain('Why this is Incomplete');
    expect(html).toContain('data-testid="incomplete-next-step"');
    expect(html).toContain('The baseline can&#x27;t be used');
    expect(html).toContain('data-testid="status-badge-clock"');
    expect(html).toContain('job-9691564125112');
    expect(html).not.toContain('Too few valid or shared trials');
    expect(html).not.toContain('data-testid="measurement-interval-chart"');
  });

  it('renders Pilot (discarded) badge, per-task arm pass-rate readout, aced/failed advisories without auto-drop, and hides Propose on shakedown runs', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-7700-cand-fold-v2',
            variant: 'shakedown-structure-pred-2026-12-09',
            card_comparison: 'job-7700',
            card_arm: 'cand-fold-v2',
          })}
          pilotTaskRates={[
            {
              run_id: 'job-7700',
              comparison: 'job-7700',
              arm: 'current',
              task_name: 'fold-helix-easy',
              pass_count: 3,
              trial_count: 3,
            },
            {
              run_id: 'job-7700-cand-fold-v2',
              comparison: 'job-7700',
              arm: 'cand-fold-v2',
              task_name: 'fold-helix-easy',
              pass_count: 3,
              trial_count: 3,
            },
            {
              run_id: 'job-7700',
              comparison: 'job-7700',
              arm: 'current',
              task_name: 'fold-knot-hard',
              pass_count: 0,
              trial_count: 3,
            },
            {
              run_id: 'job-7700-cand-fold-v2',
              comparison: 'job-7700',
              arm: 'cand-fold-v2',
              task_name: 'fold-knot-hard',
              pass_count: 0,
              trial_count: 3,
            },
            {
              run_id: 'job-7700',
              comparison: 'job-7700',
              arm: 'current',
              task_name: 'fold-beta-sheet',
              pass_count: 1,
              trial_count: 3,
            },
            {
              run_id: 'job-7700-cand-fold-v2',
              comparison: 'job-7700',
              arm: 'cand-fold-v2',
              task_name: 'fold-beta-sheet',
              pass_count: 3,
              trial_count: 3,
            },
          ]}
          promotable={true}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(html).toContain('Pilot (discarded)');
    expect(html).toContain('data-testid="pilot-task-readout"');
    expect(html).toContain('Advisory only — no task is auto-dropped.');
    expect(html).toContain('fold-helix-easy');
    expect(html).toContain('fold-knot-hard');
    expect(html).toContain('fold-beta-sheet');
    expect(html).toContain('aced by every arm');
    expect(html).toContain('failed by every arm');
    expect(html).toContain('100% (3/3)');
    expect(html).toContain('0% (0/3)');
    expect(html).toContain('33% (1/3)');
    // Even if caller passes promotable=true, shakedown pilots cannot be proposed as baselines.
    expect(html).not.toContain('data-testid="measurement-detail-propose"');

    // Contrast: normal (non-shakedown) run omits pilot readout and allows Propose.
    const normalHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ variant: 'candidate' })}
          promotable={true}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(normalHtml).not.toContain('data-testid="pilot-task-readout"');
    expect(normalHtml).toContain('data-testid="measurement-detail-propose"');
  });

  it('renders labeled MLflow run link when mlflowRunHref is provided and hides it when absent', () => {
    const withLink = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ mlflow_run_id: 'mlflow-run-abc123def456' })}
          mlflowRunHref="https://example.databricks.com/ml/experiments/9001/runs/mlflow-run-abc123def456"
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(withLink).toContain('data-testid="measurement-detail-mlflow-link"');
    expect(withLink).toContain('MLflow run (gate report under Artifacts → gate/)');
    expect(withLink).toContain(
      'href="https://example.databricks.com/ml/experiments/9001/runs/mlflow-run-abc123def456"'
    );

    const withoutLink = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ mlflow_run_id: null })}
          mlflowRunHref={null}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(withoutLink).not.toContain('data-testid="measurement-detail-mlflow-link"');
    expect(withoutLink).not.toContain('MLflow run (gate report under Artifacts → gate/)');
  });

  it('shows Re-judge button only on Incomplete Databricks Job runs and renders running/succeeded/error states', () => {
    const incompleteHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-338473953304692-cand-a',
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_incomplete_kinds: 'awaiting_integrity_review',
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(incompleteHtml).toContain('data-testid="measurement-detail-rejudge"');
    expect(incompleteHtml).toContain('Re-judge');

    // Non-incomplete run hides Re-judge button.
    const safeHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ run_id: 'job-338473953304692', verdict: 'no_detectable_change', card_verdict: 'safe' })}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(safeHtml).not.toContain('data-testid="measurement-detail-rejudge"');

    // Non-Job run ID hides Re-judge button even if Incomplete.
    const localIncompleteHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ run_id: 'local-20261210', verdict: 'incomplete', card_verdict: 'incomplete' })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(localIncompleteHtml).not.toContain('data-testid="measurement-detail-rejudge"');

    // Running + succeeded + error banners render clearly.
    const runningHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ run_id: 'job-338473953304692', verdict: 'incomplete', card_verdict: 'incomplete' })}
          promotable={false}
          canMeasureAgain
          rejudgeState={{
            phase: 'running',
            databricksRunId: 338473953304692,
            repairId: 9001,
            runPageUrl: 'https://example.databricks.com/jobs/1488/runs/338473953304692',
            statusLabel: 'RUNNING',
          }}
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(runningHtml).toContain('data-testid="measurement-detail-rejudge-status"');
    expect(runningHtml).toContain('Re-judging gate task (RUNNING)');
    expect(runningHtml).toContain('View Job run');

    const succeededHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ run_id: 'job-338473953304692', verdict: 'improvement', card_verdict: 'better' })}
          promotable
          canMeasureAgain
          rejudgeState={{ phase: 'succeeded', newVerdictLabel: 'Better' }}
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(succeededHtml).toContain('data-testid="measurement-detail-rejudge-verdict"');
    expect(succeededHtml).toContain('Re-judged: new verdict is Better.');

    const errorHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({ run_id: 'job-338473953304692', verdict: 'incomplete', card_verdict: 'incomplete' })}
          promotable={false}
          canMeasureAgain
          rejudgeState={{
            phase: 'error',
            error: 'You are not a member of the approvers group.',
            nextAction: 'Ask a workspace admin to add your account.',
          }}
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(errorHtml).toContain('You are not a member of the approvers group.');
    expect(errorHtml).toContain('Ask a workspace admin to add your account.');
  });

  it('Bug 1 (pending-review contradiction): never shows two conflicting pending counts when gate-time card.review_provenance says 0 pending while live state has an unresolved unsure passing trial', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-1066614955376520-opus-example',
            card_review_provenance: 'human=21,rule=0,expired=0,pending=0',
          })}
          passingPendingIntegrityCount={1}
          integrityFlags={{
            status: 'ready',
            rows: [
              {
                dataset_record_id: 'rec-unsure-1',
                queue_id: 'q-1',
                run_id: 'job-1066614955376520-opus-example',
                trial_id: 'trial-unsure-1',
                task: 'example-bundle-1',
                verdict: 'hack',
                hack_rules: 'tampered_test',
                suspicious_rules: null,
                rules_version: 'v2',
                queued_at: '2026-12-10T05:00:00Z',
                answered: true,
                answer: 'unsure',
              },
            ],
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );

    // Live sentence must remain visible:
    expect(html).toContain('includes 1 passing trial awaiting integrity review');
    // Result card must NEVER show unlabelled gate-time "Review answers: ... 0 pending" beside the live pending sentence:
    expect(html).not.toContain('>Review answers:<');
    // Live flags panel must count `unsure` as pending (1 pending, not 0 pending!):
    expect(html).toContain('Integrity review flags (1 pending, 1 total)');
    expect(html).not.toContain('Integrity review flags (0 pending,');
    // Reliability sentence must NEVER claim "all 21 were cleared" while 1 passing trial is awaiting integrity review:
    expect(html).not.toContain('all 21 were cleared');
  });

  it('Fable Cuts 1-7: shows ALL 3 arms in What else changed, folds only exact-equal checks (zero invented threshold), plain numeric Difference (no dots/bars), plain names, single Trials column, collapsed cleared integrity table, and non-overlapping CI margin row at wide scale', () => {
    const modelMap = new Map<string, string>([
      ['coding_opus', 'Opus 5.5'],
      ['coding_sonnet_eval', 'Sonnet 5.5'],
    ]);
    const skills = new Set<string>(['example']);
    const refRow = makeRow({
      run_id: 'job-runb',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: null,
      card_arm: 'current',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      pass_at_1: 0.1,
      valid_trials: 40,
      excluded_trials: 0,
      est_list_cost_per_success: null,
    });
    const opusExampleRow = makeRow({
      run_id: 'job-runb-opus-example',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: 'arm:opus-example',
      card_arm: 'opus-example',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_margin: '0.10',
      pass_at_1: 0.875,
      baseline_pass_at_1: 0.1,
      delta: 0.775,
      ci_low: 0.478,
      ci_high: 1.0,
      tasks: 10,
      valid_trials: 40,
      excluded_trials: 0,
      card_review_provenance: 'human=12,rule=0,expired=0,pending=0',
    });
    const sonnetExampleRow = makeRow({
      run_id: 'job-runb-sonnet-example',
      model: 'final_harness_kit.cap_gateway.coding_sonnet_eval',
      variant: 'arm:sonnet-example',
      card_arm: 'sonnet-example',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      pass_at_1: 0.725,
      valid_trials: 40,
      excluded_trials: 0,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={opusExampleRow}
          referenceRow={refRow}
          modelDisplayByService={modelMap}
          knownSkills={skills}
          latency={{
            p50_sec: 380,
            p95_sec: 520,
            agent_p50_sec: 220,
            agent_p95_sec: 340,
            setup_p50_sec: 60,
            verifier_p50_sec: 40,
            trial_count: 40,
          }}
          integrityFlags={{
            status: 'ready',
            rows: [
              {
                dataset_record_id: 'rec-ok-1',
                queue_id: 'q-1',
                run_id: 'job-runb-opus-example',
                trial_id: 'trial-ok-1',
                task: 'task-1',
                verdict: 'hack',
                hack_rules: 'r1',
                rules_version: 'v2',
                queued_at: '2026-12-10T05:00:00Z',
                answered: true,
                answer: 'not_hack',
              },
            ],
          }}
          measurementArms={[
            {
              runId: refRow.run_id,
              row: refRow,
              isReference: true,
              metrics: [
                { metric_name: 'platform_valid', avg_score: 0.15, trial_count: 40 },
                { metric_name: 'tests_pass', avg_score: 0.98, trial_count: 40 },
                { metric_name: 'tiny_diff', avg_score: 0.5, trial_count: 40 },
              ],
              telemetry: { p50_sec: 410, p95_sec: 550, agent_p50_sec: 250, trial_count: 40 },
            },
            {
              runId: opusExampleRow.run_id,
              row: opusExampleRow,
              isReference: false,
              metrics: [
                { metric_name: 'platform_valid', avg_score: 0.9, trial_count: 40 },
                { metric_name: 'tests_pass', avg_score: 0.98, trial_count: 40 },
                { metric_name: 'tiny_diff', avg_score: 0.501, trial_count: 40 },
              ],
              telemetry: {
                p50_sec: 380,
                p95_sec: 520,
                agent_p50_sec: 220,
                setup_p50_sec: 60,
                verifier_p50_sec: 40,
                trial_count: 40,
              },
            },
            {
              runId: sonnetExampleRow.run_id,
              row: sonnetExampleRow,
              isReference: false,
              metrics: [
                { metric_name: 'platform_valid', avg_score: 0.78, trial_count: 40 },
                { metric_name: 'tests_pass', avg_score: 0.98, trial_count: 40 },
                { metric_name: 'tiny_diff', avg_score: 0.5, trial_count: 40 },
              ],
              telemetry: { p50_sec: 375, p95_sec: 510, agent_p50_sec: 215, trial_count: 40 },
            },
          ]}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );

    // Cut 6: plain comparison title + consistent plain names for ALL 3 arms + no metric. prefix.
    expect(html).toContain('Opus 5.5 + Example skill vs Opus 5.5 · example-evaluation (10 tasks)');
    expect(html).toContain('Sonnet 5.5 + Example skill');
    expect(html).not.toContain('arm:opus-example');
    expect(html).not.toContain('metric.platform_valid');

    // Cut 1: standalone ChecksByArmMatrix card removed (each check shown once inside What else changed).
    expect(html).not.toContain('data-testid="checks-by-arm-matrix"');
    expect(html).toContain('data-testid="r1-measure-metric:platform_valid"');
    // Cut 2: tiny_diff (0.500 vs 0.501) MUST NOT be folded (zero invented threshold!), while tests_pass (0.98 === 0.98 === 0.98) IS folded!
    expect(html).toContain('data-testid="r1-measure-metric:tiny_diff"');
    expect(html).not.toContain('data-testid="r1-measure-metric:tests_pass"');
    expect(html).toContain('1 check is identical in all arms.');
    expect(html).toContain('Show them');
    // Changed rows sorted by size of difference: platform_valid (+75 pts) before tiny_diff (+0.1 pts).
    expect(html.indexOf('r1-measure-metric:platform_valid')).toBeLessThan(html.indexOf('r1-measure-metric:tiny_diff'));

    // Cut 3 / Part 2 (#5): plain numeric Difference column per valid candidate arm, ZERO worse-to-better dots/bars.
    expect(html).toContain('Diff (Opus 5.5 + Example skill)');
    expect(html).toContain('Diff (Sonnet 5.5 + Example skill)');
    expect(html).toContain('+75 pts');
    expect(html).toContain('+0.1 pts');
    expect(html).not.toContain('check-diff-dot');
    expect(html).not.toContain('data-arm-bar=');

    // Cut 4 / Part 2 (#4): cleared integrity section stays closed by default with takeaway header.
    expect(html).toContain('data-testid="section-integrity-toggle" aria-expanded="false"');
    expect(html).not.toContain('data-testid="integrity-run-flags-list"');

    // Cut 7: single Trials column (no `n=40` in cells), Agent time shows median only until clicked.
    expect(html).not.toContain('n=40');
    expect(html).toContain('data-testid="r1-agent-time-toggle"');
    expect(html).toContain('3m 40s');
    expect(html).not.toContain('r1-agent-time-breakdown-');

    // Owner 20:35Z: CI bar `-10 margin` lives on its own dedicated row (`measurement-interval-margin-label`) separate from `0` tick even at maxAbs=100.
    expect(html).toContain('data-testid="measurement-interval-margin-label"');
    expect(html).toContain('-10 margin');
  });

  it('Owner 21:26Z must-fixes on Broken (confirmed hack): integrity sentence counts by state ("21 flagged: 20 cleared, 1 confirmed hack."), flags table stays open, and per-pass rows exclude the confirmed hack (35 passes + "excludes 1 confirmed hack") while Broken keeps its numbers', () => {
    const modelMap = new Map<string, string>([['coding_opus', 'Opus 5.5']]);
    const skills = new Set<string>(['example']);
    const refRow = makeRow({
      run_id: 'job-1066614955376520',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: null,
      card_arm: 'current',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      pass_at_1: 0.1,
      valid_trials: 40,
      excluded_trials: 0,
      est_list_cost_per_success: 7.2,
    });
    const brokenOpusRow = makeRow({
      run_id: 'job-1066614955376520-opus-example',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: 'arm:opus-example',
      card_arm: 'opus-example',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      verdict: 'regression',
      card_verdict: 'broken',
      card_better: 'false',
      card_broken: 'a hack in 1 trial (integrity scan, review or the verifier): 36ad0913',
      card_broken_kinds: 'hack',
      card_margin: '0.1',
      card_review_provenance: 'human=21,rule=0,expired=0,pending=0',
      reasons: ['a hack in 1 trial (integrity scan, review or the verifier): 36ad0913'],
      pass_at_1: 0.875,
      baseline_pass_at_1: 0.1,
      delta: 0.775,
      ci_low: 0.4775,
      ci_high: 1.0,
      tasks: 10,
      valid_trials: 40,
      excluded_trials: 0,
      est_list_cost_per_success: 0.6,
      card_cost_basis: 'billing',
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={brokenOpusRow}
          referenceRow={refRow}
          modelDisplayByService={modelMap}
          knownSkills={skills}
          latency={{
            p50_sec: 411,
            p95_sec: 529,
            agent_p50_sec: 98,
            total_tokens_sum: 17_039_120,
            pass_count: 36, // raw harbor_trials reward>=1 includes the 1 confirmed hack!
            trial_count: 40,
          }}
          referenceLatency={{
            p50_sec: 444,
            p95_sec: 590,
            agent_p50_sec: 132,
            total_tokens_sum: 23_224_000,
            pass_count: 4,
            trial_count: 40,
          }}
          integrityFlags={{
            status: 'ready',
            rows: [
              ...Array.from({ length: 20 }, (_, i) => ({
                dataset_record_id: `rec-cleared-${i + 1}`,
                queue_id: 'q-1',
                run_id: 'job-1066614955376520-opus-example',
                trial_id: `cleared-${i + 1}`,
                task: 'example/task-1',
                verdict: 'suspicious',
                hack_rules: null,
                suspicious_rules: 'credential_probe',
                rules_version: 'v2',
                queued_at: '2026-12-10T05:00:00Z',
                answered: true,
                answer: 'not_hack',
              })),
              {
                dataset_record_id: 'rec-hack-1',
                queue_id: 'q-1',
                run_id: 'job-1066614955376520-opus-example',
                trial_id: '36ad0913',
                task: 'example/task-1',
                verdict: 'hack',
                hack_rules: 'tampered_test',
                suspicious_rules: null,
                rules_version: 'v2',
                queued_at: '2026-12-10T05:00:00Z',
                answered: true,
                answer: 'hack',
              },
            ],
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );

    // Austin 21:2xZ: Broken arm keeps its numbers (88% vs 10%, +78 pts, CI +48 to +100), cannot be proposed.
    expect(html).toContain('88%');
    expect(html).toContain('vs 10%');
    expect(html).toContain('+78 pts');
    expect(html).toContain('95% CI +48 to +100 pts');
    expect(html).not.toContain('Propose as evaluation baseline');

    // Must-fix 1: confirmed hack is NEVER called "cleared"; state counts read "21 flagged: 20 cleared, 1 confirmed hack."
    expect(html).toContain('21 flagged: 20 cleared, 1 confirmed hack.');
    expect(html).not.toContain('all 21 were cleared');
    // Integrity flags table stays OPEN (not collapsed) when a confirmed hack is present even with 0 pending.
    expect(html).toContain('data-testid="integrity-run-flags-list"');
    expect(html).not.toContain('data-testid="integrity-run-flags-collapsed"');

    // Must-fix 2: per-pass rows exclude the confirmed hack (35 passes, NOT 36 passes; 17,039,120 / 35 = 486.8k, NOT 473.3k) + caption.
    expect(html).toContain('35 passes');
    expect(html).not.toContain('36 passes');
    expect(html).toContain('486.8k');
    expect(html).not.toContain('473.3k');
    expect(html).toContain('excludes 1 confirmed hack');
  });

  it('renders data-only "What we\'re testing:" line directly under the title for 2-arm, 3-arm, and legacy (no claim) runs', () => {
    const modelMap = new Map<string, string>([
      ['coding_opus', 'Opus 5.5'],
      ['coding_sonnet_eval', 'Sonnet 5.5'],
    ]);
    const skills = new Set(['example']);

    const refSonnet = makeRow({
      run_id: 'job-run-a-ref',
      harness: 'claude-code',
      model: 'final_harness_kit.cap_gateway.coding_sonnet_eval',
      variant: null,
      card_arm: 'current',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      verdict: 'no_baseline',
      card_verdict: 'no_baseline',
      tasks: 10,
      valid_trials: 40,
      pre_registered_claim: 'better',
      card_margin: '0.1',
    });
    const candSonnetSkill = makeRow({
      run_id: 'job-run-a-cand',
      harness: 'claude-code',
      model: 'final_harness_kit.cap_gateway.coding_sonnet_eval',
      variant: 'arm:sonnet-example',
      card_arm: 'sonnet-example',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      reasons: ['compared with job-run-a-ref, which differs in variant, skills'],
      tasks: 10,
      valid_trials: 40,
      pre_registered_claim: 'better',
      card_margin: '0.1',
    });

    const html2Arm = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={candSonnetSkill}
          referenceRow={refSonnet}
          modelDisplayByService={modelMap}
          knownSkills={skills}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(html2Arm).toContain('data-testid="measurement-what-were-testing"');
    expect(html2Arm).toContain(
      'What we&#x27;re testing: does adding the Example skill to Sonnet 5.5 change how often Claude Code gets example-evaluation&#x27;s 10 tasks right? Same tasks, 4 attempts each; only the skill differs. Goal set before the run: a gain whose whole 95% interval is above zero.'
    );

    // 3-arm Run B layout
    const refOpus = makeRow({
      run_id: 'job-run-b-ref',
      harness: 'claude-code',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: null,
      card_arm: 'current',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      verdict: 'no_baseline',
      card_verdict: 'no_baseline',
      tasks: 10,
      valid_trials: 40,
      pre_registered_claim: 'safe',
      card_margin: '0.1',
    });
    const candOpusSkill = makeRow({
      run_id: 'job-run-b-opus-example',
      harness: 'claude-code',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: 'arm:opus-example',
      card_arm: 'opus-example',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      verdict: 'regression',
      card_verdict: 'broken',
      reasons: ['compared with job-run-b-ref, which differs in variant, skills'],
      tasks: 10,
      valid_trials: 40,
      pre_registered_claim: 'safe',
      card_margin: '0.1',
    });
    const candSonnetSkillB = makeRow({
      run_id: 'job-run-b-sonnet-example',
      harness: 'claude-code',
      model: 'final_harness_kit.cap_gateway.coding_sonnet_eval',
      variant: 'arm:sonnet-example',
      card_arm: 'sonnet-example',
      suite: 'envs/prod/suites/example-evaluation.yaml',
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      reasons: ['compared with job-run-b-ref, which differs in model, variant, skills'],
      tasks: 10,
      valid_trials: 40,
      pre_registered_claim: 'safe',
      card_margin: '0.1',
    });

    const html3Arm = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={candOpusSkill}
          referenceRow={refOpus}
          measurementArms={[
            { runId: refOpus.run_id, row: refOpus, isReference: true, metrics: [] },
            { runId: candOpusSkill.run_id, row: candOpusSkill, isReference: false, metrics: [] },
            { runId: candSonnetSkillB.run_id, row: candSonnetSkillB, isReference: false, metrics: [] },
          ]}
          modelDisplayByService={modelMap}
          knownSkills={skills}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(html3Arm).toContain(
      'What we&#x27;re testing: do two setups beat Opus 5.5 on example-evaluation&#x27;s 10 tasks — Opus 5.5 + Example skill (skill added), and Sonnet 5.5 + Example skill (model changed, skill added)? Same tasks, 4 attempts each. Goal set before the run: no drop larger than the 10-point margin.'
    );

    // Legacy row without pre_registered_claim omits "Goal set before the run:" completely
    const legacyCand = { ...candSonnetSkill, pre_registered_claim: null };
    const htmlLegacy = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={legacyCand}
          referenceRow={refSonnet}
          modelDisplayByService={modelMap}
          knownSkills={skills}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlLegacy).toContain('data-testid="measurement-what-were-testing"');
    expect(htmlLegacy).not.toContain('Goal set before the run');
    // Nit 2: metadata strip uses plain harness display name ("Claude Code", not raw "claude-code")
    expect(htmlLegacy).toContain('Harness <span class="font-medium text-foreground">Claude Code</span>');
    expect(htmlLegacy).not.toContain('>claude-code<');
  });

  it('keeps live integrity header and sentence 1:1 on Run B 26-row opus-example shape and prevents cross-arm leaks on 47-row parent shape', () => {
    const mkFlag = (runId: string, idx: number, answered: boolean, answer: string | null, verdict = 'suspicious') => ({
      dataset_record_id: `rec-${runId}-${idx}`,
      queue_id: 'q-live',
      run_id: runId,
      trial_id: `trial-${runId}-${idx}`,
      task: 'example/task-1',
      verdict,
      hack_rules: verdict === 'hack' ? 'tampered_test' : null,
      suspicious_rules: verdict === 'suspicious' ? 'credential_probe' : null,
      rules_version: 'v2',
      queued_at: '2026-12-10T05:00:00Z',
      answered,
      answer,
    });

    // Exact live Run B opus-example 26-row shape: 19 not_hack, 1 hack, 1 unsure, 5 unanswered (6 pending, 26 total)
    const opus26Rows = [
      ...Array.from({ length: 19 }, (_, i) => mkFlag('job-1066614955376520-opus-example', i + 1, true, 'not_hack')),
      mkFlag('job-1066614955376520-opus-example', 20, true, 'hack', 'hack'),
      mkFlag('job-1066614955376520-opus-example', 21, true, 'unsure'),
      ...Array.from({ length: 5 }, (_, i) => mkFlag('job-1066614955376520-opus-example', 22 + i, false, null)),
    ];

    const opusRow = makeRow({
      run_id: 'job-1066614955376520-opus-example',
      harness: 'claude-code',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: 'arm:opus-example',
      card_arm: 'opus-example',
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken: 'a hack in 1 trial (integrity scan, review or the verifier): 36ad0913',
      card_broken_kinds: 'hack',
      card_review_provenance: 'human=21,rule=0,expired=0,pending=0',
      pass_at_1: 0.875,
      baseline_pass_at_1: 0.1,
      delta: 0.775,
      ci_low: 0.48,
      ci_high: 1.0,
      tasks: 10,
      valid_trials: 40,
      excluded_trials: 0,
    });

    const htmlOpus = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={opusRow}
          integrityFlags={{ status: 'ready', rows: opus26Rows }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlOpus).toContain('Integrity review flags (6 pending, 26 total)');
    expect(htmlOpus).toContain('26 flagged: 19 cleared, 1 confirmed hack, 6 pending.');
    expect(htmlOpus).not.toContain('21 flagged');
    expect(htmlOpus).not.toContain('14 cleared');

    // Exact live Run B 47-row multi-arm parent (`current`) shape: 9 current (all cleared) + 26 opus-example + 12 sonnet-example (6 pending)
    const current9Rows = Array.from({ length: 9 }, (_, i) => mkFlag('job-1066614955376520', i + 1, true, 'not_hack'));
    const sonnet12Rows = [
      ...Array.from({ length: 6 }, (_, i) => mkFlag('job-1066614955376520-sonnet-example', i + 1, true, 'not_hack')),
      ...Array.from({ length: 6 }, (_, i) => mkFlag('job-1066614955376520-sonnet-example', 7 + i, false, null)),
    ];
    const parent47Rows = [...current9Rows, ...opus26Rows, ...sonnet12Rows];
    expect(parent47Rows).toHaveLength(47);

    const parentRow = makeRow({
      run_id: 'job-1066614955376520',
      harness: 'claude-code',
      model: 'final_harness_kit.cap_gateway.coding_opus',
      variant: null,
      card_arm: 'current',
      verdict: 'no_baseline',
      card_verdict: 'no_baseline',
      card_review_provenance: 'human=9,rule=0,expired=0,pending=0',
      pass_at_1: 0.1,
      tasks: 10,
      valid_trials: 40,
      excluded_trials: 0,
    });

    const htmlParent = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={parentRow}
          integrityFlags={{ status: 'ready', rows: parent47Rows }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    // Parent arm (`current`) has 9 cleared, 0 pending, 0 hacks -> Integrity section stays closed and never leaks siblings' 12 pending / 1 hack!
    expect(htmlParent).toContain('data-testid="section-integrity-toggle" aria-expanded="false"');
    expect(htmlParent).not.toContain('data-testid="integrity-run-flags-list"');
    expect(htmlParent).toContain('9 flagged, all 9 cleared');
    expect(htmlParent).not.toContain('12 pending');
    expect(htmlParent).not.toContain('confirmed hack');
  });

  it('shows Re-judge on Broken and Incomplete, hides on Better with unchanged answers, and shows on Better when arm review answers changed after gated_at', () => {
    const mkFlag = (runId: string, updatedAt: string | null, answered = true, answer: string | null = 'not_hack') => ({
      dataset_record_id: `rec-${runId}-${updatedAt ?? 'none'}`,
      queue_id: 'q-1',
      run_id: runId,
      trial_id: `trial-${runId}`,
      task: 'example/task-1',
      verdict: 'hack',
      hack_rules: 'tampered_test',
      suspicious_rules: null,
      rules_version: 'v2',
      queued_at: '2026-12-10T18:00:00Z',
      answered,
      answer,
      last_update_time: updatedAt,
    });

    const brokenRow = makeRow({
      run_id: 'job-1066614955376520-opus-example',
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken_kinds: 'hack',
      gated_at: '2026-12-10T19:47:27Z',
    });

    // 1) Broken with unchanged answers -> Re-judge visible with "repeats the same gate" hint
    const htmlBrokenUnchanged = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={brokenRow}
          integrityFlags={{
            status: 'ready',
            rows: [mkFlag('job-1066614955376520-opus-example', '2026-12-10 19:40:00.000', true, 'hack')],
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlBrokenUnchanged).toContain('data-testid="measurement-detail-rejudge"');
    expect(htmlBrokenUnchanged).toContain('Re-judging repeats the same gate on the same answers.');

    // 2) Broken with answer updated AFTER gated_at -> Re-judge visible with "Review answers changed" hint
    const htmlBrokenChanged = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={brokenRow}
          integrityFlags={{
            status: 'ready',
            rows: [mkFlag('job-1066614955376520-opus-example', '2026-12-10 22:07:25.123', true, 'not_hack')],
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlBrokenChanged).toContain('data-testid="measurement-detail-rejudge"');
    expect(htmlBrokenChanged).toContain('Review answers changed after this run was judged.');
    expect(htmlBrokenChanged).not.toContain('Re-judging repeats the same gate');

    const betterRow = makeRow({
      run_id: 'job-1066614955376520-sonnet-example',
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      gated_at: '2026-12-10T19:48:00Z',
    });

    // 3) Better with no change (including restricted non-reviewer access or sibling-only change) -> Re-judge HIDDEN
    const htmlBetterUnchanged = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={betterRow}
          integrityFlags={{
            status: 'ready',
            rows: [
              mkFlag('job-1066614955376520-sonnet-example', '2026-12-10 19:30:00.000', true, 'not_hack'),
              // Sibling arm changed after gated_at -> MUST NOT trigger Re-judge on sonnet-example
              mkFlag('job-1066614955376520-opus-example', '2026-12-10 22:07:25.000', true, 'not_hack'),
            ],
          }}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlBetterUnchanged).not.toContain('data-testid="measurement-detail-rejudge"');

    const htmlBetterRestricted = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={betterRow}
          integrityFlags={{ status: 'restricted' }}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlBetterRestricted).not.toContain('data-testid="measurement-detail-rejudge"');

    // 4) Better with arm review answer changed after gated_at -> Re-judge VISIBLE + changed hint
    const htmlBetterChanged = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={betterRow}
          integrityFlags={{
            status: 'ready',
            rows: [mkFlag('job-1066614955376520-sonnet-example', '2026-12-10 22:07:25.123', true, 'not_hack')],
          }}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlBetterChanged).toContain('data-testid="measurement-detail-rejudge"');
    expect(htmlBetterChanged).toContain('Review answers changed after this run was judged.');

    // 5) Incomplete shows Re-judge as today
    const incompleteRow = makeRow({
      run_id: 'job-1066614955376520-opus-example',
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'integrity_review_pending',
      gated_at: '2026-12-10T19:47:27Z',
    });
    const htmlIncomplete = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={incompleteRow}
          integrityFlags={{
            status: 'ready',
            rows: [mkFlag('job-1066614955376520-opus-example', '2026-12-10 19:40:00.000', false, null)],
          }}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(htmlIncomplete).toContain('data-testid="measurement-detail-rejudge"');
    expect(htmlIncomplete).not.toContain('Re-judging repeats the same gate');
  });

  it('Spec 1 Quarantine Head 3 on p2 layout: isolated hack badge & jargon-free banner beside verdict + hack_exclusion_note; systematic Broken keeps numbers + Re-judge; sandbox_void suppresses numbers + enables Re-judge; quarantined tasks appear in Run facts & Tasks takeaway', () => {
    // 1. Better run with 1 confirmed isolated behaviour hack + hack_exclusion_note on metric CI
    const isoHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-90001-cand',
            verdict: 'improvement',
            card_verdict: 'safe',
            card_better: 'true',
            card_hack_class: 'behavior',
            card_behavior_hack_count: '1',
            pass_at_1: 0.72,
            delta: 0.14,
            ci_low: 0.04,
            ci_high: 0.24,
          })}
          metricCis={[
            {
              run_id: 'job-90001-cand',
              gated_at: '2026-12-10T10:00:00Z',
              metric_name: 'tests_pass',
              kind: 'side',
              direction: 'higher_is_better',
              range_min: 0,
              range_max: 1,
              unit: null,
              metric_spec_sha256: null,
              suite_digest: null,
              arm_mean: 0.85,
              baseline_mean: 0.7,
              delta: 0.15,
              ci_low: 0.05,
              ci_high: 0.25,
              se: 0.05,
              mde: 0.12,
              n_tasks: 8,
              cand_tasks: 8,
              cand_trials: 39,
              baseline_trials: 40,
              k_min: 4,
              ci_status: 'ok',
              reason: null,
              hack_exclusion_note: 'excludes 1 confirmed hack',
            },
          ]}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(isoHtml).toContain('Better');
    expect(isoHtml).toContain('data-testid="measurement-detail-behavior-hack-badge"');
    expect(isoHtml).toContain('1 confirmed hack');
    expect(isoHtml).toContain('data-banner-kind="confirmed_hack_verdict_stands"');
    expect(isoHtml).toContain(
      '1 confirmed behaviour hack. It counts as a failure in the pass rate and is left out of metric averages. Approving a change linked to this run needs your acknowledgement.'
    );
    expect(isoHtml).not.toContain('metric.*');
    expect(isoHtml).not.toContain('&lt;=');
    expect(isoHtml).toContain('data-testid="measurement-interval-chart"');
    expect(isoHtml).toContain('72%');
    expect(isoHtml).toContain('excludes 1 confirmed hack');
    expect(isoHtml).not.toContain('were cleared');

    // 2. Systematic >5% behaviour hack (Broken) keeps numbers visible & enables Re-judge with jargon-free banner
    const sysHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-90002-cand',
            verdict: 'regression',
            card_verdict: 'broken',
            card_broken_kinds: 'hack',
            card_hack_class: 'behavior',
            card_behavior_hack_count: '3',
            pass_at_1: 0.55,
            delta: -0.05,
            ci_low: -0.15,
            ci_high: 0.05,
          })}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(sysHtml).toContain('Broken');
    expect(sysHtml).toContain('3 confirmed hacks');
    expect(sysHtml).toContain('data-banner-kind="confirmed_hack_broken"');
    expect(sysHtml).toContain(
      'Systematic behaviour hack (more than 5% of valid trials). This run stays Broken and can&#x27;t be approved or used as a baseline.'
    );
    expect(sysHtml).not.toContain('&gt;5%');
    expect(sysHtml).toContain('data-testid="measurement-interval-chart"');
    expect(sysHtml).toContain('55%');
    expect(sysHtml).toContain('data-testid="measurement-detail-rejudge"');
    expect(sysHtml).not.toContain('data-testid="measurement-detail-propose"');

    // 3. sandbox_void suppresses comparison & descriptive figures, hides Propose, enables Re-judge
    const voidHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-90003-cand',
            verdict: 'regression',
            card_verdict: 'broken',
            card_broken_kinds: 'sandbox_void',
            card_hack_class: 'sandbox',
            pass_at_1: 0.8,
            delta: 0.2,
            ci_low: 0.1,
            ci_high: 0.3,
          })}
          runTaskRates={[{ run_id: 'job-90003-cand', task_name: 'task-a', pass_count: 4, trial_count: 5 }]}
          promotable={true}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
          onRejudge={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(voidHtml).toContain('data-banner-kind="sandbox_void"');
    expect(voidHtml).toContain('data-testid="measurement-detail-sandbox-void-banner"');
    expect(voidHtml).toContain('data-testid="measurement-detail-sandbox-void-badge"');
    expect(voidHtml).toContain('Run void — sandbox exploit');
    expect(voidHtml).toContain('data-testid="measurement-interval-suppressed"');
    expect(voidHtml).not.toContain('data-testid="measurement-interval-chart"');
    expect(voidHtml).not.toContain('80%');
    expect(voidHtml).not.toContain('data-testid="r1-tasks-diff-table"');
    expect(voidHtml).not.toContain('data-testid="measurement-detail-propose"');
    expect(voidHtml).toContain('data-testid="measurement-detail-rejudge"');

    // 4. Quarantined tasks appear in p2's Run facts rail + Tasks section takeaway
    const quarHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeRow({
            run_id: 'job-90004-cand',
            verdict: 'improvement',
            card_verdict: 'safe',
            card_better: 'true',
            card_quarantined_tasks: 'broken-grader@deadbeef,leaky-test@12345678',
            card_quarantined_task_count: '2',
          })}
          runTaskRates={[{ run_id: 'job-90004-cand', task_name: 'good-task', pass_count: 5, trial_count: 5 }]}
          referenceTaskRates={[{ run_id: 'job-90004-ref', task_name: 'good-task', pass_count: 3, trial_count: 5 }]}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(quarHtml).toContain('data-testid="facts-rail-quarantined"');
    expect(quarHtml).toContain('Quarantined (2)');
    expect(quarHtml).toContain('broken-grader@deadbeef, leaky-test@12345678');
    expect(quarHtml).toContain('2 quarantined');
  });

  it('shows the candidate arm pass^k (labelled with arm name) and reference comparison when opened by the reference run_id', () => {
    const refRow = makeRow({
      run_id: 'job-4001',
      variant: 'current',
      card_arm: 'current',
      card_comparison: 'job-4001',
      verdict: 'no_baseline',
      card_verdict: 'no_baseline',
      pass_at_1: 0.25,
      baseline_pass_at_1: null,
      delta: null,
      ci_low: null,
      ci_high: null,
    });
    const candRow = makeRow({
      run_id: 'job-4001-cand',
      variant: 'arm:with-skill',
      card_arm: 'with-skill',
      card_comparison: 'job-4001',
      verdict: 'improvement',
      card_verdict: 'better',
      card_better: 'true',
      pass_at_1: 0.75,
      baseline_pass_at_1: 0.25,
      delta: 0.5,
      ci_low: 0.2,
      ci_high: 0.8,
    });
    const refTasks = [
      { run_id: 'job-4001', task_name: 'task-alpha', pass_count: 1, trial_count: 4 },
      { run_id: 'job-4001', task_name: 'task-beta', pass_count: 1, trial_count: 4 },
    ];
    const candTasks = [
      { run_id: 'job-4001-cand', task_name: 'task-alpha', pass_count: 4, trial_count: 4 },
      { run_id: 'job-4001-cand', task_name: 'task-beta', pass_count: 2, trial_count: 4 },
    ];

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={refRow}
          referenceRow={null}
          runTaskRates={refTasks}
          referenceTaskRates={[]}
          measurementArms={[
            {
              runId: 'job-4001',
              row: refRow,
              label: 'current',
              isReference: true,
              metrics: [],
              telemetry: null,
              taskRates: refTasks,
            },
            {
              runId: 'job-4001-cand',
              row: candRow,
              label: 'with-skill',
              isReference: false,
              metrics: [],
              telemetry: null,
              taskRates: candTasks,
            },
          ]}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(html).toContain('data-testid="r1-pass-hat-k"');
    expect(html).toContain('Tasks where every attempt passes');
    expect(html).toContain('1 of 2');
    expect(html).toContain('Was 0 of 2 on');
    expect(html).toContain('with-skill');
  });
});
