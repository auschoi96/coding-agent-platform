import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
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
}));

import { MeasurementDetailView, type MeasurementDetailRow } from './MeasurementDetailView';
import { combineGroupVerdicts } from '../../../shared/measurement-group';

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

describe('MeasurementDetailView (Kit §9.4 board-evals-measurement)', () => {
  it('renders Safe verdict chips, 95% interval range bar with safety margin tick, 3-stat strip, and single navy Propose action', () => {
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
    expect(html).toContain('coding_opus (candidate) on general.yaml');
    expect(html).toContain('Safe to ship. Not proven better.');
    expect(html).toContain('Not a proven gain');
    expect(html).toContain('data-testid="measurement-interval-chart"');
    expect(html).toContain('-7');
    expect(html).toContain('+15');
    expect(html).toContain('-10 margin');
    expect(html).toContain('Tasks run');
    expect(html).toContain('Valid trials');
    expect(html).toContain('pass@1 84%, +4 pts vs baseline');
    expect(html).toContain('The 95% interval spans -7 to +15 points, which includes zero.');
    expect(html).toContain('Excluded trials');
    expect(html).toContain('Measure again');
    expect(html).toContain('Propose this change');
    expect(html).toContain('metric.schema_ok');
    expect(html).not.toContain('·');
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
    expect(html).toContain('pass@1 56%, −4 pts vs baseline');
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
    expect(html).not.toContain('Propose this change');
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
    expect(html).not.toContain('Propose this change');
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
      run_id: i === 0 ? 'job-77' : 'job-77-arm',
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
});
