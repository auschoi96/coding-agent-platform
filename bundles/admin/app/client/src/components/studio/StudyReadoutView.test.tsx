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
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      variant?: string;
      disabled?: boolean;
      className?: string;
      title?: string;
      'data-testid'?: string;
      'data-plan-status'?: string;
      'aria-label'?: string;
      [k: string]: unknown;
    }) {
      const attrs = {
        ...(variant ? { 'data-variant': variant } : {}),
        ...(className ? { className } : {}),
        ...(title ? { title } : {}),
        ...(testId ? { 'data-testid': testId } : {}),
        ...(planStatus ? { 'data-plan-status': planStatus } : {}),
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

  it('formats unpriced settled costs strictly as unknown, never $0, and never sums unpriced models into a total', () => {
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

    const html = renderToStaticMarkup(<StudyReadoutView study={study} loadState={{ kind: 'ready', payload }} />);
    expect(html).toContain('fast-only-arm');
    expect(html).toContain('unknown');
    expect(html).not.toContain('$0.000');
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

describe('Studio P5-1: StudyReadoutView UI states & all 4 layers', () => {
  it('distinguishes unavailable results from loading, error, and confirmed empty states', () => {
    const study = makeStudy();
    const loadingHtml = renderToStaticMarkup(<StudyReadoutView study={study} loadState={{ kind: 'loading' }} />);
    expect(loadingHtml).toContain('data-testid="study-readout-loading"');

    const errorHtml = renderToStaticMarkup(
      <StudyReadoutView
        study={study}
        loadState={{ kind: 'error', error: 'Warehouse unavailable', nextAction: 'Retry later' }}
      />
    );
    expect(errorHtml).toContain('data-testid="study-readout-error"');
    expect(errorHtml).toContain('Warehouse unavailable');

    const unavailableHtml = renderToStaticMarkup(
      <StudyReadoutView study={study} loadState={{ kind: 'unavailable' }} />
    );
    expect(unavailableHtml).toContain('data-testid="study-readout-unavailable"');
    expect(unavailableHtml).toContain('Study Studio is not connected to evaluation results.');
    expect(unavailableHtml).not.toContain('study-readout-empty');
    expect(unavailableHtml).not.toContain('rerun');

    const emptyHtml = renderToStaticMarkup(<StudyReadoutView study={study} loadState={{ kind: 'empty' }} />);
    expect(emptyHtml).toContain('data-testid="study-readout-empty"');
    expect(emptyHtml).toContain('No completed Step 9 evaluation run yet');
  });

  it('renders all 4 layers, pass^k, dispatch counts, WebFetch flags, trust audit, and unpriced=unknown (never summed)', () => {
    const study = makeStudy();
    const html = renderToStaticMarkup(
      <StudyReadoutView study={study} loadState={{ kind: 'ready', payload: makePayload() }} />
    );

    expect(html).toContain('data-testid="study-readout-ready"');
    expect(html).toContain('data-plan-status="match"');
    expect(html).not.toContain('data-testid="plan-check-mismatch-banner"');

    // Layer 1: executive verdict + pass^k
    expect(html).toContain('data-testid="readout-layer-1"');
    expect(html).toContain('candidate');
    expect(html).toContain('70.0%');
    expect(html).toContain('NOT FALSIFIED');

    // Layer 2: gating vs report-only separated
    expect(html).toContain('data-testid="readout-layer-2"');
    expect(html).toContain('data-testid="readout-gating-metrics"');
    expect(html).toContain('data-testid="readout-report-only-metrics"');
    expect(html).toContain('external_cli_gates');
    expect(html).toContain('diff_line_count');

    // Layer 3: Trust audit + integrity + human blind review + dispatch counts + WebFetch flags + judge separation
    expect(html).toContain('data-testid="readout-layer-3"');
    expect(html).toContain('data-testid="readout-dispatch-summary"');
    expect(html).toContain('data-testid="readout-webfetch-flags"');
    expect(html).toContain('3.6%');
    expect(html).toContain('12 / 12 blind items reviewed');
    expect(html).toContain('https://workspace.example.com/ml/review-queues/rq-1');
    expect(html).toContain('fix-parser-edge-case');
    expect(html).toContain('1.80/trial');
    expect(html).toMatch(/report-only/i);

    // Layer 4: Settled cost with unpriced arm & unpriced model tokens rendered strictly as unknown (never $0, never summed)
    expect(html).toContain('data-testid="readout-layer-4"');
    expect(html).toContain('$0.196');
    expect(html).toContain('fast-helper-model');
    expect(html).toContain('unknown');
    expect(html).not.toContain('$0.00');

    // Export button enabled when G2 passes
    expect(html).toMatch(/<button[^>]*data-testid="export-value-brief-btn"[^>]*>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="export-value-brief-btn"/);
  });

  it('flags digest mismatch prominently with a destructive plan_check banner', () => {
    const study = makeStudy();
    const drifted = makePayload({
      run: {
        ...makePayload().run,
        observed_value_card_digest: DRIFT_DIGEST,
      },
    });
    const html = renderToStaticMarkup(
      <StudyReadoutView study={study} loadState={{ kind: 'ready', payload: drifted }} />
    );
    expect(html).toContain('data-plan-status="mismatch"');
    expect(html).toContain('data-testid="plan-check-mismatch-banner"');
    expect(html).toContain('value_card_digest');
  });

  it('blocks Value Brief export when an ungrounded productivity claim is present (G2)', () => {
    const study = makeStudy();
    const blockedPayload = makePayload({
      narrative_notes: 'This makes developers 35% faster and saves 10 hours per sprint.',
    });
    const html = renderToStaticMarkup(
      <StudyReadoutView study={study} loadState={{ kind: 'ready', payload: blockedPayload }} />
    );

    expect(html).toContain('data-testid="g2-export-blocked-alert"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="export-value-brief-btn"/);
  });
});
