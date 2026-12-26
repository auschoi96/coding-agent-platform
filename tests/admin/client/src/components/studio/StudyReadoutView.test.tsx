import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { StudyCalibrationReceipt, StudyReadoutRun, StudySpecRevision } from '@app/shared/study-types';
import type { GateMetricCiRow } from '@/lib/metric-cis';

const captureDownload = vi.hoisted(() => vi.fn<(click: () => void) => void>());
const captureReport = vi.hoisted(() => vi.fn<(click: () => void) => void>());

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'label' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({
      children,
      variant,
      disabled,
      onClick,
      className,
      title,
      'data-testid': testId,
      'data-plan-status': planStatus,
      'data-readout-state': readoutState,
      'data-cost-unknown': costUnknown,
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      variant?: string;
      disabled?: boolean;
      onClick?: () => void;
      className?: string;
      title?: string;
      'data-testid'?: string;
      'data-plan-status'?: string;
      'data-readout-state'?: string;
      'data-cost-unknown'?: string;
      'aria-label'?: string;
      [k: string]: unknown;
    }) {
      const attrs = {
        ...(variant ? { 'data-variant': variant } : {}),
        ...(className ? { className } : {}),
        ...(title ? { title } : {}),
        ...(testId ? { 'data-testid': testId } : {}),
        ...(planStatus ? { 'data-plan-status': planStatus } : {}),
        ...(readoutState ? { 'data-readout-state': readoutState } : {}),
        ...(costUnknown ? { 'data-cost-unknown': costUnknown } : {}),
        ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
      };
      if (tag === 'button') {
        if (testId === 'download-study-results' && onClick && !disabled) captureDownload(onClick);
        if (testId === 'download-study-report' && onClick && !disabled) captureReport(onClick);
        return (
          <button type="button" disabled={Boolean(disabled)} {...attrs}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      if (tag === 'label') return <label {...attrs}>{children}</label>;
      if (tag === 'table') return <table {...attrs}>{children}</table>;
      if (tag === 'thead') return <thead {...attrs}>{children}</thead>;
      if (tag === 'tbody') return <tbody {...attrs}>{children}</tbody>;
      if (tag === 'tr') return <tr {...attrs}>{children}</tr>;
      if (tag === 'th') return <th {...attrs}>{children}</th>;
      if (tag === 'td') return <td {...attrs}>{children}</td>;
      return <div {...attrs}>{children}</div>;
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
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Label: passthrough('label'),
    Skeleton: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
  };
});

import {
  buildStudyValueBriefMarkdown,
  effectiveArmPriceStatus,
  evaluatePlanDigestCheck,
  formatSettledCostUsd,
  partitionMetricRows,
  sanitizeReviewQueueUrl,
  summarizeArmModelCosts,
  summarizeStudyTotalCost,
  summarizeWebFetchFlags,
  type StudyReadoutPayload,
} from '@/lib/study-readout';
import { StudyReadoutView, type StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import { parseStudyReadoutResponse, studyResultsV1 } from '@/lib/use-study-readout';

const CARD_DIGEST = 'a'.repeat(64);
const LOCK_DIGEST = 'b'.repeat(64);
const DRIFT_DIGEST = 'f'.repeat(64);

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'acme-readout-study',
    revision_num: 6,
    status: 'completed',
    current_step: 10,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    subject: { example_ids: ['ex-1', 'ex-2'], subject_kind: 'sessions_only', redaction_checked: true },
    purpose_brief: {
      summary: 'Evaluate candidate factory against current harness on deterministic repo checks.',
      citations: [{ source: 'benchmark_examples', ref: 'ex-1' }],
      pillars: [{ id: 'P1', title: 'Repo conventions', description: 'Passes deterministic lint and test gates.' }],
      out_of_scope: ['Developer time savings estimates'],
    },
    value_card: {
      claims: [
        {
          claim_id: 'C1',
          claim_text: 'Candidate factory improves deterministic repo task pass rate over current harness.',
          estimand: 'fixed_suite',
          pre_registered_claim: 'better',
          ground_truth_source: 'independent_test_suite',
          ground_truth_ref: 'pytest -q tests/',
          falsifier_rule: 'Falsified if placebo arm moves Better or candidate fails known-bad calibration.',
          sequence_order: 1,
        },
      ],
      non_productivity_caveat: 'Measures deterministic task pass rate and settled token cost only.',
      planned_attempts: 5,
    },
    value_card_digest: CARD_DIGEST,
    card_locked_at: '2026-12-12T08:00:00Z',
    card_locked_by: 'admin@example.com',
    metrics: [],
    claims_matrix: {
      suite_name: 'repo-readout-suite',
      rows: [
        {
          claim_id: 'C1',
          task_slug: 'fix-parser-edge-case',
          origin: 'from_pr',
          work_type: 'bugfix',
          claims_covered: ['C1'],
          prompt_goal: 'Fix parser edge case while preserving strict CLI lint checks.',
          gating_reward_rule: 'tests_pass == 1.0 and external_cli_gates == 1.0',
          report_only_metrics: ['diff_line_count'],
          proof_status: { good: true, weak: true, nop: true, integrity: true, proof_id: 'proof-1' },
        },
      ],
    },
    environment: { mode: 'default_ubuntu' },
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 2,
      arms: [{ name: 'current' }, { name: 'candidate' }],
    },
    study_lock_digest: LOCK_DIGEST,
    study_locked_at: '2026-12-12T09:00:00Z',
    study_locked_by: 'admin@example.com',
    created_at: '2026-12-12T09:30:00Z',
    ...overrides,
  };
}

function makeCalibration(overrides: Partial<StudyCalibrationReceipt> = {}): StudyCalibrationReceipt {
  return {
    calibration_id: 'cal-readout-1',
    study_id: 'acme-readout-study',
    value_card_digest: CARD_DIGEST,
    study_lock_digest: LOCK_DIGEST,
    suite_digest: 'c'.repeat(64),
    known_answer_job_run_id: 4242,
    known_answer_fp_upper_bound: 0.036,
    known_answer_reference_pass: 1.0,
    known_answer_nop_pass: 0.0,
    gate_cal_run_id: 'cal-run-99',
    aa_verdict: 'inconclusive',
    known_bad_verdict: 'worse',
    known_good_verdict: 'better',
    overall_trust_status: 'pass',
    recorded_at: '2026-12-12T10:00:00Z',
    recorded_by: 'cap-eval',
    ...overrides,
  };
}

function makeMetricRow(overrides: Partial<GateMetricCiRow> = {}): GateMetricCiRow {
  return {
    run_id: 'run-main-1',
    gated_at: '2026-12-12T12:00:00Z',
    metric_name: 'external_cli_gates',
    kind: 'gating',
    direction: 'higher_is_better',
    range_min: 0,
    range_max: 1,
    unit: null,
    metric_spec_sha256: 'd'.repeat(64),
    suite_digest: 'c'.repeat(64),
    arm_mean: 0.88,
    baseline_mean: 0.56,
    delta: 0.32,
    ci_low: 0.18,
    ci_high: 0.46,
    se: 0.07,
    mde: 0.2,
    n_tasks: 10,
    cand_tasks: 10,
    cand_trials: 50,
    baseline_trials: 50,
    k_min: 5,
    ci_status: 'ok',
    reason: null,
    arm: 'candidate',
    ...overrides,
  };
}

