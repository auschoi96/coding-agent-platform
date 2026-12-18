import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <span {...rest}>{children}</span>,
  Button: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
  Card: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <h3 {...rest}>{children}</h3>,
  Empty: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Skeleton: () => <div />,
  Table: ({ children }: { children?: ReactNode }) => <table>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children }: { children?: ReactNode }) => <th>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
  Tooltip: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TooltipContent: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

import { AllMeasurementsList, DifferenceAxisBar, LatestStudyCard } from '@/components/EvalsStudyView';
import {
  buildEvalStudies,
  filterEvalStudies,
  formatArmTrialCount,
  formatBehaviorHackBannerText,
  formatPassingPendingIntegrityNote,
  isArmDescriptiveFactsSuppressed,
  isComparisonWithheld,
  isSandboxVoidRow,
  meetsPerSuccessRatioFloor,
  parseBehaviorHackCount,
  parseQuarantinedTasksLabel,
  type GateRowLike,
} from '@/lib/evals-study';

function makeGateRow(overrides: Partial<GateRowLike> = {}): GateRowLike {
  return {
    run_id: 'job-1001',
    gated_at: '2026-12-10T08:00:00Z',
    harness: 'claude-code',
    model: 'cat.cap_models.coding_sonnet',
    suite: 'suites/value.yaml',
    variant: 'with-skill',
    trigger: 'manual',
    pass_at_1: 0.72,
    delta: 0.42,
    ci_low: 0.2,
    ci_high: 0.64,
    mde: 0.18,
    tasks: 10,
    valid_trials: 40,
    excluded_trials: 0,
    verdict: 'improvement',
    card_verdict: 'safe',
    card_better: 'true',
    card_incomplete_kinds: null,
    card_mcp_replay: null,
    card_comparison: null,
    card_arm: null,
    reasons: [],
    ...overrides,
  };
}

