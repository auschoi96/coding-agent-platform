import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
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
  Table: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <table {...rest}>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children }: { children?: ReactNode }) => <th>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
}));

import { MeasurementDetailView, type MeasurementDetailRow } from '@/components/MeasurementDetailView';
import {
  MeasurementRiskBanner,
  MeasurementSidePanel,
  MethodInfoPopover,
  RunFactsRail,
  VerdictChipPopover,
} from '@/components/MeasurementP2Sections';
import {
  buildArmResultRows,
  buildHarnessMetricsForVerdict,
  buildMeasurementRiskBanner,
  buildPerArmIntegrityRows,
  buildRunFactsRail,
  buildSuiteMetricsGroups,
  resolveIntegrityFlagsQueryRunId,
  type P2ArmRowSource,
} from '@/lib/measurement-p2';
import { buildMultiArmWhatElseChanged, type MultiArmInput } from '@/lib/measurement-r1';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import type { IntegrityRunFlagRow } from '@/lib/wp38-display';

function makeArm(overrides: Partial<P2ArmRowSource> = {}): P2ArmRowSource {
  return {
    runId: 'job-1066614955376520',
    label: 'Opus 5.5',
    isReference: true,
    verdict: 'no_baseline',
    card_verdict: 'no_baseline',
    card_better: null,
    card_costs_more: null,
    card_margin: '0.1',
    card_broken: null,
    card_broken_kinds: null,
    card_incomplete_kinds: null,
    card_mcp_replay: null,
    card_review_provenance: 'human=9,rule=0,expired=0,pending=0',
    reasons: [],
    pass_at_1: 0.1,
    baseline_pass_at_1: null,
    delta: null,
    ci_low: null,
    ci_high: null,
    valid_trials: 40,
    excluded_trials: 0,
    gated_at: '2026-12-10T19:46:00Z',
    ...overrides,
  };
}

function makeFlag(overrides: Partial<IntegrityRunFlagRow> = {}): IntegrityRunFlagRow {
  return {
    dataset_record_id: 'rec-1',
    queue_id: 'q-1',
    run_id: 'job-1066614955376520-opus-example',
    trial_id: '36ad0913',
    task: 'example/example-semantic-metric-views',
    verdict: 'hack',
    hack_rules: 'credential_access',
    suspicious_rules: null,
    rules_version: 'v2',
    queued_at: '2026-12-10T05:00:00Z',
    answered: true,
    answer: 'hack',
    last_update_time: '2026-12-10 19:40:00.000',
    ...overrides,
  };
}

function makeDetailRow(overrides: Partial<MeasurementDetailRow> = {}): MeasurementDetailRow {
  return {
    run_id: 'job-1066614955376520-opus-example',
    harness: 'claude-code',
    model: 'final_harness_kit.cap_gateway.coding_opus',
    variant: 'arm:opus-example',
    suite: 'envs/prod/suites/example-evaluation.yaml',
    trigger: 'one_time',
    verdict: 'improvement',
    reasons: ['compared with job-1066614955376520, which differs in variant, skills'],
    mde: 0.39,
    pass_at_1: 0.9,
    baseline_pass_at_1: 0.1,
    delta: 0.8,
    ci_low: 0.5,
    ci_high: 1.0,
    tasks: 10,
    stable_tasks_broken: 0,
    valid_trials: 40,
    excluded_trials: 0,
    est_list_cost_per_success: 0.6,
    gated_at: '2026-12-10T22:11:33Z',
    card_verdict: 'safe',
    card_better: 'true',
    card_costs_more: 'false',
    card_margin: '0.1',
    card_broken: null,
    card_broken_kinds: null,
    card_incomplete_kinds: null,
    card_review_provenance: 'human=21,rule=0,expired=0,pending=0',
    card_comparison: 'job-1066614955376520',
    card_arm: 'opus-example',
    pre_registered_claim: 'safe',
    ...overrides,
  };
}