function makePayload(overrides: Partial<StudyReadoutPayload> = {}): StudyReadoutPayload {
  return {
    run: {
      run_id: 'run-main-1',
      gated_at: '2026-12-12T12:00:00Z',
      suite_name: 'repo-readout-suite',
      suite_digest: 'c'.repeat(64),
      observed_value_card_digest: CARD_DIGEST,
      observed_study_lock_digest: LOCK_DIGEST,
      estimand: 'fixed_suite',
      task_count: 10,
      falsifier_status: 'not_falsified',
      falsifier_detail: 'Placebo inconclusive (+1.2 pts); A/A neutral; integrity 100%.',
      fixed_sequence_summary: 'C1 BETTER (+32.5 pts, 95% CI [+18.4, +46.6])',
    },
    arms: [
      {
        arm_name: 'current',
        is_baseline: true,
        verdict: 'baseline',
        pass_at_1: 0.58,
        pass_k: 0.4,
        k_attempts: 5,
        delta_vs_current: null,
        ci_low: null,
        ci_high: null,
        settled_cost_per_trial_usd: 0.196,
        settled_cost_per_pass_usd: 0.338,
        price_status: 'priced',
        median_wall_clock_sec: 48,
        valid_trials: 50,
        tasks: 10,
        subagent_dispatch: {
          total_dispatch_calls: 0,
          trials_with_dispatch: 0,
          trials_total: 50,
          distinct_sidechain_agents: 0,
        },
        webfetch_calls: 3,
        trials_with_webfetch: 2,
      },
      {
        arm_name: 'candidate',
        is_baseline: false,
        verdict: 'better',
        pass_at_1: 0.905,
        pass_k: 0.7,
        k_attempts: 5,
        delta_vs_current: 0.325,
        ci_low: 0.184,
        ci_high: 0.466,
        settled_cost_per_trial_usd: 0.214,
        settled_cost_per_pass_usd: 0.236,
        price_status: 'partial',
        model_costs: [
          {
            model_name: 'primary-model',
            price_status: 'priced',
            cost_usd: 0.214,
            requests: 14,
            input_tokens: 120_000,
            cache_read_tokens: 90_000,
            cache_write_tokens: 12_000,
            output_tokens: 3_100,
          },
          {
            model_name: 'fast-helper-model',
            price_status: 'unpriced',
            cost_usd: null,
            requests: 8,
            input_tokens: 24_621,
            cache_read_tokens: 18_000,
            cache_write_tokens: 2_780,
            output_tokens: 1_922,
          },
        ],
        median_wall_clock_sec: 44,
        valid_trials: 50,
        tasks: 10,
        subagent_dispatch: {
          total_dispatch_calls: 90,
          trials_with_dispatch: 45,
          trials_total: 50,
          distinct_sidechain_agents: 3,
        },
        webfetch_calls: 0,
        trials_with_webfetch: 0,
      },
      {
        arm_name: 'unpriced-byo',
        is_baseline: false,
        verdict: 'safe',
        pass_at_1: 0.62,
        pass_k: 0.5,
        k_attempts: 5,
        delta_vs_current: 0.04,
        ci_low: -0.05,
        ci_high: 0.13,
        settled_cost_per_trial_usd: null,
        settled_cost_per_pass_usd: null,
        price_status: 'unpriced',
        median_wall_clock_sec: 65,
        valid_trials: 50,
        tasks: 10,
        subagent_dispatch: {
          total_dispatch_calls: 40,
          trials_with_dispatch: 30,
          trials_total: 50,
          distinct_sidechain_agents: 2,
        },
        webfetch_calls: 0,
        trials_with_webfetch: 0,
      },
    ],
    metrics: [
      makeMetricRow({ metric_name: 'external_cli_gates', kind: 'gating' }),
      makeMetricRow({
        metric_name: 'diff_line_count',
        kind: 'continuous',
        direction: 'lower_is_better',
        range_min: 0,
        range_max: 500,
        unit: 'lines',
        arm_mean: 42,
        baseline_mean: 58,
        delta: -16,
        ci_low: -28,
        ci_high: -4,
      }),
    ],
    calibrations: [makeCalibration()],
    integrity: {
      flag_count: 0,
      quarantined_task_count: 0,
      review_queue_url: 'https://workspace.example.com/ml/review-queues/rq-1',
      human_blind_review_status: '12 / 12 blind items reviewed',
      judge_report_only_enabled: false,
      judge_summary: null,
      webfetch_flagged_tasks: [
        {
          task_slug: 'fix-parser-edge-case',
          total_calls: 3,
          arms: ['current'],
        },
      ],
    },
    ...overrides,
  };
}

describe('Studio P5-1: study-readout pure logic', () => {
  it('verifies matching digests, flags mismatch explicitly, and fails closed when unsealed/missing', () => {
    const study = makeStudy();
    const ok = evaluatePlanDigestCheck(study, makePayload().run);
    expect(ok.status).toBe('match');
    expect(ok.valueCardMatch).toBe(true);
    expect(ok.studyLockMatch).toBe(true);

    const badLock = evaluatePlanDigestCheck(study, {
      ...makePayload().run,
      observed_study_lock_digest: DRIFT_DIGEST,
    });
    expect(badLock.status).toBe('mismatch');
    expect(badLock.valueCardMatch).toBe(true);
    expect(badLock.studyLockMatch).toBe(false);
    expect(badLock.reasons.join(' ')).toContain('study_lock_digest');

    const badCard = evaluatePlanDigestCheck(study, {
      ...makePayload().run,
      observed_value_card_digest: DRIFT_DIGEST,
    });
    expect(badCard.status).toBe('mismatch');
    expect(badCard.valueCardMatch).toBe(false);
    expect(badCard.reasons.join(' ')).toContain('value_card_digest');

    const unverified = evaluatePlanDigestCheck(study, {
      ...makePayload().run,
      observed_study_lock_digest: null,
    });
    expect(unverified.status).toBe('unverified');
  });

  it('formats unpriced estimated list costs strictly as unknown, never $0, and never sums unpriced models into a total', () => {
    expect(formatSettledCostUsd(null, 'unpriced')).toBe('unknown');
    expect(formatSettledCostUsd(0, 'unpriced')).toBe('unknown');
    expect(formatSettledCostUsd(undefined, null)).toBe('unknown');
    expect(formatSettledCostUsd(Number.NaN, 'priced')).toBe('unknown');
    expect(formatSettledCostUsd(-0.5, 'priced')).toBe('unknown');
    expect(formatSettledCostUsd(0.196, 'priced')).toBe('$0.196');
    expect(formatSettledCostUsd(1.25, 'priced')).toBe('$1.25');

    const payload = makePayload();
    const partialBreakdown = summarizeArmModelCosts(payload.arms[1].model_costs ?? []);
    expect(partialBreakdown.hasUnpriced).toBe(true);
    expect(partialBreakdown.combinedAllModelsUsd).toBeNull();
    expect(partialBreakdown.pricedSubtotalUsd).toBeCloseTo(0.214, 6);
    expect(partialBreakdown.unpricedModels.map((m) => m.model_name)).toEqual(['fast-helper-model']);

    const studyTotal = summarizeStudyTotalCost(payload.arms);
    expect(studyTotal.hasUnpriced).toBe(true);
    expect(studyTotal.totalUsd).toBeNull();

    const pricedOnlyArms = [payload.arms[0]];
    const pricedTotal = summarizeStudyTotalCost(pricedOnlyArms);
    expect(pricedTotal.hasUnpriced).toBe(false);
    expect(pricedTotal.totalUsd).toBeCloseTo(0.196 * 50, 6);
  });

  it('summarizes WebFetch asymmetry flags across arms and flagged tasks', () => {
    const payload = makePayload();
    const wf = summarizeWebFetchFlags(payload.arms, payload.integrity.webfetch_flagged_tasks);
    expect(wf.hasFlaggedTasks).toBe(true);
    expect(wf.totalCalls).toBe(3);
    expect(wf.flaggedTasks.map((t) => t.task_slug)).toEqual(['fix-parser-edge-case']);
    expect(wf.armsWithCalls.map((a) => a.arm_name)).toEqual(['current']);
  });

  it('partitions gating metrics separately from report-only (side / continuous) metrics', () => {
    const { gating, reportOnly } = partitionMetricRows(makePayload().metrics);
    expect(gating.map((m) => m.metric_name)).toEqual(['external_cli_gates']);
    expect(reportOnly.map((m) => m.metric_name)).toEqual(['diff_line_count']);
  });

  it('allows only https:// or safe relative / review queue URLs and rejects backslash/open-redirect/script links', () => {
    expect(sanitizeReviewQueueUrl('https://workspace.example.com/ml/review-queues/rq-1')).toBe(
      'https://workspace.example.com/ml/review-queues/rq-1'
    );
    expect(sanitizeReviewQueueUrl('/evals/reviews?tab=blind')).toBe('/evals/reviews?tab=blind');
    expect(sanitizeReviewQueueUrl('/\\evil.com/x')).toBeNull();
    expect(sanitizeReviewQueueUrl('\\\\evil.com')).toBeNull();
    expect(sanitizeReviewQueueUrl('/%5Cevil.com')).toBeNull();
    expect(sanitizeReviewQueueUrl('/%5cevil.com')).toBeNull();
    expect(sanitizeReviewQueueUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeReviewQueueUrl('data:text/html,hi')).toBeNull();
    expect(sanitizeReviewQueueUrl('//evil.example.com/phish')).toBeNull();
    expect(sanitizeReviewQueueUrl('http://insecure.example.com/rq')).toBeNull();
    expect(sanitizeReviewQueueUrl('evil.com/phish')).toBeNull();
  });

  it('treats arms with omitted price_status, only unpriced model_costs, and numeric 0 cost strictly as unpriced/unknown', () => {
    const study = makeStudy();
    const zeroUnpricedArm = {
      arm_name: 'fast-only-arm',
      is_baseline: false,
      verdict: 'safe',
      pass_at_1: 0.7,
      pass_k: 0.5,
      k_attempts: 5,
      delta_vs_current: 0.12,
      ci_low: -0.02,
      ci_high: 0.26,
      settled_cost_per_trial_usd: 0,
      settled_cost_per_pass_usd: 0,
      model_costs: [
        {
          model_name: 'unpriced-fast-model',
          price_status: 'unpriced' as const,
          cost_usd: null,
          requests: 6,
          input_tokens: 10_000,
          output_tokens: 1_200,
        },
      ],
      median_wall_clock_sec: 30,
      valid_trials: 20,
      tasks: 4,
    };

    expect(effectiveArmPriceStatus(zeroUnpricedArm)).toBe('unpriced');

    const payload = makePayload({ arms: [zeroUnpricedArm] });
    const md = buildStudyValueBriefMarkdown(study, payload);
    expect(md.ok).toBe(true);
    if (md.ok) {
      expect(md.markdown).toContain('| fast-only-arm | unknown | unknown | unpriced |');
      expect(md.markdown).not.toContain('$0.000');
    }
  });

  it('gates Markdown Value Brief export with G2 non-productivity linter and includes dispatch counts + WebFetch flags', () => {
    const study = makeStudy();
    const clean = buildStudyValueBriefMarkdown(study, makePayload());
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.markdown).toContain('Layer 1');
      expect(clean.markdown).toContain('Layer 2');
      expect(clean.markdown).toContain('Layer 3');
      expect(clean.markdown).toContain('Layer 4');
      expect(clean.markdown).toContain('unknown');
      expect(clean.markdown).toContain('never summed');
      expect(clean.markdown).toContain('WebFetch');
      expect(clean.markdown).toContain('fix-parser-edge-case');
      expect(clean.markdown).toContain('1.80/trial');
      expect(clean.markdown).not.toMatch(/unpriced-byo[^\n]*\$0(\.00)?/);
    }

    const blocked = buildStudyValueBriefMarkdown(
      study,
      makePayload(),
      'This rollout saves 4 hours per week and delivers 2x more productive engineering velocity.'
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.violations.length).toBeGreaterThan(0);
      expect(blocked.error).toMatch(/G2|productivity/i);
    }
  });
});

