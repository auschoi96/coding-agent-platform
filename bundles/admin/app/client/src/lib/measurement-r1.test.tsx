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
  buildReliabilityIntegritySentence,
  buildWhatElseChangedSections,
  computePassHatK,
  computeTaskComparison,
  parseTaskMovementLabel,
  type ArmTelemetryRow,
  type RunTaskRateRow,
} from '@/lib/measurement-r1';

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
    expect(diffHtml).toContain('Compare traces');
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
});