describe('Kit §9.4 Evals studies, 5-case headline, Austin R3 descriptive facts & passing-pending integrity', () => {
  it('keeps both candidates when current is off the loaded page', () => {
    const [study] = buildEvalStudies(
      ['beta', 'alpha'].map((arm) =>
        makeGateRow({ run_id: `job-700-${arm}`, card_comparison: 'job-700', card_arm: arm })
      )
    );
    expect(study.measurements).toHaveLength(1);
    const [measurement] = study.measurements;
    expect(measurement.arms.filter((arm) => arm.isReference)).toEqual([]);
    expect(measurement.comparisons.map((arm) => arm.row.run_id).sort()).toEqual(['job-700-alpha', 'job-700-beta']);
    expect(study.comparisons.map((c) => c.label).sort()).toEqual(['alpha vs current', 'beta vs current']);
    expect(study.title).toContain('current unavailable');
  });

  it('computes all 5 Latest study headline cases without pooling estimates across runs', () => {
    // 1. Mixed study (1 valid Better + 1 Incomplete) -> "1 of 2 runs has a result"
    const mixedRows: GateRowLike[] = [
      makeGateRow({
        run_id: 'job-200-ref',
        card_comparison: 'cmp-a',
        card_arm: 'current',
        variant: 'raw',
        pass_at_1: 0.2,
        verdict: 'no_baseline',
        card_verdict: 'incomplete',
      }),
      makeGateRow({
        run_id: 'job-200-cand',
        card_comparison: 'cmp-a',
        card_arm: 'candidate',
        variant: 'skill',
        pass_at_1: 0.7,
        delta: 0.5,
        ci_low: 0.28,
        ci_high: 0.72,
        verdict: 'improvement',
        card_verdict: 'safe',
        card_better: 'true',
      }),
      makeGateRow({
        run_id: 'job-201-ref',
        card_comparison: 'cmp-b',
        card_arm: 'current',
        variant: 'raw',
        pass_at_1: 0.25,
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'awaiting_integrity_review',
      }),
      makeGateRow({
        run_id: 'job-201-cand',
        card_comparison: 'cmp-b',
        card_arm: 'candidate',
        variant: 'skill',
        pass_at_1: 0.68,
        delta: null,
        ci_low: null,
        ci_high: null,
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'awaiting_integrity_review',
      }),
    ];
    const mixedStudies = buildEvalStudies(mixedRows);
    expect(mixedStudies).toHaveLength(1);
    expect(mixedStudies[0].headline).toBe('1 of 2 runs has a result');

    // 2. Both valid, same verdict -> "Both runs: Better"
    const bothBetter = buildEvalStudies([
      makeGateRow({ run_id: 'job-300', card_comparison: 'cmp-1', card_arm: 'current', variant: 'raw' }),
      makeGateRow({
        run_id: 'job-301',
        card_comparison: 'cmp-1',
        card_arm: 'candidate',
        variant: 'skill',
        card_verdict: 'safe',
        card_better: 'true',
      }),
      makeGateRow({ run_id: 'job-302', card_comparison: 'cmp-2', card_arm: 'current', variant: 'raw' }),
      makeGateRow({
        run_id: 'job-303',
        card_comparison: 'cmp-2',
        card_arm: 'candidate',
        variant: 'skill',
        card_verdict: 'safe',
        card_better: 'true',
      }),
    ]);
    expect(bothBetter[0].headline).toBe('Both runs: Better');

    // 3. Both valid, different verdicts -> "Runs disagree: 1 Better, 1 Inconclusive"
    const disagree = buildEvalStudies([
      makeGateRow({ run_id: 'job-400', card_comparison: 'cmp-1', card_arm: 'current', variant: 'raw' }),
      makeGateRow({
        run_id: 'job-401',
        card_comparison: 'cmp-1',
        card_arm: 'candidate',
        variant: 'skill',
        card_verdict: 'safe',
        card_better: 'true',
      }),
      makeGateRow({ run_id: 'job-402', card_comparison: 'cmp-2', card_arm: 'current', variant: 'raw' }),
      makeGateRow({
        run_id: 'job-403',
        card_comparison: 'cmp-2',
        card_arm: 'candidate',
        variant: 'skill',
        verdict: 'no_detectable_change',
        card_verdict: 'inconclusive',
        card_better: 'false',
      }),
    ]);
    expect(disagree[0].headline).toBe('Runs disagree: 1 Better, 1 Inconclusive');

    // 4. Multiple runs, none with a result -> "No result yet"
    const noneValid = buildEvalStudies([
      makeGateRow({ run_id: 'job-500', card_comparison: 'cmp-1', card_arm: 'current', variant: 'raw' }),
      makeGateRow({
        run_id: 'job-501',
        card_comparison: 'cmp-1',
        card_arm: 'candidate',
        variant: 'skill',
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'trial_gap',
      }),
      makeGateRow({ run_id: 'job-502', card_comparison: 'cmp-2', card_arm: 'current', variant: 'raw' }),
      makeGateRow({
        run_id: 'job-503',
        card_comparison: 'cmp-2',
        card_arm: 'candidate',
        variant: 'skill',
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'awaiting_integrity_review',
      }),
    ]);
    expect(noneValid[0].headline).toBe('No result yet');

    // 5. Single valid comparison -> verdict sentence itself
    const single = buildEvalStudies([makeGateRow({ run_id: 'job-600', card_verdict: 'safe', card_better: 'true' })]);
    expect(single[0].headline).toBe('Measured better than baseline.');
  });

  it('Austin R3 (08:59Z): keeps arm pass rates visible on Incomplete arms labelled descriptive, withholds comparison claims, and shows passing-trials awaiting integrity review note', () => {
    const incRow = makeGateRow({
      run_id: 'job-701-cand',
      card_comparison: 'cmp-inc',
      card_arm: 'candidate',
      variant: 'skill',
      pass_at_1: 0.65,
      delta: 0.45,
      ci_low: 0.2,
      ci_high: 0.7,
      valid_trials: 40,
      excluded_trials: 2,
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'awaiting_integrity_review',
      card_review_provenance: 'human=0,rule=0,expired=0,pending=3',
    });
    const refRow = makeGateRow({
      run_id: 'job-701-ref',
      card_comparison: 'cmp-inc',
      card_arm: 'current',
      variant: 'raw',
      pass_at_1: 0.2,
      delta: null,
      ci_low: null,
      ci_high: null,
      valid_trials: 40,
      excluded_trials: 0,
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'baseline_incomplete',
    });

    expect(isComparisonWithheld(incRow, 'incomplete')).toBe(true);
    expect(isArmDescriptiveFactsSuppressed(incRow)).toBe(false);

    // Untrusted MCP replay still suppresses descriptive arm facts per §10.
    expect(
      isArmDescriptiveFactsSuppressed(
        makeGateRow({
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_incomplete_kinds: 'mcp_replay_divergent',
        })
      )
    ).toBe(true);

    const passingPendingByRun = new Map<string, number>([['job-701-cand', 3]]);
    const metricsByRun = new Map([
      [
        'job-701-ref',
        [
          { metric_name: 'check_a', avg_score: 0.1, trial_count: 40 },
          { metric_name: 'check_b', avg_score: 1.0, trial_count: 40 },
        ],
      ],
      [
        'job-701-cand',
        [
          { metric_name: 'check_a', avg_score: 0.85, trial_count: 40 },
          { metric_name: 'check_b', avg_score: 1.0, trial_count: 40 },
        ],
      ],
    ]);
    const studies = buildEvalStudies([refRow, incRow], { metricsByRun, passingPendingByRun });

    const html = renderToStaticMarkup(
      <AllMeasurementsList
        studies={studies}
        totalRunCount={2}
        filter="all"
        onFilterChange={vi.fn()}
        reviewQueuesHref="https://example.databricks.com/ml/experiments/9001"
        resolveMlflowRunHref={() => undefined}
        metricsByRun={metricsByRun}
        onOpenRun={vi.fn()}
        onOpenChecks={vi.fn()}
        onPromoteRun={vi.fn()}
        isPromotable={() => false}
      />
    );

    // Arm pass rate stays visible even though the arm is Incomplete!
    expect(html).toContain('65%');
    expect(html).toContain('of 42 trials, 2 excluded');
    expect(html).toContain('descriptive, not a verdict');
    // Austin's narrow owner rule #3: passing trials awaiting integrity review shown beside pass rate!
    expect(html).toContain('data-testid="arm-passing-pending-integrity-job-701-cand"');
    expect(html).toContain('includes 3 passing trials awaiting integrity review');
    // Comparison claim (delta/interval) is withheld!
    expect(html).toContain('No estimate');
    expect(html).not.toContain('+45 pts');
    expect(html).not.toContain('data-testid="arm-axis-job-701-cand"');
    // Neutral clock chip on Incomplete!
    expect(html).toContain('data-testid="status-badge-clock"');
    // Checks footer summary (withholds "differ between the arms" on Incomplete comparison per Austin R3)!
    expect(html).toContain('2 checks, report-only.');
    expect(html).not.toContain('differs between the arms');
    expect(html).toContain('Show the checks');
  });

  it('hoists shared baseline_incomplete reason once on measurement and filters All / Has a result / Incomplete', () => {
    const sharedRows = [
      makeGateRow({
        run_id: 'job-801-ref',
        card_comparison: 'cmp-shared',
        card_arm: 'current',
        variant: 'raw',
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'baseline_incomplete',
      }),
      makeGateRow({
        run_id: 'job-801-cand',
        card_comparison: 'cmp-shared',
        card_arm: 'candidate',
        variant: 'skill',
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'baseline_incomplete',
      }),
      makeGateRow({
        run_id: 'job-802-solo',
        suite: 'suites/other.yaml',
        verdict: 'improvement',
        card_verdict: 'safe',
        card_better: 'true',
      }),
    ];
    const studies = buildEvalStudies(sharedRows);
    const sharedStudy = studies.find((s) => s.measurements.some((m) => m.id === 'cmp-shared'))!;
    expect(sharedStudy.measurements[0].sharedIncompleteReason?.kind).toBe('baseline_incomplete');

    expect(
      filterEvalStudies(studies, 'has_result')
        .flatMap((s) => s.measurements)
        .map((m) => m.id)
    ).toEqual(['job-802-solo']);
    expect(
      filterEvalStudies(studies, 'incomplete')
        .flatMap((s) => s.measurements)
        .map((m) => m.id)
    ).toEqual(['cmp-shared']);

    const html = renderToStaticMarkup(
      <AllMeasurementsList
        studies={[sharedStudy]}
        totalRunCount={2}
        filter="all"
        onFilterChange={vi.fn()}
        resolveMlflowRunHref={() => undefined}
        metricsByRun={new Map()}
        onOpenRun={vi.fn()}
        onOpenChecks={vi.fn()}
        onPromoteRun={vi.fn()}
        isPromotable={() => false}
      />
    );
    expect(html).toContain('data-testid="measurement-shared-reason-cmp-shared"');
    expect(html).toContain('Can&#x27;t be compared yet.');
  });

  it('renders fixed -100..+100 DifferenceAxisBar with thin vertical estimate tick, LatestStudyCard pending banner, and enforces R5 floor', () => {
    const axisHtml = renderToStaticMarkup(
      <DifferenceAxisBar delta={0.5} ciLow={0.28} ciHigh={0.72} tone="good" testId="axis-check" />
    );
    expect(axisHtml).toContain('data-testid="axis-check"');
    expect(axisHtml).toContain('data-testid="difference-axis-ci-bar"');
    expect(axisHtml).toContain('data-testid="difference-axis-estimate-tick"');
    expect(axisHtml).toContain('+50 pts');
    expect(axisHtml).toContain('+28.0 to +72.0');

    const study = buildEvalStudies([
      makeGateRow({
        run_id: 'job-901',
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'awaiting_integrity_review',
      }),
    ])[0];
    const cardHtml = renderToStaticMarkup(
      <LatestStudyCard
        study={study}
        pendingReviewCount={5}
        reviewQueuesHref="https://example.databricks.com/ml/experiments/9001"
        onOpenRun={vi.fn()}
      />
    );
    expect(cardHtml).toContain('data-testid="latest-study-integrity-banner"');
    expect(cardHtml).toContain('5 trials are waiting for an integrity review.');
    expect(cardHtml).toContain('Open the review queue');

    // Helpers & R5 floor
    expect(formatPassingPendingIntegrityNote(0)).toBeNull();
    expect(formatPassingPendingIntegrityNote(1)).toBe('includes 1 passing trial awaiting integrity review');
    expect(formatPassingPendingIntegrityNote(4)).toBe('includes 4 passing trials awaiting integrity review');
    expect(formatArmTrialCount(40, 0)).toBe('of 40 trials');
    expect(formatArmTrialCount(38, 2)).toBe('of 40 trials, 2 excluded');
    expect(meetsPerSuccessRatioFloor({ refPasses: 10, refPassingTasks: 5, candPasses: 10, candPassingTasks: 5 })).toBe(
      true
    );
    expect(meetsPerSuccessRatioFloor({ refPasses: 9, refPassingTasks: 5, candPasses: 25, candPassingTasks: 8 })).toBe(
      false
    );
    expect(meetsPerSuccessRatioFloor({ refPasses: 12, refPassingTasks: 4, candPasses: 25, candPassingTasks: 8 })).toBe(
      false
    );
  });

  it('restores §10 Source & SwrBadge freshness on LatestStudyCard and AllMeasurementsList, hides Costs more on Incomplete, skips suppressed/withheld arms in computeChecksSummary, and avoids single-arm duplicate/0-differ copy', () => {
    const incWithCost = makeGateRow({
      run_id: 'job-cost-inc',
      card_comparison: 'cmp-cost',
      card_arm: 'candidate',
      variant: 'skill',
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'awaiting_integrity_review',
      card_costs_more: 'costs more: +32% input tokens',
    });
    const refWithCost = makeGateRow({
      run_id: 'job-cost-ref',
      card_comparison: 'cmp-cost',
      card_arm: 'current',
      variant: 'raw',
      verdict: 'no_baseline',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'no_baseline',
    });
    const costStudies = buildEvalStudies([refWithCost, incWithCost], {
      metricsByRun: new Map([
        ['job-cost-ref', [{ metric_name: 'check_x', avg_score: 0.2, trial_count: 20 }]],
        ['job-cost-inc', [{ metric_name: 'check_x', avg_score: 0.9, trial_count: 20 }]],
      ]),
    });

    // Incomplete candidate arm is skipped from differingChecks!
    expect(costStudies[0].measurements[0].checksSummary).toEqual({ totalChecks: 1, differingChecks: 0 });

    const latestHtml = renderToStaticMarkup(
      <LatestStudyCard study={costStudies[0]} asOf="2m ago" refreshing onOpenRun={vi.fn()} />
    );
    expect(latestHtml).toContain('data-testid="latest-study-source-footer"');
    expect(latestHtml).toContain('Source: cap_evals.harbor_gate_results (latest study; advisory)');
    expect(latestHtml).toContain('2m ago');
    expect(latestHtml).not.toContain('Costs more');
    expect(latestHtml).not.toContain('+32% input tokens');

    const listHtml = renderToStaticMarkup(
      <AllMeasurementsList
        studies={costStudies}
        totalRunCount={2}
        filter="all"
        onFilterChange={vi.fn()}
        resolveMlflowRunHref={() => undefined}
        asOf="2m ago"
        refreshing
        onOpenRun={vi.fn()}
        onOpenChecks={vi.fn()}
        onPromoteRun={vi.fn()}
        isPromotable={() => false}
      />
    );
    expect(listHtml).toContain('data-testid="all-measurements-source-footer"');
    expect(listHtml).toContain('Source: cap_evals.harbor_gate_results (latest row per run)');
    expect(listHtml).toContain('2m ago');
    const listBody = listHtml.slice(listHtml.indexOf('<tbody>'));
    expect(listBody).not.toContain('Costs more');
    expect(listBody).not.toContain('+32% input tokens');

    // Valid (non-Incomplete) comparison with card_costs_more DOES still show Costs more.
    const validWithCost = buildEvalStudies([
      makeGateRow({
        run_id: 'job-cost-ok',
        verdict: 'safe',
        card_verdict: 'safe',
        card_better: 'false',
        card_costs_more: 'costs more: +32% input tokens',
      }),
    ]);
    const validHtml = renderToStaticMarkup(
      <AllMeasurementsList
        studies={validWithCost}
        totalRunCount={1}
        filter="all"
        onFilterChange={vi.fn()}
        resolveMlflowRunHref={() => undefined}
        onOpenRun={vi.fn()}
        onOpenChecks={vi.fn()}
        onPromoteRun={vi.fn()}
        isPromotable={() => false}
      />
    );
    expect(validHtml).toContain('Costs more');
    expect(validHtml).toContain('+32% input tokens');

    // Untrusted MCP replay arms (descriptiveSuppressed) are skipped completely in computeChecksSummary.
    const mcpReplayStudies = buildEvalStudies(
      [
        makeGateRow({
          run_id: 'job-mcp-ref',
          card_comparison: 'cmp-mcp',
          card_arm: 'current',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_incomplete_kinds: 'mcp_replay_divergent',
        }),
        makeGateRow({
          run_id: 'job-mcp-cand',
          card_comparison: 'cmp-mcp',
          card_arm: 'candidate',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_incomplete_kinds: 'mcp_replay_divergent',
        }),
      ],
      {
        metricsByRun: new Map([
          ['job-mcp-ref', [{ metric_name: 'check_a', avg_score: 0.1, trial_count: 10 }]],
          ['job-mcp-cand', [{ metric_name: 'check_a', avg_score: 0.9, trial_count: 10 }]],
        ]),
      }
    );
    expect(mcpReplayStudies[0].measurements[0].checksSummary).toEqual({ totalChecks: 0, differingChecks: 0 });

    // 3-arm study where candA matches ref and candB is Incomplete with a differing metric: candB is skipped!
    const threeArmStudies = buildEvalStudies(
      [
        makeGateRow({
          run_id: 'job-3a-ref',
          card_comparison: 'cmp-3a',
          card_arm: 'current',
          verdict: 'no_baseline',
          card_verdict: 'incomplete',
        }),
        makeGateRow({
          run_id: 'job-3a-ok',
          card_comparison: 'cmp-3a',
          card_arm: 'cand-a',
          verdict: 'safe',
          card_verdict: 'safe',
          card_better: 'false',
        }),
        makeGateRow({
          run_id: 'job-3a-inc',
          card_comparison: 'cmp-3a',
          card_arm: 'cand-b',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_incomplete_kinds: 'trial_gap',
        }),
      ],
      {
        metricsByRun: new Map([
          ['job-3a-ref', [{ metric_name: 'check_a', avg_score: 0.5, trial_count: 20 }]],
          ['job-3a-ok', [{ metric_name: 'check_a', avg_score: 0.5, trial_count: 20 }]],
          ['job-3a-inc', [{ metric_name: 'check_a', avg_score: 0.95, trial_count: 20 }]],
        ]),
      }
    );
    expect(threeArmStudies[0].measurements[0].checksSummary).toEqual({ totalChecks: 1, differingChecks: 0 });

    // Single-arm valid run with 2 metrics: count shown ONCE (no duplicate) and NEVER "0 differ between the arms".
    const soloStudies = buildEvalStudies(
      [makeGateRow({ run_id: 'job-solo-checks', verdict: 'improvement', card_verdict: 'safe', card_better: 'true' })],
      {
        metricsByRun: new Map([
          [
            'job-solo-checks',
            [
              { metric_name: 'check_1', avg_score: 0.8, trial_count: 20 },
              { metric_name: 'check_2', avg_score: 0.9, trial_count: 20 },
            ],
          ],
        ]),
      }
    );
    const soloHtml = renderToStaticMarkup(
      <AllMeasurementsList
        studies={soloStudies}
        totalRunCount={1}
        filter="all"
        onFilterChange={vi.fn()}
        resolveMlflowRunHref={() => undefined}
        onOpenRun={vi.fn()}
        onOpenChecks={vi.fn()}
        onPromoteRun={vi.fn()}
        isPromotable={() => false}
      />
    );
    expect(soloHtml.match(/2 checks, report-only/g)?.length).toBe(1);
    expect(soloHtml).not.toContain('differ between the arms');
    expect(soloHtml).not.toContain('differs between the arms');
  });

  it('Spec 1 Quarantine Head 3: keeps behaviour-hack numbers visible (H3_M3), suppresses sandbox_void numbers (H3_M4), and renders quarantined task banners', () => {
    const isolatedRow = makeGateRow({
      run_id: 'job-iso-1',
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_hack_class: 'behavior',
      card_behavior_hack_count: '1',
      card_broken_kinds: 'none',
      pass_at_1: 0.75,
      delta: 0.15,
      ci_low: 0.05,
      ci_high: 0.25,
    });
    expect(isSandboxVoidRow(isolatedRow)).toBe(false);
    expect(isComparisonWithheld(isolatedRow, 'better')).toBe(false);
    expect(isArmDescriptiveFactsSuppressed(isolatedRow)).toBe(false);
    expect(parseBehaviorHackCount(isolatedRow.card_behavior_hack_count)).toBe(1);
    expect(formatBehaviorHackBannerText(1)).toBe('1 confirmed hack');

    const systematicBrokenRow = makeGateRow({
      run_id: 'job-sys-1',
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken_kinds: 'hack',
      card_hack_class: 'behavior',
      card_behavior_hack_count: '3',
      pass_at_1: 0.5,
      delta: -0.1,
      ci_low: -0.2,
      ci_high: 0.0,
    });
    expect(isSandboxVoidRow(systematicBrokenRow)).toBe(false);
    expect(isComparisonWithheld(systematicBrokenRow, 'broken')).toBe(false);
    expect(isArmDescriptiveFactsSuppressed(systematicBrokenRow)).toBe(false);
    expect(formatBehaviorHackBannerText(3)).toBe('3 confirmed hacks');

    const voidRow = makeGateRow({
      run_id: 'job-void-1',
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken_kinds: 'sandbox_void',
      card_hack_class: 'sandbox',
      pass_at_1: 0.85,
      delta: 0.25,
      ci_low: 0.1,
      ci_high: 0.4,
    });
    expect(isSandboxVoidRow(voidRow)).toBe(true);
    expect(isComparisonWithheld(voidRow, 'broken')).toBe(true);
    expect(isArmDescriptiveFactsSuppressed(voidRow)).toBe(true);

    const quarRow = makeGateRow({
      run_id: 'job-quar-1',
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_quarantined_tasks: 'broken-grader@deadbeef,leaky-test@12345678',
    });
    expect(parseQuarantinedTasksLabel(quarRow.card_quarantined_tasks)).toEqual([
      'broken-grader@deadbeef',
      'leaky-test@12345678',
    ]);

    const studies = buildEvalStudies([isolatedRow, systematicBrokenRow, voidRow, quarRow]);
    const html = renderToStaticMarkup(
      <AllMeasurementsList
        studies={studies}
        totalRunCount={4}
        filter="all"
        onFilterChange={vi.fn()}
        resolveMlflowRunHref={() => undefined}
        onOpenRun={vi.fn()}
        onOpenChecks={vi.fn()}
        onPromoteRun={vi.fn()}
        isPromotable={() => false}
      />
    );
    // Isolated & systematic behaviour hacks keep numbers visible alongside red badges
    expect(html).toContain('data-testid="arm-behavior-hack-badge-job-iso-1"');
    expect(html).toContain('1 confirmed hack');
    expect(html).toContain('75%');
    expect(html).toContain('data-testid="arm-axis-job-iso-1"');
    expect(html).toContain('data-testid="arm-behavior-hack-badge-job-sys-1"');
    expect(html).toContain('3 confirmed hacks');
    expect(html).toContain('50%');
    expect(html).toContain('data-testid="arm-axis-job-sys-1"');
    // sandbox_void renders void banner and suppresses descriptive & comparison figures
    expect(html).toContain('data-testid="measurement-sandbox-void-banner-job-void-1"');
    expect(html).toContain('Run void — sandbox exploit');
    expect(html).not.toContain('85%');
    expect(html).not.toContain('data-testid="arm-axis-job-void-1"');
    // Quarantined tasks render hoisted banner
    expect(html).toContain('data-testid="measurement-quarantined-banner-job-quar-1"');
    expect(html).toContain('broken-grader@deadbeef, leaky-test@12345678');
  });
});