describe('StudyReadoutView customer metrics', () => {
  const study = makeStudy({
    metrics: [
      {
        schema_version: 1,
        template_id: 'acceptance',
        name: 'accepted_orders',
        description: 'Fraction of orders accepted',
        direction: 'higher_is_better',
        kind: 'side',
        range: [0, 1],
        unit: null,
        source: 'tests',
      },
      {
        schema_version: 1,
        template_id: 'latency',
        name: 'latency',
        description: 'Time to validate an order',
        gating_threshold: 0,
        direction: 'lower_is_better',
        kind: 'gating',
        range: [0, 1],
        unit: 's',
        source: 'collector',
      },
    ],
  });
  const candidate = {
    runId: 'job-1-candidate',
    comparison: 'job-1',
    verdict: 'safe',
    costUsd: null,
    evidence: {
      revision: 6,
      suiteDigest: LOCK_DIGEST,
      arm: 'candidate',
      passRate: 0.9,
      baselineRate: 0.7,
      delta: 0.2,
      low: 0.05,
      high: 0.35,
      tasks: [],
    },
  };
  const orders = {
    name: 'accepted_orders',
    baselineMean: 0.85,
    candidateMean: 0.75,
    delta: -0.1,
    low: -0.24,
    high: 0.04,
    tasks: 4,
    baselineTrials: 16,
    candidateTrials: 19,
  };
  const render = (run: StudyReadoutRun, spec = study) =>
    renderToStaticMarkup(<StudyReadoutView study={spec} loadState={{ kind: 'partial', runs: [run] }} />);

  const isolated = {
    trials: 4,
    harness: 'claude-code',
    harnessVersion: null,
    modelService: null,
    destinationModels: [],
    gatewayVerifiedTrials: 0,
    policyDigestPrefix: null,
    skills: [],
    mcpServers: [],
    mcpUsage: null,
  };
  const sdkPackage = 'example-sdk==1.2.3';
  const runtimeImageDigest = 'sha256:' + 'd'.repeat(64);
  const sdk = { ...isolated, sdkPackage, runtimeImageDigest };
  const control = {
    runId: candidate.comparison,
    comparison: candidate.comparison,
    verdict: 'incomplete',
    costUsd: null,
    observedSetup: { ...isolated, absentSdkPackage: sdkPackage },
  };
  const service = {
    name: 'system-ai-genie_one_mcp',
    trials: 2,
    tools: [
      { name: 'ontology_search', trials: 2 },
      { name: 'ontology_get_asset_info', trials: 1 },
    ],
  };
  const scoped = {
    ...isolated,
    harness: 'codex',
    ontologyReadOnly: true as const,
    mcpServers: [service.name],
    mcpUsage: { knownTrials: 3, usedTrials: 2, services: [service] },
  };

  it.each([true, false])('separates SDK setup from the control check without implying use (guided %s)', (guided) => {
    const runs = [{ ...candidate, observedSetup: sdk }, control];
    const html = renderToStaticMarkup(
      <StudyReadoutView guided={guided} study={study} loadState={{ kind: 'partial', runs }} />
    );
    expect(html).toContain('Claude Code control · absence check for example-sdk==1.2.3');
    expect(html).toContain('Claude Code with example-sdk==1.2.3 configured');
    expect(html).toContain(runtimeImageDigest);
    expect(html).toContain('Package presence or absence and actual SDK use remain unverified');
    expect(html).not.toContain('observed-paired-rates');
    expect(
      render({
        ...candidate,
        observedSetup: { ...sdk, runtimeImageDigest: 'private.cap_images.build@' + runtimeImageDigest },
      })
    ).not.toMatch(/cap_images|example-sdk/);
  });

  it('counts ontology trials once, separating missing records, unrelated calls and Genie answers', () => {
    const html = render({ ...candidate, observedSetup: scoped });
    expect(html).toContain('Codex with Unity Ontology read-only access configured');
    expect(html).toContain('Unity Ontology calls recorded in 2 of 3 trials with tool records');
    expect(html).toContain('do not confirm a Genie answer');
    expect(html).not.toContain('Codex with Genie One');
    expect(render({ ...candidate, observedSetup: { ...scoped, mcpUsage: null } })).toContain(
      'Unity Ontology calls unknown'
    );
    const genie = { name: 'genie_ask', trials: 2 };
    const calls = (tools: typeof service.tools) =>
      render({
        ...candidate,
        observedSetup: {
          ...scoped,
          mcpUsage: { ...scoped.mcpUsage, services: [{ ...service, tools }] },
        },
      });
    expect(calls([genie])).toContain('Unity Ontology calls recorded in 0 of 3');
    const mixedCalls = calls([genie, service.tools[1]]);
    expect(mixedCalls).toContain('ontology_get_asset_info in 1 trial');
    expect(mixedCalls).not.toContain('Unity Ontology calls recorded in 2');
  });

  it('labels the two measured configurations even when the standalone run has no prior baseline', () => {
    const raw = {
      trials: 25,
      harness: 'claude-code',
      harnessVersion: '2.1.312',
      modelService: 'demo.cap_gateway.coding_sonnet_eval',
      destinationModels: ['claude-sonnet-5-5'],
      gatewayVerifiedTrials: 25,
      policyDigestPrefix: 'b'.repeat(12),
      skills: [],
      mcpServers: [],
      mcpUsage: { knownTrials: 25, usedTrials: 0, services: [] },
    };
    const current: StudyReadoutRun = {
      runId: 'job-1',
      comparison: 'job-1',
      verdict: 'incomplete',
      costUsd: 1.3,
      observedSetup: { ...raw, noPriorBaseline: true },
    };
    const withTool: StudyReadoutRun = {
      ...candidate,
      runId: 'job-1-research',
      costUsd: 3.67,
      verdict: 'inconclusive',
      evidence: { ...candidate.evidence, arm: 'research', passRate: 1, baselineRate: 1, delta: 0, low: 0, high: 0 },
      observedSetup: {
        ...raw,
        mcpServers: ['system-ai-genie_one_mcp'],
        policyDigestPrefix: 'a'.repeat(12),
        mcpUsage: {
          knownTrials: 25,
          usedTrials: 25,
          services: [{ name: 'system-ai-genie_one_mcp', trials: 25, tools: [{ name: 'genie_ask', trials: 25 }] }],
        },
      },
    };
    const output = (runs: StudyReadoutRun[]) =>
      renderToStaticMarkup(<StudyReadoutView study={study} loadState={{ kind: 'partial', runs }} />);
    const html = output([withTool, current]);
    const conversation = renderToStaticMarkup(
      <StudyReadoutView guided study={study} loadState={{ kind: 'partial', runs: [withTool, current] }} />
    );
    expect(conversation).toContain('Both setups averaged 100.0%');
    expect(conversation).toContain('The comparison is inconclusive.');
    expect(conversation).toContain('Individual task results could still differ.');
    expect(conversation).not.toContain('Pass rates matched on');
    expect(conversation).not.toContain('passed 25/25');
    const tasks = Array.from({ length: 5 }, (_, i) => ({
      name: `case-${i}`,
      checksum: String(i).repeat(64),
      metrics: [],
      pairedOutcome: { currentPassed: 5, currentTrials: 5, passed: 5, trials: 5 },
    }));
    const tie = output([{ ...withTool, evidence: { ...withTool.evidence!, tasks } }, current]);
    expect(tie).toContain('current passed 25/25 trials and research passed 25/25');
    expect(tie.match(/>5\/5<\/td>/g)).toHaveLength(10);
    expect(tie).toContain('case-4');
    expect(tie).toContain('does not confirm a completed answer');
    const coverage = tasks.map(({ name, checksum, metrics }) => ({ name, checksum, metrics }));
    const legacy = output([
      { ...withTool, evidence: { ...withTool.evidence!, tasks: coverage } },
      {
        ...current,
        verdict: 'safe',
        observedSetup: raw,
        evidence: { ...candidate.evidence, arm: 'current', tasks: coverage },
      },
    ]);
    expect(legacy).toContain('These records show coverage only');
    expect(legacy).toContain('case-0');
    expect(legacy).not.toContain('passed 25/25');
    expect(conversation).toContain('does not confirm a completed answer');
    expect(conversation).toContain('Download report');
    expect(conversation).not.toMatch(/step\s*\d/i);
    const stale = renderToStaticMarkup(
      <StudyReadoutView
        guided
        focusRun="job-2"
        study={study}
        loadState={{ kind: 'partial', runs: [withTool, current] }}
      />
    );
    expect(stale).toContain('No matching measurement is available yet');
    expect(stale).not.toContain('Both setups averaged');
    expect(html).toContain('Same measured pass rate');
    expect(html).toContain('Claude Code without MCP tools or skills');
    expect(html.indexOf('Claude Code without')).toBeLessThan(html.indexOf('Claude Code with Genie One'));
    expect(html).toContain('Claude Code with Genie One');
    expect(html).toContain('demo.cap_gateway.coding_sonnet_eval');
    expect(html).toContain('claude-sonnet-5-5');
    expect(html).toContain('0 of 25 observed trials');
    expect(html).toContain('25 of 25 observed trials');
    expect(html).toContain('incomplete standalone verdict');
    expect(html).toContain('does not confirm a completed answer');
    expect(output([{ ...withTool, verdict: 'broken' }, current])).not.toContain('observed-paired-rates');
    expect(output([withTool, { ...current, observedSetup: raw }])).not.toContain('observed-paired-rates');
    expect(output([{ ...withTool, runId: 'job-1-wrong' }, current])).not.toContain('observed-paired-rates');
    expect(output([withTool, { ...current, observedSetup: undefined }])).not.toContain('observed-paired-rates');
    expect(output([withTool])).not.toContain('observed-paired-rates');
    expect(output([withTool, { ...current, runId: 'job-2', comparison: 'job-2' }])).not.toContain(
      'observed-paired-rates'
    );
    expect(
      output([{ ...withTool, observedSetup: { ...raw, mcpServers: null, skills: null, mcpUsage: null } }])
    ).not.toContain('without MCP tools');
  });

  it('shows matched grader counts separately from tool completion and withholds inconsistent examples', () => {
    const setup = {
      trials: 2,
      harness: 'codex',
      harnessVersion: null,
      modelService: null,
      gatewayVerifiedTrials: 0,
      destinationModels: [],
      policyDigestPrefix: null,
      skills: [],
      mcpServers: [],
      mcpUsage: null,
    };
    const current = {
      runId: 'job-1',
      comparison: 'job-1',
      verdict: 'incomplete',
      costUsd: null,
      observedSetup: { ...setup, noPriorBaseline: true },
    };
    const tasks = [
      {
        name: 'repo/a',
        checksum: 'a'.repeat(64),
        metrics: [],
        pairedOutcome: { currentPassed: 0, currentTrials: 1, passed: 1, trials: 2 },
      },
      {
        name: 'repo/b',
        checksum: 'b'.repeat(64),
        metrics: [],
        pairedOutcome: { currentPassed: 1, currentTrials: 1, passed: 1, trials: 1 },
      },
    ];
    const show = () => {
      const run = {
        ...candidate,
        observedSetup: { ...setup, trials: 3 },
        evidence: { ...candidate.evidence, passRate: 0.75, baselineRate: 0.5, delta: 0.25, tasks },
      };
      const result = parseStudyReadoutResponse(
        { state: 'partial', studyId: study.study_id, runs: [current, run] },
        study.study_id
      );
      if (result.state !== 'partial') throw new Error('Expected readout');
      return renderToStaticMarkup(
        <StudyReadoutView study={study} guided loadState={{ kind: 'partial', runs: result.runs }} />
      );
    };
    const html = show();
    expect(html).toContain('Matched examples · 2 shared tasks');
    expect(html).toContain('current passed 1/2 trials and candidate passed 2/3');
    expect(html).toMatch(/>0\/1<\/td>.*>1\/2<\/td>/);
    expect(html).toContain('Final deliverables and completed tool responses are unavailable');
    tasks[0].pairedOutcome.passed = 3;
    expect(show()).toContain('Verified per-task outcomes are unavailable');
    tasks[0].pairedOutcome.passed = 1;
    tasks[0].name = 'https://example.invalid';
    expect(show()).not.toMatch(/example.invalid|Matched examples/);
  });

  it('offers the JSON download only for matched results from the verified revision', () => {
    expect(render(candidate)).toContain('Download results');
    expect(render(candidate, { ...study, study_lock_digest: null })).not.toContain('Download results');
    expect(render(candidate, { ...study, revision_num: 7 })).not.toContain('Download results');
    const unavailable: StudyReadoutLoadState[] = [
      { kind: 'partial', runs: [] },
      { kind: 'loading' },
      { kind: 'unavailable' },
      { kind: 'confirmed_empty' },
      { kind: 'query_failed', error: 'private' },
    ];
    for (const loadState of unavailable) {
      const html = renderToStaticMarkup(<StudyReadoutView study={study} loadState={loadState} />);
      expect(html).not.toContain('Download results');
    }
  });

  it('downloads the projected JSON as a local file and releases its URL', async () => {
    captureDownload.mockClear();
    render(candidate);
    const link = { click: vi.fn(), href: '', download: '' };
    const createObjectURL = vi.fn<(file: Blob) => string>().mockReturnValue('blob:results');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    vi.stubGlobal('document', { createElement: () => link });
    vi.stubGlobal('window', { setTimeout: (release: () => void) => release() });
    try {
      captureDownload.mock.calls[0][0]();
      expect(link.click).toHaveBeenCalledOnce();
      expect(link.href).toBe('blob:results');
      expect(link.download).toBe('study-results-r6-v1.json');
      const file = createObjectURL.mock.calls[0][0];
      expect(file.type).toBe('application/json');
      expect(JSON.parse(await file.text())).toEqual(studyResultsV1(study, { kind: 'partial', runs: [candidate] }));
      expect(revokeObjectURL).toHaveBeenCalledWith(link.href);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  async function downloadReport(runs: StudyReadoutRun[], json = false, spec = study) {
    const capture = json ? captureDownload : captureReport;
    capture.mockClear();
    renderToStaticMarkup(<StudyReadoutView guided study={spec} loadState={{ kind: 'partial', runs }} />);
    const link = { click: vi.fn(), download: '', href: '' };
    const createObjectURL = vi.fn<(blob: Blob) => string>().mockReturnValue('blob:report');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('document', { createElement: () => link });
    vi.stubGlobal('window', { setTimeout: (fn: () => void) => fn() });
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    try {
      capture.mock.calls[0][0]();
      const report = await createObjectURL.mock.calls[0][0].text();
      expect(link.download).toBe(json ? 'study-results-r6-v1.json' : 'study-results-r6-v1.txt');
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:report');
      return report;
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it('uses projected acceptance and case counts in the UI and text report without exporting the private design', async () => {
    const names = ['private-a', 'private-b'];
    const tasks = names.map((name, i) => ({
      name,
      checksum: String(i).repeat(64),
      metrics: ['latency'],
      pairedOutcome: { currentTrials: 2, trials: 2, currentPassed: i ? 2 : 0, passed: i ? 1 : 2 },
    }));
    const spec = makeStudy({
      metrics: study.metrics,
      arms_plan: { ...study.arms_plan!, attempts: 2, arms: [{ name: 'candidate' }] },
      claims_matrix: {
        sealed_suite_digest: LOCK_DIGEST,
        rows: names.map((task_slug) => ({
          ...study.claims_matrix!.rows[0],
          task_slug,
          prompt_goal: 'Check export ' + task_slug,
          required_metrics: ['latency'],
        })),
      },
      value_card: {
        ...study.value_card!,
        planned_attempts: 2,
        business_outcome: {
          measure: 'Correct exports',
          unit: 'weekly export',
          decision: 'Private release decision',
          guardrail: 'Private guardrail',
          evidence_needed: 'Private correction records',
          primary_cases: names,
          target_percent: 75,
        },
      },
    });
    const evidence = {
      ...candidate.evidence,
      runtimeDigest: CARD_DIGEST,
      tasks,
      baselineRate: 0.5,
      passRate: 0.75,
      delta: 0.25,
    };
    const runs = [
      { ...control, observedSetup: { ...isolated, noPriorBaseline: true as const } },
      { ...candidate, costUsd: 0.075, observedSetup: isolated, evidence },
    ];
    const html = renderToStaticMarkup(<StudyReadoutView study={spec} loadState={{ kind: 'partial', runs }} />);
    const report = await downloadReport(runs, false, spec);
    for (const view of [html, report]) {
      expect(view).toContain('Correct exports');
      expect(view).toContain('Current · 50.0% · 2 of 4 attempts accepted · Below target');
      expect(view).toContain('Candidate · 75.0% · 3 of 4 attempts accepted · Target met');
      expect(view).toContain('Recorded model cost per acceptance · unavailable');
      expect(view).toContain('Recorded model cost per acceptance · $0.025');
      expect(view).toContain('2 primary cases · 0 other cases excluded');
      expect(view).toContain('+25.0 percentage points');
      expect(view).toContain('1 higher · 1 lower · 0 tied');
      expect(view).toContain('Meeting it does not change the accepted baseline');
    }
    expect(html).toContain('Private guardrail');
    expect(html).toContain('Private correction records');
    expect(report).not.toMatch(/private/i);
    expect(render(candidate, spec)).not.toContain('Correct exports');
    spec.arms_plan = { ...spec.arms_plan!, arms: [], baseline_only: true };
    const outcome = spec.value_card!.business_outcome!;
    delete outcome.target_percent;
    outcome.primary_cases = [names[0]];
    const first = await downloadReport(
      [
        {
          ...control,
          observedSetup: isolated,
          verdict: 'measured',
          costUsd: 2,
          evidence: {
            ...evidence,
            arm: 'current',
            baselineRate: null,
            delta: null,
            passRate: 0.5,
            low: null,
            high: null,
            tasks: tasks.map(({ name, checksum, metrics }, i) => ({
              name,
              checksum,
              metrics,
              standaloneOutcome: { passed: i ? 2 : 0, trials: 2 },
            })),
          },
        },
      ],
      false,
      spec
    );
    expect(first).toContain('Current · 0.0% · 0 of 2 attempts accepted');
    expect(first).toContain('1 primary case · 1 other case excluded');
    expect(first).toContain('Recorded model cost per acceptance · unavailable');
    expect(first).not.toMatch(/target|Candidate minus current|cases · \d+ higher/i);
  });

  function ontologyComparison() {
    const usage = { knownTrials: 70, usedTrials: 0, services: [] };
    const tasks = Array.from({ length: 14 }, (_, i) => ({
      name: `case-${i}`,
      checksum: i.toString(16).repeat(64),
      metrics: [],
      pairedOutcome: { currentTrials: 5, trials: 5, currentPassed: i < 13 ? 5 : 0, passed: i < 13 ? 5 : 0 },
    }));
    return [
      {
        ...control,
        observedSetup: {
          ...isolated,
          harness: scoped.harness,
          trials: 70,
          noPriorBaseline: true as const,
          mcpUsage: usage,
        },
      },
      {
        ...candidate,
        verdict: 'inconclusive',
        observedSetup: { ...scoped, trials: 70, mcpUsage: usage },
        evidence: { ...candidate.evidence, tasks, passRate: 65 / 70, baselineRate: 65 / 70, delta: 0, low: 0, high: 0 },
      },
    ] as const;
  }

  it('flags the unused capability beside the tied scores and in both downloads', async () => {
    const runs = [...ontologyComparison()];
    const views = [true, false].map((guided) =>
      renderToStaticMarkup(<StudyReadoutView guided={guided} study={study} loadState={{ kind: 'partial', runs }} />)
    );
    const summary = 'Unity Ontology was configured but unused (0 of 70 candidate trials).';
    const report = await downloadReport(runs);
    for (const view of views) {
      expect(view.match(/role="status" aria-label="Candidate MCP use"/g)).toHaveLength(1);
      expect(view.indexOf(summary)).toBeLessThan(view.indexOf('Your metrics compared with current'));
    }
    for (const output of [...views, report]) {
      expect(output).toContain('Current passed 65/70 trials and the candidate passed 65/70');
      expect(output).toContain(summary);
      expect(output).toContain('Tool records are complete');
      expect(output).toContain('cannot show whether using this tool helps');
      expect(output).toContain('locally supplied definitions or offline-only instructions');
      expect(output).toContain('Retest both setups on tasks that need a lookup and verify the calls');
    }
    expect(report).toContain('Both setups averaged 92.9%. The comparison is inconclusive. ' + summary);
    const json: unknown = JSON.parse(await downloadReport(runs, true));
    const results = studyResultsV1(study, { kind: 'partial', runs });
    expect(json).toEqual(results);
    expect(results?.runs[1].mcpInterpretation?.guidance).toContain('offline-only');
    expect(json).toMatchObject({
      runs: [
        { verdict: 'incomplete' },
        {
          verdict: 'inconclusive',
          evidence: { passRate: 65 / 70, baselineRate: 65 / 70, delta: 0, low: 0, high: 0 },
          mcpInterpretation: { status: 'unused', summary },
        },
      ],
    });
  });

  it('keeps a regression and metric trade-off visible and never promotes an old warning to a pending result', async () => {
    const [base, arm] = ontologyComparison();
    const runs = [
      base,
      {
        ...arm,
        verdict: 'worse',
        evidence: { ...arm.evidence, tasks: [], passRate: 58 / 70, delta: -0.1, low: -0.16, high: -0.04 },
        comparisonMetrics: [orders],
      },
    ];
    const show = (focusRun?: string) =>
      renderToStaticMarkup(
        <StudyReadoutView guided focusRun={focusRun} study={study} loadState={{ kind: 'partial', runs }} />
      );
    const html = show();
    expect(html).toContain('Check the trade-off');
    for (const output of [html, await downloadReport(runs)]) {
      expect(output).toContain('10.0 percentage points lower');
      expect(output).toContain('worse');
      expect(output).toContain('configured but unused');
    }
    const pending = show('job-2').split('Another measurement')[0];
    expect(pending).toContain('No matching measurement');
    expect(pending).not.toMatch(/configured but unused|Candidate MCP use/);
  });

  it('distinguishes partial records and domain discovery from verified lookup in the UI and report', async () => {
    const [base, arm] = ontologyComparison();
    for (const [knownTrials, tool, expected] of [
      [35, 'genie_ask', 'use of Unity Ontology is unverified'],
      [35, 'ontology_list_domains', 'Search and asset lookup remain unverified'],
      [70, 'ontology_list_domains', 'No search or asset lookup was recorded'],
      [70, 'ontology_search', 'Unity Ontology search or asset lookup was recorded'],
    ] as const) {
      const services = [{ ...service, tools: [{ name: tool, trials: 2 }] }];
      const observedSetup = { ...arm.observedSetup, mcpUsage: { knownTrials, usedTrials: 2, services } };
      const runs = [base, { ...arm, observedSetup }];
      const html = renderToStaticMarkup(
        <StudyReadoutView guided study={study} loadState={{ kind: 'partial', runs }} />
      );
      for (const output of [html, await downloadReport(runs)]) {
        expect(output).toContain(expected);
        expect(output).not.toContain('configured but unused');
        if (knownTrials === 35) expect(output).toContain('Tool records cover 35 of 70');
        if (tool === 'ontology_search') {
          expect(output).toContain('does not confirm a successful answer');
          expect(output).not.toContain('offline-only');
        }
      }
    }
  });

  it('explains an all-attempt setup failure in the UI and downloads without reporting zero performance', async () => {
    const failure = {
      ...scoped,
      trials: 140,
      destinationModels: [],
      gatewayVerifiedTrials: 0,
      mcpUsage: null,
      startupFailure: 'ontology_discovery' as const,
    };
    const run = { ...candidate, verdict: 'incomplete', evidence: undefined, observedSetup: failure };
    const runs = [run, control];
    const html = renderToStaticMarkup(<StudyReadoutView guided study={study} loadState={{ kind: 'partial', runs }} />);
    for (const output of [html, await downloadReport(runs)]) {
      expect(output).toContain('verify the required Unity Ontology tools');
      expect(output).toContain('All 140 recorded attempts');
      expect(output).not.toMatch(/0\.0%|Unity Ontology calls unknown|Measured change/);
    }
    const exportRun = (value: StudyReadoutRun) => studyResultsV1(study, { kind: 'partial', runs: [value] })?.runs[0];
    expect(exportRun(run)?.observedSetup?.startupFailure).toBe('ontology_discovery');
    for (const conflict of [
      { ...run, verdict: 'safe' },
      { ...run, evidence: candidate.evidence },
      { ...run, observedSetup: { ...failure, gatewayVerifiedTrials: 1, destinationModels: ['model'] } },
      { ...run, observedSetup: { ...isolated, startupFailure: 'ontology_discovery' as const } },
    ])
      expect(exportRun(conflict)?.observedSetup?.startupFailure).toBeUndefined();
  });

  it('limits tool counts to MCP calls in the guided summary and report', async () => {
    const usage = { knownTrials: 3, usedTrials: 0, services: [] };
    const runs = [{ ...candidate, observedSetup: { ...sdk, mcpUsage: usage } }, control];
    const html = renderToStaticMarkup(<StudyReadoutView guided study={study} loadState={{ kind: 'partial', runs }} />);
    for (const output of [html, await downloadReport(runs)]) {
      expect(output).toContain('MCP calls recorded in 0 of 3 trials with tool records');
      expect(output).not.toMatch(/Tools called in|Tool calls observed in/);
    }
  });

  it('offers a readable report made from the same safe aggregate projection as JSON', async () => {
    const evidence = {
      ...candidate.evidence,
      tasks: [{ name: '/private/example', checksum: 'unpublished', metrics: ['private_score'] }],
    };
    const runs = [
      { ...candidate, evidence, observedSetup: sdk },
      control,
      { ...candidate, runId: 'job-2-candidate', comparison: 'job-2', observedSetup: scoped },
    ];
    const report = await downloadReport(runs);
    expect(report).toContain('No baseline was changed');
    expect(report).toContain('Estimated cost unavailable');
    expect(report).toContain('1 observed task · Mean task pass rate 90.0%');
    expect(report).toContain('SDK configured · example-sdk==1.2.3');
    expect(report).toContain(runtimeImageDigest);
    expect(report).toContain('SDK absence check configured for example-sdk==1.2.3');
    expect(report).toContain('Unity Ontology calls recorded in 2 of 3 trials');
    expect(report).toContain('MCP calls recorded in 2 of 3 trials with tool records');
    expect(report).toContain('do not confirm a Genie answer');
    expect(report).not.toMatch(/private|unpublished|step\s*\d/i);
  });

  const pilot = (offset = false) => {
    const tasks = Array.from({ length: 8 }, (_, i) => ({
      name: `pilot-case-${i}`,
      checksum: String(i).repeat(64),
      metrics: [],
      pairedOutcome: {
        currentTrials: 2,
        trials: 2,
        currentPassed: i < 6 ? 2 : 1,
        passed: offset ? (i === 6 ? 0 : 2) : i < 6 ? 2 : 1,
      },
    }));
    const evidence = { ...candidate.evidence, tasks, passRate: 0.875, baselineRate: 0.875, delta: 0, low: 0, high: 0 };
    return [
      { ...control, observedSetup: { ...control.observedSetup, trials: 16, noPriorBaseline: true as const } },
      { ...candidate, observedSetup: { ...sdk, trials: 16 }, verdict: 'inconclusive', evidence },
    ] as const;
  };

  it('explains the SDK pilot tie in both views and the report while preserving the measured zeros in JSON', async () => {
    const [base, arm] = pilot();
    const tiedMetric = { ...orders, candidateMean: orders.baselineMean, delta: 0, low: 0, high: 0 };
    const runs = [base, { ...arm, comparisonMetrics: [tiedMetric] }];
    const state = { kind: 'partial' as const, runs };
    const views = [true, false].map((guided) =>
      renderToStaticMarkup(<StudyReadoutView guided={guided} study={study} loadState={state} />)
    );
    for (const output of [...views, await downloadReport(runs)]) {
      expect(output).toContain('Pass rates matched on all 8 shared tasks');
      expect(output).toContain('Current passed 14/16 trials and the candidate passed 14/16');
      expect(output).toContain('cannot tell us which setup is better');
      expect(output).toContain('Retest both setups');
      expect(output).toContain('These results cannot support a reliable interval');
      expect(output).toMatch(/too narrow to interpret/i);
      expect(output).toContain('SDK availability');
      expect(output).toContain('actual SDK use remain unverified');
      expect(output).toContain('example-sdk==1.2.3');
      expect(output).toContain('absence check');
      expect(output).not.toMatch(/95% interval 0(?:\.0)? to 0/);
    }
    expect(views[0]).toContain('87.5% vs 87.5% · Inconclusive');
    const result = studyResultsV1(study, state)?.runs[1];
    expect(result?.evidence).toMatchObject({ delta: 0, low: 0, high: 0 });
    expect(result?.comparisonMetrics?.[0]).toMatchObject({ delta: 0, low: 0, high: 0 });
  });

  it('never infers equal task rates from a tie, even when the interval is zero', async () => {
    const [base, arm] = pilot(true);
    const runs = [base, arm];
    const show = () =>
      renderToStaticMarkup(<StudyReadoutView guided study={study} loadState={{ kind: 'partial', runs }} />);
    for (const output of [show(), await downloadReport(runs)]) {
      expect(output).toContain('Gains on some tasks offset losses on others');
      expect(output).not.toContain('Pass rates matched on');
    }
    arm.evidence.tasks[6].pairedOutcome.trials = 3;
    const unequalTrials = show();
    expect(unequalTrials).toContain('Individual task results could still differ.');
    expect(unequalTrials).not.toMatch(/Gains on some tasks|Pass rates matched on/);
  });

  it.each([
    { delta: 0, low: -0.25, high: 0.25, ui: '-25.0 to +25.0', report: '-25.0 to 25.0' },
    { delta: 0.125, low: 0.125, high: 0.125, ui: '+12.5 to +12.5', report: '12.5 to 12.5' },
    { delta: 0.125, low: 0, high: 0, ui: '0.0 to 0.0', report: '0.0 to 0.0' },
  ])(
    'preserves interval formatting for delta $delta and bounds $low to $high',
    async ({ delta, low, high, ui, report }) => {
      const [base, arm] = pilot(true);
      const evidence = { ...arm.evidence, tasks: [], passRate: 0.875 + delta, delta, low, high };
      const runs = [base, { ...arm, evidence }];
      const html = renderToStaticMarkup(
        <StudyReadoutView guided study={study} loadState={{ kind: 'partial', runs }} />
      );
      const text = await downloadReport(runs);
      expect(html).toContain(`95% interval ${ui} points`);
      expect(text).toContain(`95% interval ${report} points`);
      for (const output of [html, text]) {
        if (delta) expect(output).toContain('12.5 percentage points higher');
        expect(output).not.toMatch(/This tie|Pass rates matched on|Gains on some tasks/);
      }
    }
  );

  it('projects only aggregate evidence with zeroes and withheld scores distinct in JSON v1', () => {
    const evidence = {
      ...candidate.evidence,
      passRate: 0,
      tasks: [{ name: '/private/task', checksum: 'private-checksum', metrics: ['private-key'] }],
      runtimeDigest: DRIFT_DIGEST,
    };
    const score = { ...orders, baselineMean: 0, candidateMean: 0, delta: 0, low: null, high: null, extra: 'private' };
    const run = { ...candidate, evidence, comparisonMetrics: [score], prompt: 'private' };
    const result = studyResultsV1(study, { kind: 'partial', runs: [run] });
    expect(result?.version).toBe(1);
    expect(result?.revision).toBe(6);
    expect(result?.metrics).toEqual([
      { name: 'accepted_orders', unit: null, direction: 'higher_is_better' },
      { name: 'latency', unit: 's', direction: 'lower_is_better' },
    ]);
    expect(result?.runs[0]).toMatchObject({
      runId: candidate.runId,
      verdict: 'safe',
      costUsd: null,
      evidence: { passRate: 0, observedTasks: 1 },
      comparisonMetrics: [
        {
          name: 'accepted_orders',
          baselineMean: 0,
          candidateMean: 0,
          delta: 0,
          low: null,
          high: null,
          tasks: 4,
          candidateTrials: 19,
          baselineTrials: 16,
        },
        { name: 'latency', candidateMean: null, delta: null, tasks: null },
      ],
      pair: null,
      referenceMetrics: null,
    });
    const json = JSON.stringify(result);
    for (const excluded of [
      'private',
      '@example.com',
      study.study_id,
      LOCK_DIGEST,
      DRIFT_DIGEST,
      'Fraction of orders',
      'pytest',
      'prompt',
    ]) {
      expect(json).not.toContain(excluded);
    }
    expect(studyResultsV1(study, { kind: 'partial', runs: [{ ...run, runId: '/private/task' }] })).toBeNull();
  });

  it('preserves reference provenance and coverage without exporting a historical comparison', () => {
    const baseline = { ...study, arms_plan: { ...study.arms_plan!, baseline_only: true as const, arms: [] } };
    const run = {
      ...candidate,
      runId: 'job-1',
      verdict: 'measured',
      costUsd: 0,
      evidence: { ...candidate.evidence, arm: 'current' },
      referenceMetrics: [{ name: 'latency', mean: 0, observed: 3, eligible: 4 }],
    };
    const result = studyResultsV1(baseline, { kind: 'partial', runs: [{ ...run, referenceAfterExclusion: true }] });
    expect(result?.runs[0]).toMatchObject({
      originalReference: false,
      referenceAfterExclusion: true,
      costUsd: 0,
      verdict: 'measured',
      evidence: { baselineRate: null, delta: null, low: null, high: null },
      referenceMetrics: [{ mean: null, observed: null, eligible: null }, ...run.referenceMetrics],
      comparisonMetrics: null,
      pair: null,
    });
    expect(
      studyResultsV1(baseline, { kind: 'partial', runs: [{ ...run, originalReference: true }] })?.runs[0]
        .originalReference
    ).toBe(true);
  });

  it('keeps a falling business metric visible when the suite pass rate rises', () => {
    const latency = { ...orders, name: 'latency', low: null, high: null };
    const html = render({ ...candidate, comparisonMetrics: [latency, orders] });
    expect(html).toContain('Suite pass rate 90.0% against 70.0% for current · +20.0 percentage points');
    expect(html).toContain('Check the trade-off · accepted orders.');
    expect(html).not.toContain('Check the trade-off · latency');
    expect(html.indexOf('study-comparison-metrics')).toBeLessThan(html.indexOf('claim-coverage'));
    expect(html).toContain('Decision unresolved');
    const rows = html.split('</tr>');
    const business = rows.find((r) => r.includes('accepted_orders'));
    expect(business).toContain('Report only · Higher is better');
    expect(business).toMatch(/85\.0%.*16 trials.*75\.0%.*19 trials.*−10\.0 pp.*\[−24\.0, \+4\.0 pp\].*>4</);
    const required = rows.find((r) => r.includes('latency'));
    expect(required).toContain('Required · Lower is better');
    expect(required).toMatch(/0\.85 s.*0\.75 s.*−0\.10 s.*Unavailable/);
    expect(html).not.toMatch(/overall win|overall improvement/i);
  });

  it('shows each missing result explicitly without guessing from a task or the suite verdict', () => {
    expect(render(candidate).match(/Comparison unavailable/g)).toHaveLength(2);
    expect(render({ ...candidate, evidence: undefined })).toContain('Metric evidence unavailable');
    expect(render({ ...candidate, comparisonMetrics: [] }).match(/Comparison unavailable/g)).toHaveLength(2);
    const partial = render({ ...candidate, comparisonMetrics: [orders] });
    expect(partial.match(/Comparison unavailable/g)).toHaveLength(1);
    expect(partial).toContain('−10.0 pp');
    expect(partial).not.toContain('0.00 s');
  });

  it('keeps ordinary metrics separate from current, first measurements and locked direct comparisons', () => {
    const run = { ...candidate, comparisonMetrics: [orders] };
    const current = { ...candidate, runId: 'job-1', evidence: { ...candidate.evidence, arm: 'current' } };
    expect(render(current)).not.toContain('study-comparison-metrics');
    const first = render(
      {
        ...current,
        originalReference: true,
        referenceMetrics: [{ name: 'latency', mean: 0.3, observed: 3, eligible: 4 }],
      },
      { ...study, arms_plan: { ...study.arms_plan!, baseline_only: true, arms: [] } }
    );
    expect(first).toContain('0.3 s · 3/4 eligible trials');
    expect(first).toContain('partial coverage');
    expect(first).toContain('accepted orders');
    expect(first).toContain('Report only · Higher is better');
    expect(first).toContain('Required · Lower is better · At most 0 s per attempt');
    expect(first).toContain('Verified score unavailable');
    expect(first).not.toContain('study-comparison-metrics');
    const direct = render(run, {
      ...study,
      arms_plan: { ...study.arms_plan!, report_pair: { reference: 'older', candidate: 'candidate' } },
    });
    expect(direct).toContain('Direct result unavailable');
    expect(direct).not.toContain('study-comparison-metrics');
    expect(render({ ...run, verdict: 'broken' })).not.toContain('study-comparison-metrics');
  });
});

describe('Studio P5-1: StudyReadoutView UI states (server-backed 4-field partial readout)', () => {
  it('shows the locked regression separately from base verdicts and explains missing coverage', () => {
    const report_pair = { reference: 'sdk-v2', candidate: 'sdk-v3' };
    const study = makeStudy({ arms_plan: { ...makeStudy().arms_plan!, report_pair } });
    const left = { runtime: 'd'.repeat(64), requirements: 'e'.repeat(64), wheelhouse: '', config: '' };
    const pair = {
      ...report_pair,
      id: 'a'.repeat(32),
      referenceRun: 'job-1-sdk-v2',
      candidateRun: 'job-1-sdk-v3',
      left,
      right: { ...left, runtime: 'c'.repeat(64) },
      tasks: 40,
      verdict: 'worse' as const,
      margin: 0.05,
      delta: -0.15,
      low: -0.178,
      high: -0.122,
      metricsUnavailable: false,
      metrics: [
        {
          metric_name: 'acceptance',
          direction: 'higher_is_better' as const,
          unit: null,
          n_tasks: 0,
          baseline_trials: 4,
          cand_trials: 4,
          arm_mean: 1,
          baseline_mean: null,
          ci_status: 'no_baseline' as const,
          ci_low: null,
          ci_high: null,
          delta: null,
        },
      ],
    };
    const base = { runId: pair.referenceRun, comparison: 'job-1', costUsd: null, verdict: 'better' };
    const candidate = { ...base, runId: pair.candidateRun, pair };
    const render = (include: boolean) =>
      renderToStaticMarkup(
        <StudyReadoutView
          study={study}
          loadState={{ kind: 'partial', runs: include ? [base, candidate] : [candidate] }}
        />
      );
    const html = render(true);
    expect(html).toContain('Worse · -15.0 percentage points');
    expect(html).toContain('95% interval -17.8 to -12.2');
    expect(html).toContain('No shared tasks');
    expect(html).toContain('Both requirements files match');
    expect(render(false)).toContain('Direct result unavailable');
    const results = studyResultsV1(study, { kind: 'partial', runs: [base, candidate] });
    expect(results?.runs[1].pair).toEqual({
      referenceRun: pair.referenceRun,
      candidateRun: pair.candidateRun,
      tasks: 40,
      verdict: 'worse',
      margin: 0.05,
      delta: -0.15,
      low: -0.178,
      high: -0.122,
      metrics: [
        {
          name: 'acceptance',
          unit: null,
          direction: 'higher_is_better',
          baselineMean: null,
          candidateMean: null,
          delta: null,
          low: null,
          high: null,
          tasks: 0,
          candidateTrials: 4,
          baselineTrials: 4,
          ciStatus: 'no_baseline',
        },
      ],
    });
    expect(results?.runs[1].verdict).toBe('better');
    const paired = {
      ...pair.metrics[0],
      n_tasks: 2,
      baseline_mean: 1,
      arm_mean: 0.75,
      delta: -0.25,
      ci_low: -0.5,
      ci_high: 0,
      ci_status: 'ok' as const,
    };
    const measured = { ...candidate, pair: { ...pair, metrics: [paired] } };
    const scores = studyResultsV1(study, { kind: 'partial', runs: [base, measured] });
    expect(scores?.runs[1].pair?.metrics?.[0]).toMatchObject({
      baselineMean: 1,
      candidateMean: 0.75,
      delta: -0.25,
      low: -0.5,
      high: 0,
      tasks: 2,
    });
    measured.pair.metricsUnavailable = true;
    expect(studyResultsV1(study, { kind: 'partial', runs: [base, measured] })?.runs[1].pair?.metrics).toBeNull();
    expect(studyResultsV1(study, { kind: 'partial', runs: [candidate] })?.runs[0].pair).toBeNull();
  });

  it('maps observed tasks and missing metrics to claims without inferring a decision', () => {
    const evidence = {
      revision: 6,
      suiteDigest: 'b'.repeat(64),
      arm: 'new',
      passRate: 0.75,
      baselineRate: 0.5,
      delta: 0.25,
      low: -0.1,
      high: 0.6,
      tasks: [{ name: 'repo/fix-parser-edge-case', checksum: 'a'.repeat(64), metrics: ['checks'] }],
    };
    const render = (verdict = 'inconclusive', study = makeStudy()) =>
      renderToStaticMarkup(
        <StudyReadoutView
          study={study}
          loadState={{
            kind: 'partial',
            runs: [{ runId: 'job-1-new', comparison: 'job-1', verdict, costUsd: null, evidence }],
          }}
        />
      );
    const observed = render();
    expect(observed).toContain('1 of 1 planned tasks observed');
    expect(observed).toContain('Missing · diff_line_count');
    expect(observed).toContain('95% interval -10.0 to +60.0 points');
    expect(observed).toContain('/evals?run=job-1-new');
    expect(observed).toContain('Decision unresolved');
    expect(render('incomplete')).not.toContain('claim-coverage');
    const perTask = makeStudy();
    perTask.metrics = ['checks', 'other_required'].map((name) => ({
      name,
      schema_version: 1,
      template_id: name,
      description: name,
      kind: 'gating',
      range: [0, 1],
      source: 'tests',
      direction: 'higher_is_better',
      unit: null,
    }));
    const task = perTask.claims_matrix!.rows[0];
    task.report_only_metrics = [];
    expect(render('inconclusive', perTask)).toContain('Missing · other_required');
    task.required_metrics = ['checks'];
    expect(render('inconclusive', perTask)).not.toContain('Missing metric evidence');
    task.required_metrics = ['other_required'];
    expect(render('inconclusive', perTask)).toContain('Missing · other_required');
    evidence.tasks.push({ ...evidence.tasks[0], checksum: 'c'.repeat(64) });
    const ambiguous = render();
    expect(ambiguous).toContain('0 of 1 planned tasks observed');
    expect(ambiguous).toContain('Multiple task identities');
    evidence.revision = 5;
    expect(render()).not.toContain('claim-coverage');
  });
  it('renders loading, unavailable, confirmed_empty, partial, and query_failed distinctly with honest estimated list cost labels and zero fabricated paired-effect/ROI panels', () => {
    const study = makeStudy();

    // 0. loading
    const htmlLoading = renderToStaticMarkup(<StudyReadoutView study={study} loadState={{ kind: 'loading' }} />);
    expect(htmlLoading).toContain('data-testid="study-readout-loading"');
    expect(htmlLoading).toContain('data-readout-state="loading"');

    // 1. unavailable
    const htmlUnavailable = renderToStaticMarkup(
      <StudyReadoutView
        study={study}
        loadState={{ kind: 'unavailable', reason: 'Study results are not connected yet.' }}
      />
    );
    expect(htmlUnavailable).toContain('data-testid="study-readout-unavailable"');
    expect(htmlUnavailable).toContain('data-readout-state="unavailable"');
    expect(htmlUnavailable).toContain('Study results are not connected yet.');
    expect(htmlUnavailable).not.toContain('study-readout-confirmed-empty');

    // 2. confirmed_empty
    const htmlEmpty = renderToStaticMarkup(<StudyReadoutView study={study} loadState={{ kind: 'confirmed_empty' }} />);
    expect(htmlEmpty).toContain('data-testid="study-readout-confirmed-empty"');
    expect(htmlEmpty).toContain('data-readout-state="confirmed_empty"');
    expect(htmlEmpty).toContain('zero matched evaluation runs');
    expect(htmlEmpty).not.toContain('study-readout-query-failed');

    // 3. partial with priced + unpriced run (costUsd === null -> Cost unavailable or suppressed, NEVER $0, NEVER "Settled cost")
    const htmlPartial = renderToStaticMarkup(
      <StudyReadoutView
        study={study}
        loadState={{
          kind: 'partial',
          runs: [
            { runId: 'job-101', comparison: 'candidate vs current', verdict: 'better', costUsd: 2.34 },
            { runId: 'job-102', comparison: 'byo-arm vs current', verdict: 'inconclusive', costUsd: null },
          ],
        }}
      />
    );
    expect(htmlPartial).toContain('data-testid="study-readout-partial"');
    expect(htmlPartial).toContain('data-readout-state="partial"');
    expect(htmlPartial).toContain('job-101');
    expect(htmlPartial).toContain('job-102');
    expect(htmlPartial).toContain('Estimated list cost');
    expect(htmlPartial).toContain('estimated list costs');
    expect(htmlPartial).toContain('$2.34');
    expect(htmlPartial).toContain('data-cost-unknown="true"');
    expect(htmlPartial).toContain('Cost unavailable or suppressed');
    expect(htmlPartial).not.toContain('$0.00');
    expect(htmlPartial).not.toMatch(/settled cost/i);
    expect(htmlPartial).not.toContain('readout-layer-1');
    expect(htmlPartial).not.toContain('readout-layer-2');
    expect(htmlPartial).not.toContain('readout-layer-3');
    expect(htmlPartial).not.toContain('readout-layer-4');
    expect(htmlPartial).not.toMatch(/\bROI\b|hours saved|productivity gain|NOT FALSIFIED/i);

    // 4. partial when all runs have priced estimated list cost -> sums estimated list cost cleanly
    const htmlPricedPartial = renderToStaticMarkup(
      <StudyReadoutView
        study={study}
        loadState={{
          kind: 'partial',
          runs: [
            { runId: 'job-201', comparison: 'candidate vs current', verdict: 'safe', costUsd: 1.5 },
            { runId: 'job-202', comparison: 'candidate-2 vs current', verdict: 'better', costUsd: 2.25 },
          ],
        }}
      />
    );
    expect(htmlPricedPartial).toContain('$3.75');
    expect(htmlPricedPartial).toContain('Estimated list cost');
    expect(htmlPricedPartial).not.toMatch(/settled cost/i);

    // 5. query_failed (SQL error is never rendered as empty)
    const htmlFailed = renderToStaticMarkup(
      <StudyReadoutView
        study={study}
        loadState={{ kind: 'query_failed', error: 'Warehouse timeout querying harbor_gate_results' }}
        onRefresh={() => {}}
      />
    );
    expect(htmlFailed).toContain('data-testid="study-readout-query-failed"');
    expect(htmlFailed).toContain('data-readout-state="query_failed"');
    expect(htmlFailed).toContain('Warehouse timeout querying harbor_gate_results');
    expect(htmlFailed).toContain('data-testid="study-readout-retry-btn"');
    expect(htmlFailed).not.toContain('study-readout-confirmed-empty');
  });
});