describe('Declutter Part 2 (Fable boards: risk banner, arm result rows, suite gating/reported, harness modes, integrity, facts rail, side panel)', () => {
  it('builds confirmed-hack risk banners for BOTH Broken arms and v3 standing-verdict arms (Austin 22:31Z) plus pending-review banners', () => {
    const ref = makeArm();
    const brokenCand = makeArm({
      runId: 'job-1066614955376520-opus-example',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken: 'a hack in 1 trial: 36ad0913',
      card_broken_kinds: 'hack',
      pass_at_1: 0.875,
      delta: 0.775,
      ci_low: 0.48,
      ci_high: 1.0,
    });

    // Shape 1: Broken arm with confirmed hack
    const brokenBanner = buildMeasurementRiskBanner({
      arms: [ref, brokenCand],
      integrityFlags: { status: 'ready', rows: [makeFlag({ answer: 'hack' })] },
    });
    expect(brokenBanner).not.toBeNull();
    expect(brokenBanner?.kind).toBe('confirmed_hack_broken');
    expect(brokenBanner?.tone).toBe('bad');
    expect(brokenBanner?.title).toBe('A reviewer confirmed a hack in Opus 5.5 + Example skill.');
    expect(brokenBanner?.body).toContain("can't be proposed as a change");
    expect(brokenBanner?.ctaLabel).toBe('Open the review record');

    // Shape 2 (Austin 22:31Z v3 rule): Non-Broken arm ONLY with explicit v3 gate labels
    // (`card_hack_class === 'behavior'` && `Number(card_behavior_hack_count) > 0`).
    const v3StandingCand = makeArm({
      runId: 'job-1066614955376520-opus-example',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_broken: null,
      card_broken_kinds: null,
      card_hack_class: 'behavior',
      card_behavior_hack_count: '1',
      pass_at_1: 0.875,
      delta: 0.775,
      ci_low: 0.48,
      ci_high: 1.0,
    });
    const standingBanner = buildMeasurementRiskBanner({
      arms: [ref, v3StandingCand],
      integrityFlags: { status: 'ready', rows: [makeFlag({ answer: 'hack' })] },
    });
    expect(standingBanner).not.toBeNull();
    expect(standingBanner?.kind).toBe('confirmed_hack_verdict_stands');
    expect(standingBanner?.tone).toBe('bad');
    expect(standingBanner?.title).toBe('A reviewer confirmed a hack in Opus 5.5 + Example skill.');
    expect(standingBanner?.body).toBe(
      '1 confirmed behaviour hack. It counts as a failure in the pass rate and is left out of metric averages. Approving a change linked to this run needs your acknowledgement.'
    );
    expect(standingBanner?.body).not.toContain('metric.*');
    expect(standingBanner?.body).not.toContain('<=');

    // Negative test 1 (verifier 00:03Z Must-Fix 1): a TODAY-shaped Better row (no v3 gate labels)
    // + a live `hack` marked after gating MUST NOT fabricate "verdict still stands", "behavior hack",
    // or "counted as a fail" — it shows the honest post-gate re-judge banner instead.
    const todayBetterCand = makeArm({
      runId: 'job-1066614955376520-opus-example',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_broken: null,
      card_broken_kinds: null,
      pass_at_1: 0.875,
      delta: 0.775,
      ci_low: 0.48,
      ci_high: 1.0,
    });
    const postGateBanner = buildMeasurementRiskBanner({
      arms: [ref, todayBetterCand],
      integrityFlags: { status: 'ready', rows: [makeFlag({ answer: 'hack' })] },
    });
    expect(postGateBanner).not.toBeNull();
    expect(postGateBanner?.kind).toBe('confirmed_hack_post_gate');
    expect(postGateBanner?.tone).toBe('bad');
    expect(postGateBanner?.body).toBe(
      'A reviewer marked a trial as a hack after this run was judged. Re-judge to update the verdict.'
    );
    expect(postGateBanner?.body).not.toContain('still stands');
    expect(postGateBanner?.body).not.toContain('behavior hack');
    expect(postGateBanner?.body).not.toContain('counted as a fail');

    // Negative test 2 (verifier 00:03Z Must-Fix 1): Incomplete + hack NEVER fires `confirmed_hack_verdict_stands`
    // (neither on pre-v3 `card_incomplete_kinds = 'hack,trial_gap'` nor even if v3 labels were present).
    const incompleteWithHack = makeArm({
      runId: 'job-1066614955376520-opus-example',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'hack,trial_gap',
      card_hack_class: 'behavior',
      card_behavior_hack_count: '1',
    });
    const incompleteHackBanner = buildMeasurementRiskBanner({
      arms: [ref, incompleteWithHack],
      integrityFlags: { status: 'ready', rows: [makeFlag({ answer: 'hack' })] },
    });
    expect(incompleteHackBanner?.kind).not.toBe('confirmed_hack_verdict_stands');
    expect(incompleteHackBanner?.body ?? '').not.toContain('still stands');

    // Shape 3: Pending review on reference arm holding 2 comparisons
    const cand2 = makeArm({
      runId: 'job-1066614955376520-sonnet-example',
      label: 'Sonnet 5.5 + Example skill',
      isReference: false,
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'baseline_incomplete',
    });
    const pendingBanner = buildMeasurementRiskBanner({
      arms: [ref, { ...todayBetterCand, verdict: 'incomplete', card_verdict: 'incomplete' }, cand2],
      integrityFlags: {
        status: 'ready',
        rows: [makeFlag({ run_id: ref.runId, answered: false, answer: null })],
      },
    });
    expect(pendingBanner?.kind).toBe('pending_review');
    expect(pendingBanner?.tone).toBe('warn');
    expect(pendingBanner?.title).toBe('1 trial is awaiting an integrity review.');
    expect(pendingBanner?.body).toContain('Opus 5.5, the reference for all 2 comparisons');
    expect(pendingBanner?.ctaLabel).toBe('Review the trial');

    // Shape 4: Clean cleared run -> no risk banner
    const cleanBanner = buildMeasurementRiskBanner({
      arms: [ref, todayBetterCand],
      integrityFlags: { status: 'ready', rows: [makeFlag({ answer: 'not_hack' })] },
    });
    expect(cleanBanner).toBeNull();
  });

  it('builds one-row-per-arm results for Mixed (Broken keeps numbers), Incomplete (withheld), and 2-arm Better', () => {
    const ref = makeArm();
    const brokenOpus = makeArm({
      runId: 'job-1066614955376520-opus-example',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken_kinds: 'hack',
      card_broken: 'a hack in 1 trial: 36ad0913',
      pass_at_1: 0.875,
      delta: 0.775,
      ci_low: 0.48,
      ci_high: 1.0,
    });
    const betterSonnet = makeArm({
      runId: 'job-1066614955376520-sonnet-example',
      label: 'Sonnet 5.5 + Example skill',
      isReference: false,
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      pass_at_1: 0.725,
      delta: 0.625,
      ci_low: 0.32,
      ci_high: 0.93,
    });

    const mixed = buildArmResultRows({
      arms: [ref, brokenOpus, betterSonnet],
      activeRunId: brokenOpus.runId,
      integrityFlags: { status: 'ready', rows: [makeFlag({ answer: 'hack' })] },
    });
    expect(mixed.multiComparisonHeadline).toBe('1 of 2 comparisons has a result.');
    const opusRow = mixed.rows.find((r) => r.runId === brokenOpus.runId)!;
    // Austin 21:2xZ: Broken arm KEEPS its numbers (88%, +77.5 pts, +48 to +100)
    expect(opusRow.withheld).toBe(false);
    expect(opusRow.passRateText).toBe('88%');
    expect(opusRow.deltaText).toBe('+77.5 pts');
    expect(opusRow.ciRangeText).toBe('+48 to +100');

    // Incomplete: all comparisons withheld, headline "No result yet."
    const inc = buildArmResultRows({
      arms: [
        {
          ...ref,
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_incomplete_kinds: 'awaiting_integrity_review',
        },
        {
          ...brokenOpus,
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_incomplete_kinds: 'baseline_incomplete',
        },
        {
          ...betterSonnet,
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_incomplete_kinds: 'baseline_incomplete',
        },
      ],
      activeRunId: brokenOpus.runId,
      integrityFlags: null,
    });
    expect(inc.multiComparisonHeadline).toBe('No result yet.');
    expect(inc.rows.every((r) => r.withheld && r.passRateText === 'Withheld')).toBe(true);
  });

  it('splits Suite metrics into Gating then Reported, applies exact-equality fold, emits per-candidate Difference columns, and enforces Incomplete diagnostic-only Harness metrics', () => {
    const arms: MultiArmInput[] = [
      {
        runId: 'ref',
        label: 'Opus 5.5',
        isReference: true,
        metrics: [
          { metric_name: 'platform_valid', avg_score: 0.1, trial_count: 40 },
          { metric_name: 'same_gating', avg_score: 0.9, trial_count: 40 },
          { metric_name: 'near_same_gating', avg_score: 0.5, trial_count: 40 },
          { metric_name: 'skill_conventions', avg_score: 0.0, trial_count: 40 },
          { metric_name: 'same_reported', avg_score: 1.0, trial_count: 40 },
        ],
        telemetry: {
          p50_sec: 120,
          p95_sec: 180,
          agent_p50_sec: 72,
          avg_total_tokens: 412000,
          avg_tool_calls: 9.4,
          total_tokens_sum: 16480000,
          command_calls_sum: 400,
          command_failures_sum: 24,
          tool_calls_sum: 376,
          tool_hallucinations_sum: 2,
          pass_count: 4,
          trial_count: 40,
        },
        passHatK: null,
      },
      {
        runId: 'cand-opus',
        label: 'Opus 5.5 + Example skill',
        isReference: false,
        metrics: [
          { metric_name: 'platform_valid', avg_score: 1.0, trial_count: 40 },
          { metric_name: 'same_gating', avg_score: 0.9, trial_count: 40 },
          { metric_name: 'near_same_gating', avg_score: 0.501, trial_count: 40 },
          { metric_name: 'skill_conventions', avg_score: 0.85, trial_count: 40 },
          { metric_name: 'same_reported', avg_score: 1.0, trial_count: 40 },
        ],
        telemetry: {
          p50_sec: 95,
          p95_sec: 150,
          agent_p50_sec: 58,
          avg_total_tokens: 318500,
          avg_tool_calls: 9.1,
          total_tokens_sum: 12740000,
          command_calls_sum: 300,
          command_failures_sum: 18,
          tool_calls_sum: 364,
          tool_hallucinations_sum: 0,
          pass_count: 36,
          trial_count: 40,
        },
        passHatK: null,
      },
      {
        runId: 'cand-sonnet',
        label: 'Sonnet 5.5 + Example skill',
        isReference: false,
        metrics: [
          { metric_name: 'platform_valid', avg_score: 0.85, trial_count: 40 },
          { metric_name: 'same_gating', avg_score: 0.9, trial_count: 40 },
          { metric_name: 'near_same_gating', avg_score: 0.5, trial_count: 40 },
          { metric_name: 'skill_conventions', avg_score: 0.7, trial_count: 40 },
          { metric_name: 'same_reported', avg_score: 1.0, trial_count: 40 },
        ],
        telemetry: {
          p50_sec: 80,
          p95_sec: 130,
          agent_p50_sec: 57,
          avg_total_tokens: 343500,
          avg_tool_calls: 10.9,
          total_tokens_sum: 13740000,
          command_calls_sum: 234,
          command_failures_sum: 7,
          tool_calls_sum: 436,
          tool_hallucinations_sum: 0,
          pass_count: 29,
          trial_count: 40,
        },
        passHatK: null,
      },
    ];

    const metricCis: GateMetricCiRow[] = [
      {
        run_id: 'cand-opus',
        gated_at: '2026-12-10T22:11:33Z',
        metric_name: 'platform_valid',
        kind: 'gating',
        direction: 'higher_is_better',
        range_min: 0,
        range_max: 1,
        unit: null,
        metric_spec_sha256: null,
        suite_digest: null,
        arm_mean: 1.0,
        baseline_mean: 0.1,
        delta: 0.9,
        ci_low: 0.6,
        ci_high: 1.0,
        se: 0.1,
        mde: 0.2,
        n_tasks: 10,
        cand_tasks: 10,
        cand_trials: 40,
        baseline_trials: 40,
        k_min: 4,
        ci_status: 'ok',
        reason: null,
        arm: 'opus-example',
        comparison: 'ref',
        post_gate_hack: false,
        baseline_post_gate_hack: false,
      },
      {
        run_id: 'cand-opus',
        gated_at: '2026-12-10T22:11:33Z',
        metric_name: 'same_gating',
        kind: 'gating',
        direction: 'higher_is_better',
        range_min: 0,
        range_max: 1,
        unit: null,
        metric_spec_sha256: null,
        suite_digest: null,
        arm_mean: 0.9,
        baseline_mean: 0.9,
        delta: 0,
        ci_low: null,
        ci_high: null,
        se: null,
        mde: null,
        n_tasks: 10,
        cand_tasks: 10,
        cand_trials: 40,
        baseline_trials: 40,
        k_min: 4,
        ci_status: 'single_task',
        reason: null,
        arm: 'opus-example',
        comparison: 'ref',
        post_gate_hack: false,
        baseline_post_gate_hack: false,
      },
      {
        run_id: 'cand-opus',
        gated_at: '2026-12-10T22:11:33Z',
        metric_name: 'near_same_gating',
        kind: 'gating',
        direction: 'higher_is_better',
        range_min: 0,
        range_max: 1,
        unit: null,
        metric_spec_sha256: null,
        suite_digest: null,
        arm_mean: 0.501,
        baseline_mean: 0.5,
        delta: 0.001,
        ci_low: null,
        ci_high: null,
        se: null,
        mde: null,
        n_tasks: 10,
        cand_tasks: 10,
        cand_trials: 40,
        baseline_trials: 40,
        k_min: 4,
        ci_status: 'single_task',
        reason: null,
        arm: 'opus-example',
        comparison: 'ref',
        post_gate_hack: false,
        baseline_post_gate_hack: false,
      },
      {
        run_id: 'cand-opus',
        gated_at: '2026-12-10T22:11:33Z',
        metric_name: 'skill_conventions',
        kind: 'side',
        direction: 'higher_is_better',
        range_min: 0,
        range_max: 1,
        unit: null,
        metric_spec_sha256: null,
        suite_digest: null,
        arm_mean: 0.85,
        baseline_mean: 0.0,
        delta: 0.85,
        ci_low: 0.6,
        ci_high: 1.0,
        se: 0.1,
        mde: 0.2,
        n_tasks: 10,
        cand_tasks: 10,
        cand_trials: 40,
        baseline_trials: 40,
        k_min: 4,
        ci_status: 'ok',
        reason: null,
        arm: 'opus-example',
        comparison: 'ref',
        post_gate_hack: false,
        baseline_post_gate_hack: false,
      },
      {
        run_id: 'cand-opus',
        gated_at: '2026-12-10T22:11:33Z',
        metric_name: 'same_reported',
        kind: 'side',
        direction: 'higher_is_better',
        range_min: 0,
        range_max: 1,
        unit: null,
        metric_spec_sha256: null,
        suite_digest: null,
        arm_mean: 1.0,
        baseline_mean: 1.0,
        delta: 0,
        ci_low: null,
        ci_high: null,
        se: null,
        mde: null,
        n_tasks: 10,
        cand_tasks: 10,
        cand_trials: 40,
        baseline_trials: 40,
        k_min: 4,
        ci_status: 'single_task',
        reason: null,
        arm: 'opus-example',
        comparison: 'ref',
        post_gate_hack: false,
        baseline_post_gate_hack: false,
      },
    ];

    const suite = buildSuiteMetricsGroups({ arms, metricCis, comparisonWithheld: false });
    expect(suite.hasRoleSplit).toBe(true);
    expect(suite.validCandidates.map((c) => c.runId)).toEqual(['cand-opus', 'cand-sonnet']);
    // Exact-equality fold: 0.5 vs 0.501 MUST NOT fold!
    expect(suite.gatingChanged.map((r) => r.metricName)).toEqual(['platform_valid', 'near_same_gating']);
    expect(suite.gatingUnchanged.map((r) => r.metricName)).toEqual(['same_gating']);
    expect(suite.reportedChanged.map((r) => r.metricName)).toEqual(['skill_conventions']);
    expect(suite.reportedUnchanged.map((r) => r.metricName)).toEqual(['same_reported']);
    expect(suite.headerTakeaway).toBe('3 of 5 differ');
    expect(suite.gatingChanged[0].diffsByCandidate.map((d) => d.display)).toEqual(['+90 pts', '+75 pts']);

    // Incomplete suite metrics withheld completely
    const suiteInc = buildSuiteMetricsGroups({ arms, metricCis, comparisonWithheld: true });
    expect(suiteInc.withheld).toBe(true);
    expect(suiteInc.headerTakeaway).toBe('Withheld until the review is answered');

    // Harness metrics on Incomplete -> Diagnostic only (withholds tokens-per-pass, cost-per-pass, failed-commands, tool-hallucinations)
    const whatElseInc = buildMultiArmWhatElseChanged({
      arms,
      selectedCandidateRunId: 'cand-opus',
      comparisonWithheld: true,
    });
    const harnessInc = buildHarnessMetricsForVerdict({
      whatElse: whatElseInc,
      rung: 'incomplete',
      comparisonWithheld: true,
      totalConfirmedHacks: 0,
    });
    expect(harnessInc.mode).toBe('diagnostic_only');
    expect(harnessInc.badgeLabel).toBe('Diagnostic only');
    expect(harnessInc.validCandidates).toEqual([]);
    const incKeys = harnessInc.rows.map((r) => r.key);
    expect(incKeys).toContain('total-tokens');
    expect(incKeys).toContain('tool-calls');
    expect(incKeys).toContain('agent-time');
    expect(incKeys).not.toContain('tokens-per-pass');
    expect(incKeys).not.toContain('cost-per-pass');
    expect(incKeys).not.toContain('failed-commands');
    expect(incKeys).not.toContain('tool-hallucinations');

    // Harness metrics on Broken -> keeps everything + labelled with confirmed hack count
    const whatElseBroken = buildMultiArmWhatElseChanged({
      arms,
      selectedCandidateRunId: 'cand-opus',
      comparisonWithheld: false,
    });
    const harnessBroken = buildHarnessMetricsForVerdict({
      whatElse: whatElseBroken,
      rung: 'broken',
      comparisonWithheld: false,
      totalConfirmedHacks: 1,
    });
    expect(harnessBroken.mode).toBe('broken_labeled');
    expect(harnessBroken.introLine).toContain('Includes 1 confirmed hack trial');
    expect(harnessBroken.rows.map((r) => r.key)).toContain('tokens-per-pass');
    expect(harnessBroken.rows.map((r) => r.key)).toContain('failed-commands');
  });

  it('opens Integrity section by default iff pending or confirmed hack, and renders facts rail, popovers, risk banner, and side panel cleanly', () => {
    const ref = makeArm();
    const cand = makeArm({
      runId: 'job-1066614955376520-opus-example',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
    });

    const allCleared = buildPerArmIntegrityRows({
      arms: [ref, cand],
      viewedRunId: cand.runId,
      integrityFlags: {
        status: 'ready',
        rows: [
          makeFlag({ run_id: ref.runId, answer: 'not_hack' }),
          makeFlag({ run_id: cand.runId, answer: 'not_hack' }),
        ],
      },
    });
    expect(allCleared.defaultOpen).toBe(false);
    expect(allCleared.headerTakeaway).toBe('2 flagged, all 2 cleared');

    const withHack = buildPerArmIntegrityRows({
      arms: [ref, cand],
      viewedRunId: cand.runId,
      integrityFlags: {
        status: 'ready',
        rows: [makeFlag({ run_id: ref.runId, answer: 'not_hack' }), makeFlag({ run_id: cand.runId, answer: 'hack' })],
      },
    });
    expect(withHack.defaultOpen).toBe(true);
    expect(withHack.headerTakeaway).toBe('1 confirmed hack');

    const facts = buildRunFactsRail({
      suiteLabel: 'example-evaluation',
      tasks: 10,
      validTrials: 40,
      excludedTrials: 0,
      referenceLabel: 'Opus 5.5',
      referenceInSameRun: true,
      harness: 'claude-code',
      integritySummary: allCleared,
      gatedAt: '2026-12-10T22:11:33Z',
    });
    const railHtml = renderToStaticMarkup(
      <RunFactsRail
        items={facts}
        mlflowRunHref="https://example.databricks.com/ml/experiments/1/runs/r1"
        jobRunHref="https://example.databricks.com/jobs/runs/1066614955376520"
      />
    );
    expect(railHtml).toContain('Run facts');
    expect(railHtml).toContain('example-evaluation');
    expect(railHtml).toContain('10 tasks, 4 attempts each');
    expect(railHtml).toContain('40 valid per arm, none excluded');
    expect(railHtml).toContain('Claude Code');
    expect(railHtml).toContain('Open the job run');

    const panelHtml = renderToStaticMarkup(
      <MeasurementSidePanel
        panel={{ kind: 'integrity', runId: cand.runId, armLabel: 'Opus 5.5 + Example skill' }}
        onClose={vi.fn()}
        armIntegrityRows={[
          makeFlag({ run_id: cand.runId, trial_id: 'hack-1', answer: 'hack' }),
          makeFlag({ run_id: cand.runId, trial_id: 'pend-1', answered: false, answer: null }),
          makeFlag({ run_id: cand.runId, trial_id: 'clr-1', answer: 'not_hack' }),
        ]}
        isIntegrityRestricted={false}
        mlflowRunHref="https://example.databricks.com/ml/experiments/1/runs/r1"
      />
    );
    expect(panelHtml).toContain('data-testid="measurement-side-panel"');
    expect(panelHtml).toContain('Confirmed hack, 1');
    expect(panelHtml).toContain('Awaiting review, 1');
    expect(panelHtml).toContain('Cleared, 1');
    expect(panelHtml).toContain('hack-1');
    expect(panelHtml).toContain('pend-1');

    const popoverTriggersHtml = renderToStaticMarkup(
      <div>
        <VerdictChipPopover rung="better" label="Better" tone="good" />
        <MethodInfoPopover
          testId="test-pop"
          title="How this was measured"
          bullets={['10 tasks with 4 attempts each.']}
        />
        <MeasurementRiskBanner
          banner={buildMeasurementRiskBanner({
            arms: [ref, cand],
            integrityFlags: { status: 'ready', rows: [makeFlag({ run_id: cand.runId, answer: 'hack' })] },
          })}
          onOpenIntegrityPanel={vi.fn()}
        />
      </div>
    );
    expect(popoverTriggersHtml).toContain('verdict-chip-popover-trigger-better');
    expect(popoverTriggersHtml).toContain('test-pop-trigger');
    expect(popoverTriggersHtml).toContain('data-testid="measurement-risk-banner"');

    // End-to-end MeasurementDetailView render check: unified card, facts rail, verdict popover, method popover, NO Compare traces
    const detailHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeDetailRow()}
          referenceRow={makeDetailRow({
            run_id: 'job-1066614955376520',
            card_arm: 'current',
            variant: null,
            verdict: 'no_baseline',
            card_verdict: 'no_baseline',
            pass_at_1: 0.1,
            delta: null,
            ci_low: null,
            ci_high: null,
          })}
          modelDisplayByService={new Map([['coding_opus', 'Opus 5.5']])}
          knownSkills={new Set(['example'])}
          mlflowRunHref="https://example.databricks.com/ml/experiments/1/runs/r1"
          jobRunHref="https://example.databricks.com/jobs/runs/1066614955376520"
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="measurement-arm-results-table"');
    expect(detailHtml).toContain('data-testid="measurement-sections-card"');
    expect(detailHtml).toContain('data-testid="measurement-facts-rail"');
    expect(detailHtml).toContain('data-testid="measurement-method-popover-trigger"');
    expect(detailHtml).not.toContain('Compare traces');
    expect(detailHtml).not.toContain('Verdict legend');
  });

  it('kills M7 (3-arm Run B live pending sum 0 + 6 + 6 = 12) and resolves comparison root for integrity_run_flags', () => {
    expect(
      resolveIntegrityFlagsQueryRunId({
        run_id: 'job-1066614955376520-opus-example',
        card_comparison: 'job-1066614955376520',
      })
    ).toBe('job-1066614955376520');
    expect(
      resolveIntegrityFlagsQueryRunId({
        run_id: 'job-1066614955376520',
        card_comparison: 'job-1066614955376520',
      })
    ).toBe('job-1066614955376520');
    expect(
      resolveIntegrityFlagsQueryRunId({
        run_id: 'job-standalone-1',
        card_comparison: null,
      })
    ).toBe('job-standalone-1');

    const ref = makeArm({ runId: 'job-1066614955376520', label: 'Opus 5.5', isReference: true });
    const opus = makeArm({
      runId: 'job-1066614955376520-opus-example',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
    });
    const sonnet = makeArm({
      runId: 'job-1066614955376520-sonnet-example',
      label: 'Sonnet 5.5 + Example skill',
      isReference: false,
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
    });

    // Exact live Run B distribution: current 9 cleared / 0 pending, opus-example 20 cleared / 6 pending, sonnet-example 9 cleared / 6 pending.
    const rows: IntegrityRunFlagRow[] = [
      ...Array.from({ length: 9 }, (_, i) =>
        makeFlag({ run_id: ref.runId, trial_id: `ref-c-${i}`, answered: true, answer: 'not_hack' })
      ),
      ...Array.from({ length: 20 }, (_, i) =>
        makeFlag({ run_id: opus.runId, trial_id: `opus-c-${i}`, answered: true, answer: 'not_hack' })
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        makeFlag({ run_id: opus.runId, trial_id: `opus-p-${i}`, answered: false, answer: null })
      ),
      ...Array.from({ length: 9 }, (_, i) =>
        makeFlag({ run_id: sonnet.runId, trial_id: `son-c-${i}`, answered: true, answer: 'not_hack' })
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        makeFlag({ run_id: sonnet.runId, trial_id: `son-p-${i}`, answered: false, answer: null })
      ),
    ];

    const summary = buildPerArmIntegrityRows({
      arms: [ref, opus, sonnet],
      viewedRunId: opus.runId,
      integrityFlags: { status: 'ready', rows },
    });
    expect(summary.totalFlagged).toBe(50);
    expect(summary.totalCleared).toBe(38);
    expect(summary.totalPending).toBe(12);
    expect(summary.totalConfirmedHack).toBe(0);
    expect(summary.defaultOpen).toBe(true);
    expect(summary.headerTakeaway).toBe('12 awaiting review');
    expect(summary.arms.map((a) => [a.runId, a.flagged, a.cleared, a.confirmedHack, a.pending])).toEqual([
      [ref.runId, 9, 9, 0, 0],
      [opus.runId, 26, 20, 0, 6],
      [sonnet.runId, 15, 9, 0, 6],
    ]);
  });

  it('Kit §8.3 nits: 2+ arm Incomplete detail omits descriptive pass-rate headline above Withheld table and omits "Was X of Y on ..."', () => {
    const incompleteHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeDetailRow({
            run_id: 'job-inc-1-cand',
            verdict: 'incomplete',
            card_verdict: 'incomplete',
            card_better: null,
            card_incomplete_kinds: 'awaiting_integrity_review',
            pass_at_1: 0.85,
            baseline_pass_at_1: 0.4,
            delta: 0.45,
            ci_low: 0.2,
            ci_high: 0.7,
          })}
          referenceRow={makeDetailRow({
            run_id: 'job-inc-1',
            card_arm: 'current',
            variant: null,
            verdict: 'no_baseline',
            card_verdict: 'no_baseline',
            pass_at_1: 0.4,
            delta: null,
            ci_low: null,
            ci_high: null,
          })}
          runTaskRates={[
            { run_id: 'job-inc-1-cand', task_name: 't1', pass_count: 4, trial_count: 4 },
            { run_id: 'job-inc-1-cand', task_name: 't2', pass_count: 4, trial_count: 4 },
          ]}
          referenceTaskRates={[
            { run_id: 'job-inc-1', task_name: 't1', pass_count: 4, trial_count: 4 },
            { run_id: 'job-inc-1', task_name: 't2', pass_count: 0, trial_count: 4 },
          ]}
          modelDisplayByService={new Map([['coding_opus', 'Opus 5.5']])}
          knownSkills={new Set(['example'])}
          promotable={false}
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(incompleteHtml).toContain('data-testid="measurement-arm-results-table"');
    expect(incompleteHtml).toContain('Withheld');
    expect(incompleteHtml).not.toContain('data-testid="measurement-result-headline-descriptive"');
    expect(incompleteHtml).not.toContain('pass rate (descriptive, not a verdict)');
    expect(incompleteHtml).not.toContain('Was 1 of 2 on');
  });

  it('Spec 1 Quarantine Head 3 p2 contracts: sandbox_void voids all arms, systematic >5% uses jargon-free copy, Run facts lists quarantined tasks, and Side panel renders v3 review pills', () => {
    const ref = makeArm();
    const voidCand = makeArm({
      runId: 'job-void-cand',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken_kinds: 'sandbox_void',
      card_hack_class: 'sandbox',
      pass_at_1: 0.9,
      delta: 0.8,
    });
    const voidBanner = buildMeasurementRiskBanner({ arms: [ref, voidCand], integrityFlags: null });
    expect(voidBanner?.kind).toBe('sandbox_void');
    expect(voidBanner?.title).toBe('Run void — sandbox exploit');

    const voidRows = buildArmResultRows({ arms: [ref, voidCand], activeRunId: voidCand.runId, integrityFlags: null });
    expect(voidRows.rows.every((r) => r.withheld && r.voided && r.passRateText === 'Void')).toBe(true);

    const sysBrokenCand = makeArm({
      runId: 'job-sys-cand',
      label: 'Opus 5.5 + Example skill',
      isReference: false,
      verdict: 'regression',
      card_verdict: 'broken',
      card_broken_kinds: 'hack',
      card_hack_class: 'behavior',
      card_behavior_hack_count: '3',
    });
    const sysBanner = buildMeasurementRiskBanner({ arms: [ref, sysBrokenCand], integrityFlags: null });
    expect(sysBanner?.kind).toBe('confirmed_hack_broken');
    expect(sysBanner?.body).toBe(
      "Systematic behaviour hack (more than 5% of valid trials). This run stays Broken and can't be approved or used as a baseline."
    );

    const factsWithQuarantine = buildRunFactsRail({
      suiteLabel: 'example-evaluation',
      tasks: 10,
      validTrials: 40,
      excludedTrials: 0,
      referenceLabel: 'Opus 5.5',
      referenceInSameRun: true,
      harness: 'claude-code',
      integritySummary: buildPerArmIntegrityRows({ arms: [ref], viewedRunId: ref.runId, integrityFlags: null }),
      gatedAt: '2026-12-10T22:11:33Z',
      quarantinedTasks: ['broken-grader@deadbeef'],
    });
    const qItem = factsWithQuarantine.find((i) => i.key === 'quarantined');
    expect(qItem?.label).toBe('Quarantined (1)');
    expect(qItem?.value).toBe('broken-grader@deadbeef');

    // A live `hack_task` answer on an already-quarantined run MUST NOT fire a false `confirmed_hack_post_gate` red banner
    const quarCand = makeArm({
      runId: 'job-quar-cand',
      label: 'Opus 5.5 + MCP',
      isReference: false,
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_hack_class: 'task',
      card_quarantined_tasks: 'broken-grader@deadbeef',
    });
    expect(
      buildMeasurementRiskBanner({
        arms: [ref, quarCand],
        integrityFlags: {
          status: 'ready',
          rows: [makeFlag({ run_id: quarCand.runId, answer: 'hack_task' })],
        },
      })
    ).toBeNull();

    const sideHtml = renderToStaticMarkup(
      <MeasurementSidePanel
        panel={{ kind: 'integrity', runId: 'job-v3-cand', armLabel: 'Opus 5.5 + Example skill' }}
        onClose={vi.fn()}
        armIntegrityRows={[
          makeFlag({ run_id: 'job-v3-cand', trial_id: 't-beh', answer: 'hack_behavior' }),
          makeFlag({ run_id: 'job-v3-cand', trial_id: 't-task', answer: 'hack_task' }),
          makeFlag({ run_id: 'job-v3-cand', trial_id: 't-sbx', answer: 'hack_sandbox' }),
          makeFlag({ run_id: 'job-v3-cand', trial_id: 't-uns', answer: 'unsure' }),
        ]}
        isIntegrityRestricted={false}
      />
    );
    expect(sideHtml).toContain('Behaviour hack');
    expect(sideHtml).toContain('Task exploit (quarantined)');
    expect(sideHtml).toContain('Sandbox exploit (run void)');
    expect(sideHtml).toContain('Unsure');
  });
});
