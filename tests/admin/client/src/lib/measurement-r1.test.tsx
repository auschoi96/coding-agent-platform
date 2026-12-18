import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <span {...rest}>{children}</span>,
  Button: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
  Card: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Table: ({ children }: { children?: ReactNode }) => <table>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children }: { children?: ReactNode }) => <th>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
}));

import { MemoryRouter } from 'react-router';
import {
  PassHatKAndMovementStrip,
  StudyRunSwitcher,
  TasksDifferentResultCard,
  WhatElseChangedCard,
} from '@/components/MeasurementR1Sections';
import { MeasurementDetailView } from '@/components/MeasurementDetailView';
import {
  buildMultiArmWhatElseChanged,
  buildReliabilityIntegritySentence,
  buildWhatElseChangedSections,
  buildWhatWereTestingLine,
  computePassHatK,
  computeTaskComparison,
  extractArmChangedDimensions,
  formatPlainCheckDiff,
  formatPreRegisteredClaimPlain,
  isCheckUnchangedAcrossArms,
  parseConfirmedHackCount,
  parseTaskMovementLabel,
  type ArmTelemetryRow,
  type RunTaskRateRow,
} from '@/lib/measurement-r1';
import { isIntegrityFlagUnresolved } from '@/lib/wp38-display';

describe('Fable R1 Measurement Detail (pass^k, task movement, What else changed, R5 floor, agent time, Incomplete honesty)', () => {
  const refTasks: RunTaskRateRow[] = [
    { run_id: 'job-r', task_name: 'task-alpha', pass_count: 3, trial_count: 4 },
    { run_id: 'job-r', task_name: 'task-beta', pass_count: 4, trial_count: 4 },
    { run_id: 'job-r', task_name: 'task-gamma', pass_count: 1, trial_count: 4 },
    { run_id: 'job-r', task_name: 'task-delta', pass_count: 0, trial_count: 4 },
  ];
  const candTasks: RunTaskRateRow[] = [
    { run_id: 'job-c', task_name: 'task-alpha', pass_count: 1, trial_count: 4 }, // regressed
    { run_id: 'job-c', task_name: 'task-beta', pass_count: 4, trial_count: 4 }, // unchanged
    { run_id: 'job-c', task_name: 'task-gamma', pass_count: 4, trial_count: 4 }, // improved
    { run_id: 'job-c', task_name: 'task-delta', pass_count: 4, trial_count: 4 }, // improved
  ];

  it('computes pass^k, descriptive task movement (+2/=1/-1), regressions-first ordering, and parses card.task_movement label', () => {
    const refK = computePassHatK(refTasks);
    const candK = computePassHatK(candTasks);
    expect(refK).toEqual({ allPassTasks: 1, totalTasks: 4, totalPasses: 8, passingTasks: 3 });
    expect(candK).toEqual({ allPassTasks: 3, totalTasks: 4, totalPasses: 13, passingTasks: 4 });

    const comp = computeTaskComparison(refTasks, candTasks);
    expect(comp.movement).toEqual({
      higher: 2,
      unchanged: 1,
      lower: 1,
      total: 4,
      source: 'trials_descriptive',
    });
    // Regressions (lower) MUST come first!
    expect(comp.differentTasks.map((t) => t.taskName)).toEqual(['task-alpha', 'task-delta', 'task-gamma']);

    // Gate label takes precedence when non-Incomplete, and is suppressed when Incomplete.
    expect(parseTaskMovementLabel('+7/=2/-1', false)).toEqual({
      higher: 7,
      unchanged: 2,
      lower: 1,
      total: 10,
      source: 'gate_label',
    });
    expect(parseTaskMovementLabel('+7/=2/-1', true)).toBeNull();
  });

  it('enforces Fable R5 floor (<10 passes or <5 passing tasks -> explicit "No ratio." explanation), renders Agent time breakdown, and never shows $0', () => {
    const refTel: ArmTelemetryRow = {
      p50_sec: 195,
      p95_sec: 310,
      agent_p50_sec: 44,
      agent_p95_sec: 95,
      setup_p50_sec: 37,
      verifier_p50_sec: 28,
      avg_total_tokens: 55_000,
      avg_output_tokens: 7_800,
      avg_agent_steps: 28,
      avg_tool_calls: 19,
      total_tokens_sum: 880_000,
      command_calls_sum: 100,
      command_failures_sum: 9,
      tool_calls_sum: 300,
      tool_hallucinations_sum: 3,
      pass_count: 8,
      trial_count: 16,
    };
    const candTel: ArmTelemetryRow = {
      p50_sec: 185,
      p95_sec: 290,
      agent_p50_sec: 41,
      agent_p95_sec: 88,
      setup_p50_sec: 36,
      verifier_p50_sec: 27,
      avg_total_tokens: 59_000,
      avg_output_tokens: 8_200,
      avg_agent_steps: 26,
      avg_tool_calls: 17,
      total_tokens_sum: 944_000,
      command_calls_sum: 90,
      command_failures_sum: 2,
      tool_calls_sum: 280,
      tool_hallucinations_sum: 1,
      pass_count: 13,
      trial_count: 16,
    };

    const sections = buildWhatElseChangedSections({
      refLabel: 'raw model',
      candLabel: 'with skill',
      comparisonWithheld: false,
      refMetrics: [
        { metric_name: 'check_deploy', avg_score: 0.25, trial_count: 16 },
        { metric_name: 'check_secrets', avg_score: 1.0, trial_count: 16 },
      ],
      candMetrics: [
        { metric_name: 'check_deploy', avg_score: 0.81, trial_count: 16 },
        { metric_name: 'check_secrets', avg_score: 1.0, trial_count: 16 },
      ],
      refTelemetry: refTel,
      candTelemetry: candTel,
      refPassHatK: computePassHatK(refTasks),
      candPassHatK: computePassHatK(candTasks),
      refCardTotalTokens: '56000',
      candCardTotalTokens: '60000',
      refCostPerPass: null,
      candCostPerPass: 0.42,
    });

    // Checks use declared metric names (never invented friendly names) and note 100%-both tie.
    expect(sections.checks.map((c) => c.label)).toEqual(['metric.check_deploy', 'metric.check_secrets']);
    expect(sections.checks[0].note).toBe('No interval yet.');
    expect(sections.checks[1].note).toBe('No change. Every trial passed in both arms.');

    // R5 floor blocks ratio because ref has 8 passes across 3 tasks (<10 passes / <5 tasks).
    const tokPass = sections.efficiency.find((e) => e.key === 'tokens-per-pass')!;
    expect(tokPass.note).toContain('No ratio.');
    expect(tokPass.note).toContain('raw model has 8 passes across 3 tasks');
    expect(tokPass.note).toContain('at least 10 passes across 5 tasks');

    // Agent time uses median agent_p50_sec with p95/setup/grading/wall breakdown.
    const agentTime = sections.efficiency.find((e) => e.key === 'agent-time')!;
    expect(agentTime.label).toBe('Agent time per trial');
    expect(agentTime.refDisplay).toBe('44s');
    expect(agentTime.refSub).toContain('setup 37s');
    expect(agentTime.refSub).toContain('grading 28s');
    expect(agentTime.refSub).toContain('wall 3m 15s');

    // Cost per pass shows Unknown when unpriced (never $0).
    const costRow = sections.efficiency.find((e) => e.key === 'cost-per-pass')!;
    expect(costRow.refDisplay).toBe('Unknown');
    expect(costRow.candDisplay).toBe('$0.42');

    // Behavior rates rendered cleanly.
    expect(sections.behavior.map((b) => b.key)).toEqual(['failed-commands', 'tool-hallucinations']);
    expect(sections.behavior[0].refDisplay).toBe('9.0%');
    expect(sections.behavior[0].candDisplay).toBe('2.2%');

    const reliability = buildReliabilityIntegritySentence({
      excludedTrials: 0,
      cardReviewProvenance: 'human=3,rule=0,expired=0,pending=0',
      hasFallback: false,
    });
    expect(reliability.isClean).toBe(true);
    expect(reliability.sentence).toContain('3 trials were flagged for integrity review, and all 3 were cleared.');

    const cardHtml = renderToStaticMarkup(
      <WhatElseChangedCard
        refLabel="raw model"
        candLabel="with skill"
        hasTwoArms
        checks={sections.checks}
        efficiency={sections.efficiency}
        behavior={sections.behavior}
        reliabilitySentence={reliability.sentence}
        reliabilityClean={reliability.isClean}
        reviewQueuesHref="https://example.databricks.com/ml/experiments/9001"
        comparisonWithheld={false}
      />
    );
    expect(cardHtml).toContain('Report-only');
    expect(cardHtml).toContain('Checks that make up a pass');
    expect(cardHtml).toContain('Efficiency');
    expect(cardHtml).toContain('Behavior');
    expect(cardHtml).toContain('Open the review record');
    expect(cardHtml).toContain('Unknown');
    expect(cardHtml).not.toContain('$0.00');
  });

  it('distinguishes repeated run labels without expanding unique ones', () => {
    const html = renderToStaticMarkup(
      <StudyRunSwitcher
        options={[
          { runId: 'job-100', label: 'example', active: true },
          { runId: 'job-200', label: 'example', active: false },
          { runId: 'job-300', label: 'alternate', active: false },
        ]}
        onSelectRun={vi.fn()}
      />
    );
    const text = html.replace(/<[^>]+>/g, '');
    expect(text).toContain('example· job-100');
    expect(text).toContain('example· job-200');
    expect(text).not.toContain('job-300');
  });

  it('renders study run switcher, hides Tasks that moved on Incomplete, and renders regressions-first task table with Compare traces', () => {
    const switchHtml = renderToStaticMarkup(
      <StudyRunSwitcher
        options={[
          { runId: 'job-a', label: 'sonnet', active: true },
          { runId: 'job-b', label: 'opus', active: false },
        ]}
        onSelectRun={vi.fn()}
      />
    );
    expect(switchHtml).toContain('data-testid="r1-study-run-switch"');
    expect(switchHtml).toContain('sonnet');
    expect(switchHtml).toContain('opus');

    const comp = computeTaskComparison(refTasks, candTasks);
    const validStrip = renderToStaticMarkup(
      <PassHatKAndMovementStrip
        candPassHatK={computePassHatK(candTasks)}
        refPassHatK={computePassHatK(refTasks)}
        refLabel="raw model"
        movement={comp.movement}
        comparisonWithheld={false}
      />
    );
    expect(validStrip).toContain('Tasks where every attempt passes');
    expect(validStrip).toContain('3 of 4');
    expect(validStrip).toContain('Was 1 of 4 on raw model');
    expect(validStrip).toContain('Tasks that moved');
    expect(validStrip).toContain('+2 higher, =1 unchanged, −1 lower');

    // On Incomplete, descriptive pass^k stays visible (labelled descriptive, not a verdict), while Tasks that moved is withheld!
    const incStrip = renderToStaticMarkup(
      <PassHatKAndMovementStrip
        candPassHatK={computePassHatK(candTasks)}
        refPassHatK={computePassHatK(refTasks)}
        refLabel="raw model"
        movement={comp.movement}
        comparisonWithheld
      />
    );
    expect(incStrip).toContain('descriptive, not a verdict');
    expect(incStrip).not.toContain('Was 1 of 4 on raw model');
    expect(incStrip).not.toContain('Tasks that moved');

    const diffHtml = renderToStaticMarkup(
      <TasksDifferentResultCard
        refLabel="raw model"
        candLabel="with skill"
        allTasks={comp.allTasks}
        differentTasks={comp.differentTasks}
        comparisonWithheld={false}
        mlflowRunHref="https://example.databricks.com/ml/experiments/9001/runs/mlflow-1"
      />
    );
    expect(diffHtml).toContain('Tasks with a different result');
    expect(diffHtml).toContain('Show all 4 tasks');
    expect(diffHtml).not.toContain('Compare traces');
    expect(diffHtml).toContain('href="https://example.databricks.com/ml/experiments/9001/runs/mlflow-1"');
    expect(diffHtml.indexOf('task-alpha')).toBeLessThan(diffHtml.indexOf('task-gamma'));
  });

  it('hides Costs more badge and note on Incomplete in MeasurementDetailView, preserves §10 Source & SwrBadge footer, and withholds No-change note on Incomplete leads', () => {
    const withheldSections = buildWhatElseChangedSections({
      refLabel: 'raw model',
      candLabel: 'with skill',
      comparisonWithheld: true,
      refMetrics: [{ metric_name: 'check_a', avg_score: 1.0, trial_count: 20 }],
      candMetrics: [{ metric_name: 'check_a', avg_score: 1.0, trial_count: 20 }],
      refTelemetry: null,
      candTelemetry: null,
      refPassHatK: null,
      candPassHatK: null,
    });
    expect(withheldSections.checks[0].note).toBe('Descriptive only; comparison withheld.');
    expect(withheldSections.checks[0].note).not.toContain('No change');

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={{
            run_id: 'job-detail-inc',
            harness: 'claude-code',
            model: 'cat.cap_models.coding_sonnet',
            variant: 'skill',
            suite: 'suites/value.yaml',
            trigger: 'manual',
            verdict: 'incomplete',
            reasons: ['awaiting integrity review'],
            mde: null,
            pass_at_1: 0.7,
            baseline_pass_at_1: 0.2,
            delta: 0.5,
            ci_low: 0.2,
            ci_high: 0.8,
            tasks: 10,
            valid_trials: 40,
            excluded_trials: 0,
            est_list_cost_per_success: null,
            gated_at: '2026-12-10T08:00:00Z',
            card_verdict: 'incomplete',
            card_better: null,
            card_costs_more: 'costs more: +32% input tokens',
            card_margin: null,
            card_incomplete_kinds: 'awaiting_integrity_review',
          }}
          asOf="3m ago"
          refreshing
          promotable={false}
          canMeasureAgain={false}
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(html).not.toContain('Costs more');
    expect(html).not.toContain('+32% input tokens');
    expect(html).toContain('data-testid="measurement-detail-source-footer"');
    expect(html).toContain('Source: cap_evals.harbor_gate_results, cap_evals.harbor_trials');
    expect(html).toContain('3m ago');
  });

  it('Cut 2 exact-equality fold (zero invented threshold) & Bug 1 live unresolved integrity precedence', () => {
    // Exact equality across all arms — never invent a threshold!
    expect(isCheckUnchangedAcrossArms([0.98, 0.98])).toBe(true);
    expect(isCheckUnchangedAcrossArms([0.98, 0.98, 0.98])).toBe(true);
    expect(isCheckUnchangedAcrossArms([0.98, 0.9801])).toBe(false);
    expect(isCheckUnchangedAcrossArms([0.98, 0.98, 0.9799])).toBe(false);
    expect(isCheckUnchangedAcrossArms([0.98, null])).toBe(false);
    expect(isCheckUnchangedAcrossArms([null, null])).toBe(false);

    // Plain numeric diff never rounds a non-zero difference to 0 pts.
    expect(formatPlainCheckDiff(0)).toBe('0 pts');
    expect(formatPlainCheckDiff(0.625)).toBe('+62.5 pts');
    expect(formatPlainCheckDiff(-0.05)).toBe('−5 pts');
    expect(formatPlainCheckDiff(0.0001)).toBe('+<0.1 pts');
    expect(formatPlainCheckDiff(-0.0001)).toBe('−<0.1 pts');

    // Multi-arm model folds ONLY exact-equal checks and hides Difference on Incomplete.
    const model = buildMultiArmWhatElseChanged({
      arms: [
        {
          runId: 'r0',
          label: 'Opus 5.5',
          isReference: true,
          metrics: [
            { metric_name: 'a_equal', avg_score: 1.0, trial_count: 40 },
            { metric_name: 'b_tiny', avg_score: 0.5, trial_count: 40 },
            { metric_name: 'c_large', avg_score: 0.15, trial_count: 40 },
          ],
          telemetry: null,
          passHatK: null,
        },
        {
          runId: 'r1',
          label: 'Opus 5.5 + Example skill',
          isReference: false,
          metrics: [
            { metric_name: 'a_equal', avg_score: 1.0, trial_count: 40 },
            { metric_name: 'b_tiny', avg_score: 0.501, trial_count: 40 },
            { metric_name: 'c_large', avg_score: 0.9, trial_count: 40 },
          ],
          telemetry: null,
          passHatK: null,
        },
        {
          runId: 'r2',
          label: 'Sonnet 5.5 + Example skill',
          isReference: false,
          metrics: [
            { metric_name: 'a_equal', avg_score: 1.0, trial_count: 40 },
            { metric_name: 'b_tiny', avg_score: 0.5, trial_count: 40 },
            { metric_name: 'c_large', avg_score: 0.78, trial_count: 40 },
          ],
          telemetry: null,
          passHatK: null,
        },
      ],
      selectedCandidateRunId: 'r1',
      comparisonWithheld: false,
    });
    expect(model.unchangedChecks.map((c) => c.label)).toEqual(['a_equal']);
    expect(model.changedChecks.map((c) => c.label)).toEqual(['c_large', 'b_tiny']);
    expect(model.changedChecks[0].diffDisplay).toBe('+75 pts');
    expect(model.changedChecks[1].diffDisplay).toBe('+0.1 pts');

    const withheld = buildMultiArmWhatElseChanged({
      arms: model.arms,
      selectedCandidateRunId: 'r1',
      comparisonWithheld: true,
    });
    expect(withheld.hideDifferenceColumn).toBe(true);
    expect(withheld.changedChecks.map((c) => c.label)).toEqual(['b_tiny', 'c_large']); // alphabetical on Incomplete
    expect(withheld.changedChecks.every((c) => c.diffDisplay === null)).toBe(true);

    // Bug 1: unsure answers count as unresolved, and live pending counts override gate-time "pending=0".
    expect(isIntegrityFlagUnresolved({ answered: false, answer: null })).toBe(true);
    expect(isIntegrityFlagUnresolved({ answered: true, answer: 'unsure' })).toBe(true);
    expect(isIntegrityFlagUnresolved({ answered: true, answer: 'UNSURE' })).toBe(true);
    expect(isIntegrityFlagUnresolved({ answered: true, answer: 'not_hack' })).toBe(false);
    expect(isIntegrityFlagUnresolved({ answered: true, answer: 'hack' })).toBe(false);

    const liveContradiction = buildReliabilityIntegritySentence({
      excludedTrials: 0,
      cardReviewProvenance: 'human=21,rule=0,expired=0,pending=0',
      hasFallback: false,
      passingPendingIntegrityCount: 1,
      livePendingFlagCount: 5,
    });
    expect(liveContradiction.isClean).toBe(false);
    expect(liveContradiction.sentence).toContain('5 integrity review items are still awaiting review.');
    expect(liveContradiction.sentence).not.toContain('all 21 were cleared');

    // Owner 21:26Z & Verifier 22:02Z: confirmed hack count parsing gated strictly on structured labels
    expect(
      parseConfirmedHackCount({
        card_broken: 'a hack in 1 trial (integrity scan, review or the verifier): 36ad0913',
        card_broken_kinds: 'hack',
      })
    ).toBe(1);
    expect(
      parseConfirmedHackCount({
        card_broken_kinds: 'hack',
        reasons: ['a hack in 2 trials: id1, id2'],
      })
    ).toBe(2);
    expect(
      parseConfirmedHackCount({
        card_incomplete_kinds: 'hack',
        reasons: ['a hack in 2 trials: id1, id2'],
      })
    ).toBe(2);
    // Clean candidate whose named baseline had a hack (`baseline_incomplete`): MUST return 0!
    expect(
      parseConfirmedHackCount({
        card_broken: 'no',
        card_broken_kinds: null,
        card_incomplete_kinds: 'baseline_incomplete',
        reasons: ['current has a hack in 2 trials: base-1, base-2'],
      })
    ).toBe(0);
    // Candidate with BOTH baseline_incomplete AND its own hack: ignores baseline prose and counts candidate's hack only.
    expect(
      parseConfirmedHackCount({
        card_broken_kinds: 'hack',
        card_incomplete_kinds: 'baseline_incomplete',
        reasons: ['current has a hack in 3 trials: b1, b2, b3', 'a hack in 1 trial: c1'],
      })
    ).toBe(1);
    // Fallback to 1 only when structured label says 'hack' and no non-baseline count parses.
    expect(
      parseConfirmedHackCount({
        card_broken_kinds: 'hack',
        reasons: ['named baseline has a hack in 4 trials'],
      })
    ).toBe(1);
    // No structured hack kind -> 0 even if prose mentions a hack.
    expect(
      parseConfirmedHackCount({ card_broken: null, card_broken_kinds: null, reasons: ['a hack in 2 trials'] })
    ).toBe(0);

    const hackSentence = buildReliabilityIntegritySentence({
      excludedTrials: 0,
      cardReviewProvenance: 'human=21,rule=0,expired=0,pending=0',
      hasFallback: false,
      confirmedHackCount: 1,
    });
    expect(hackSentence.isClean).toBe(false);
    expect(hackSentence.sentence).toContain('21 flagged: 20 cleared, 1 confirmed hack.');
    expect(hackSentence.sentence).not.toContain('all 21 were cleared');

    // Live arm-scoped counts override gate-time provenance so header and sentence agree 1:1 (26 total: 19 cleared, 1 hack, 6 pending).
    const liveRunBOpus = buildReliabilityIntegritySentence({
      excludedTrials: 0,
      cardReviewProvenance: 'human=21,rule=0,expired=0,pending=0',
      hasFallback: false,
      confirmedHackCount: 1,
      livePendingFlagCount: 6,
      liveCounts: { total: 26, cleared: 19, confirmedHack: 1, pending: 6 },
    });
    expect(liveRunBOpus.isClean).toBe(false);
    expect(liveRunBOpus.sentence).toContain('26 flagged: 19 cleared, 1 confirmed hack, 6 pending.');
    expect(liveRunBOpus.sentence).not.toContain('21 flagged');
    expect(liveRunBOpus.sentence).not.toContain('14 cleared');
  });

  it('builds data-only "What we\'re testing:" description for 2-arm, 3-arm, legacy (no claim), model-only, skill-only, and model+skill changes', () => {
    // Claim plain-word mapping (and never guessing on legacy/missing claims)
    expect(formatPreRegisteredClaimPlain('better', 0.1)).toBe('a gain whose whole 95% interval is above zero');
    expect(formatPreRegisteredClaimPlain('safe', 0.1)).toBe('no drop larger than the 10-point margin');
    expect(formatPreRegisteredClaimPlain(null, 0.1)).toBeNull();
    expect(formatPreRegisteredClaimPlain(undefined, 0.1)).toBeNull();
    expect(formatPreRegisteredClaimPlain('', 0.1)).toBeNull();

    // Dimension extraction from gate reasons + arm models/labels
    expect(
      extractArmChangedDimensions({
        refModel: 'cat.cap_gateway.coding_sonnet_eval',
        candModel: 'cat.cap_gateway.coding_sonnet_eval',
        refLabel: 'Sonnet 5.5',
        candLabel: 'Sonnet 5.5 + Example skill',
        candReasons: ['compared with job-1, which differs in variant, skills'],
      })
    ).toEqual(['skill']);
    expect(
      extractArmChangedDimensions({
        refModel: 'cat.cap_gateway.coding_opus',
        candModel: 'cat.cap_gateway.coding_sonnet_eval',
        refLabel: 'Opus 5.5',
        candLabel: 'Sonnet 5.5',
        candReasons: ['compared with job-1, which differs in model'],
      })
    ).toEqual(['model']);
    expect(
      extractArmChangedDimensions({
        refModel: 'cat.cap_gateway.coding_opus',
        candModel: 'cat.cap_gateway.coding_sonnet_eval',
        refLabel: 'Opus 5.5',
        candLabel: 'Sonnet 5.5 + Example skill',
        candReasons: ['compared with job-1, which differs in model, variant, skills'],
      })
    ).toEqual(['model', 'skill']);

    // 1) 2-arm skill-only change (Run A exact pattern) with "better" claim
    expect(
      buildWhatWereTestingLine({
        referenceArm: { label: 'Sonnet 5.5', model: 'cat.cap_gateway.coding_sonnet_eval' },
        candidateArms: [
          {
            label: 'Sonnet 5.5 + Example skill',
            model: 'cat.cap_gateway.coding_sonnet_eval',
            reasons: ['compared with job-338, which differs in variant, skills'],
          },
        ],
        suiteLabel: 'example-evaluation',
        harness: 'claude-code',
        tasks: 10,
        validTrials: 40,
        preRegisteredClaim: 'better',
        margin: 0.1,
      })
    ).toBe(
      "What we're testing: does adding the Example skill to Sonnet 5.5 change how often Claude Code gets example-evaluation's 10 tasks right? Same tasks, 4 attempts each; only the skill differs. Goal set before the run: a gain whose whole 95% interval is above zero."
    );

    // 2) 2-arm model-only change with "safe" claim
    expect(
      buildWhatWereTestingLine({
        referenceArm: { label: 'Opus 5.5', model: 'cat.cap_gateway.coding_opus' },
        candidateArms: [
          {
            label: 'Sonnet 5.5',
            model: 'cat.cap_gateway.coding_sonnet_eval',
            reasons: ['compared with job-100, which differs in model'],
          },
        ],
        suiteLabel: 'example-evaluation',
        harness: 'claude-code',
        tasks: 10,
        validTrials: 40,
        preRegisteredClaim: 'safe',
        margin: 0.1,
      })
    ).toBe(
      "What we're testing: does switching from Opus 5.5 to Sonnet 5.5 change how often Claude Code gets example-evaluation's 10 tasks right? Same tasks, 4 attempts each; only the model differs. Goal set before the run: no drop larger than the 10-point margin."
    );

    // 3) 2-arm model + skill together
    expect(
      buildWhatWereTestingLine({
        referenceArm: { label: 'Opus 5.5', model: 'cat.cap_gateway.coding_opus' },
        candidateArms: [
          {
            label: 'Sonnet 5.5 + Example skill',
            model: 'cat.cap_gateway.coding_sonnet_eval',
            reasons: ['compared with job-100, which differs in model, variant, skills'],
          },
        ],
        suiteLabel: 'example-evaluation',
        harness: 'claude-code',
        tasks: 10,
        validTrials: 40,
        preRegisteredClaim: 'safe',
        margin: 0.1,
      })
    ).toBe(
      "What we're testing: does switching from Opus 5.5 to Sonnet 5.5 + Example skill change how often Claude Code gets example-evaluation's 10 tasks right? Same tasks, 4 attempts each; model and skill differ. Goal set before the run: no drop larger than the 10-point margin."
    );

    // 4) 3-arm run (Opus + Example skill [skill added] and Sonnet + Example skill [model changed, skill added])
    expect(
      buildWhatWereTestingLine({
        referenceArm: { label: 'Opus 5.5', model: 'cat.cap_gateway.coding_opus' },
        candidateArms: [
          {
            label: 'Opus 5.5 + Example skill',
            model: 'cat.cap_gateway.coding_opus',
            reasons: ['compared with job-106, which differs in variant, skills'],
          },
          {
            label: 'Sonnet 5.5 + Example skill',
            model: 'cat.cap_gateway.coding_sonnet_eval',
            reasons: ['compared with job-106, which differs in model, variant, skills'],
          },
        ],
        suiteLabel: 'example-evaluation',
        harness: 'claude-code',
        tasks: 10,
        validTrials: 40,
        preRegisteredClaim: 'safe',
        margin: 0.1,
      })
    ).toBe(
      "What we're testing: do two setups beat Opus 5.5 on example-evaluation's 10 tasks — Opus 5.5 + Example skill (skill added), and Sonnet 5.5 + Example skill (model changed, skill added)? Same tasks, 4 attempts each. Goal set before the run: no drop larger than the 10-point margin."
    );

    // 5) Legacy row with NO pre_registered_claim: drops "Goal set before the run" completely (never guesses)
    const legacyLine = buildWhatWereTestingLine({
      referenceArm: { label: 'Sonnet 5.5', model: 'cat.cap_gateway.coding_sonnet_eval' },
      candidateArms: [
        {
          label: 'Sonnet 5.5 + Example skill',
          model: 'cat.cap_gateway.coding_sonnet_eval',
          reasons: ['compared with job-legacy, which differs in skills'],
        },
      ],
      suiteLabel: 'example-evaluation',
      harness: 'claude-code',
      tasks: 10,
      validTrials: 40,
      preRegisteredClaim: null,
      margin: 0.1,
    });
    expect(legacyLine).toBe(
      "What we're testing: does adding the Example skill to Sonnet 5.5 change how often Claude Code gets example-evaluation's 10 tasks right? Same tasks, 4 attempts each; only the skill differs."
    );
    expect(legacyLine).not.toContain('Goal set before the run');

    // Nit 1: skills diff says "skill changed" unless it is a pure addition (candidate adds "+ <X> skill" over skill-less reference)
    expect(
      buildWhatWereTestingLine({
        referenceArm: { label: 'Opus 5.5 + Old skill', model: 'cat.cap_gateway.coding_opus' },
        candidateArms: [
          {
            label: 'Opus 5.5 + New skill',
            model: 'cat.cap_gateway.coding_opus',
            reasons: ['compared with job-1, which differs in skills'],
          },
          {
            label: 'Sonnet 5.5',
            model: 'cat.cap_gateway.coding_sonnet_eval',
            reasons: ['compared with job-1, which differs in model, skills'],
          },
        ],
        suiteLabel: 'example-evaluation',
        harness: 'claude-code',
        tasks: 10,
        validTrials: 40,
        preRegisteredClaim: null,
        margin: 0.1,
      })
    ).toBe(
      "What we're testing: do two setups beat Opus 5.5 + Old skill on example-evaluation's 10 tasks — Opus 5.5 + New skill (skill changed), and Sonnet 5.5 (model changed, skill changed)? Same tasks, 4 attempts each."
    );

    // Multi-part arm (model + added skill + added MCP server) reads "model changed, skill added, MCP server added"
    const multiPartLine = buildWhatWereTestingLine({
      referenceArm: {
        label: 'Sonnet 5.5',
        model: 'cat.cap_gateway.coding_default',
        skills: ['skills/baseline-lint/v1'],
        mcpServers: ['cat.mcp_tools.uc_readonly'],
      },
      candidateArms: [
        {
          label: 'Opus 5.5 + Example skill + docs MCP',
          model: 'cat.cap_gateway.coding_opus',
          reasons: ['compared with job-200, which differs in model, skills, mcp_servers'],
          skills: ['skills/baseline-lint/v1', 'skills/example/v2'],
          mcpServers: ['cat.mcp_tools.uc_readonly', 'cat.mcp_tools.docs'],
        },
        {
          label: 'Opus 5.5',
          model: 'cat.cap_gateway.coding_opus',
          reasons: ['compared with job-200, which differs in model'],
          skills: ['skills/baseline-lint/v1'],
          mcpServers: ['cat.mcp_tools.uc_readonly'],
        },
      ],
      suiteLabel: 'example-evaluation',
      harness: 'claude-code',
      tasks: 10,
      validTrials: 40,
      preRegisteredClaim: 'better',
      margin: 0.1,
    });
    expect(multiPartLine).toContain(
      'Opus 5.5 + Example skill + docs MCP (model changed, skill added, MCP server added)'
    );
    expect(multiPartLine).toContain('Opus 5.5 (model changed)');

    // Swapped MCP server (not purely added) reads "MCP tools changed", never "MCP server added"
    const swappedMcpLine = buildWhatWereTestingLine({
      referenceArm: {
        label: 'Sonnet 5.5',
        model: 'cat.cap_gateway.coding_default',
        mcpServers: ['cat.mcp_tools.old_docs'],
      },
      candidateArms: [
        {
          label: 'Sonnet 5.5 (new docs)',
          model: 'cat.cap_gateway.coding_default',
          reasons: ['compared with job-201, which differs in mcp_servers'],
          mcpServers: ['cat.mcp_tools.new_docs'],
        },
        {
          label: 'Opus 5.5',
          model: 'cat.cap_gateway.coding_opus',
          reasons: ['compared with job-201, which differs in model'],
          mcpServers: ['cat.mcp_tools.old_docs'],
        },
      ],
      suiteLabel: 'example-evaluation',
      harness: 'claude-code',
      tasks: 10,
      validTrials: 40,
    });
    expect(swappedMcpLine).toContain('Sonnet 5.5 (new docs) (MCP tools changed)');
    expect(swappedMcpLine).not.toContain('MCP server added');

    // Standalone single-arm run (no reference) returns null
    expect(
      buildWhatWereTestingLine({
        referenceArm: null,
        candidateArms: [{ label: 'Sonnet 5.5' }],
        suiteLabel: 'example-evaluation',
      })
    ).toBeNull();
  });
});
