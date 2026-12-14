import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { StudyCalibrationReceipt, StudySpecRevision } from '../../../../shared/study-types';
import type { GateMetricCiRow } from '@/lib/metric-cis';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'label' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({
      children,
      variant,
      disabled,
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
import { StudyReadoutView } from './StudyReadoutView';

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
    const render = (verdict = 'inconclusive') =>
      renderToStaticMarkup(
        <StudyReadoutView
          study={makeStudy()}
          loadState={{
            kind: 'partial',
            runs: [{ runId: 'job-1-new', comparison: 'job-1', verdict, costUsd: null, evidence }],
          }}
        />
      );
    expect(render()).toContain('1 of 1 planned tasks observed');
    expect(render()).toContain('Missing · diff_line_count');
    expect(render()).toContain('95% interval -10.0 to +60.0 points');
    expect(render()).toContain('/evals?run=job-1-new');
    expect(render()).toContain('Decision unresolved');
    expect(render('incomplete')).not.toContain('claim-coverage');
    evidence.tasks.push({ ...evidence.tasks[0], checksum: 'c'.repeat(64) });
    expect(render()).toContain('0 of 1 planned tasks observed');
    expect(render()).toContain('Multiple task identities');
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
