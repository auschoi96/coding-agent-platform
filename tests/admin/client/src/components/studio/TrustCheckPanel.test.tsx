import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { StudyCalibrationReceipt, StudySpecRevision } from '@app/shared/study-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'label') => {
    function MockUi({
      children,
      variant,
      disabled,
      className,
      title,
      'data-testid': testId,
      'data-trust-status': trustStatus,
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      variant?: string;
      disabled?: boolean;
      className?: string;
      title?: string;
      'data-testid'?: string;
      'data-trust-status'?: string;
      'aria-label'?: string;
      [k: string]: unknown;
    }) {
      const attrs = {
        ...(variant ? { 'data-variant': variant } : {}),
        ...(className ? { className } : {}),
        ...(title ? { title } : {}),
        ...(testId ? { 'data-testid': testId } : {}),
        ...(trustStatus ? { 'data-trust-status': trustStatus } : {}),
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
    Skeleton: passthrough('div'),
  };
});

import { evaluateStep9Gate, selectLatestCalibrationReceipt } from '@/lib/trust-check';
import { TrustCheckPanel } from '@/components/studio/TrustCheckPanel';

const VALUE_DIGEST = 'a'.repeat(64);
const STUDY_LOCK_DIGEST = 'b'.repeat(64);
const SUITE_DIGEST = 'c'.repeat(64);

function makeLockedStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'sql-migration-study',
    revision_num: 4,
    status: 'study_locked',
    current_step: 8,
    owner_user: 'approver@example.com',
    assistant_session_id: null,
    subject: { example_ids: ['ex-1'], subject_kind: 'skill', subject_ref: 'skills/sql/v1', redaction_checked: true },
    purpose_brief: null,
    value_card: null,
    value_card_digest: VALUE_DIGEST,
    card_locked_at: '2026-12-12T10:00:00Z',
    card_locked_by: 'approver@example.com',
    metrics: null,
    claims_matrix: { suite_name: 'envs/prod/suites/sql-mig.yaml', rows: [] },
    environment: null,
    arms_plan: null,
    study_lock_digest: STUDY_LOCK_DIGEST,
    study_locked_at: '2026-12-12T11:00:00Z',
    study_locked_by: 'approver@example.com',
    created_at: '2026-12-12T11:00:00Z',
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<StudyCalibrationReceipt> = {}): StudyCalibrationReceipt {
  return {
    calibration_id: 'cal-001',
    study_id: 'sql-migration-study',
    value_card_digest: VALUE_DIGEST,
    study_lock_digest: STUDY_LOCK_DIGEST,
    suite_digest: SUITE_DIGEST,
    known_answer_job_run_id: 90123,
    known_answer_fp_upper_bound: 0.04,
    known_answer_reference_pass: 1.0,
    known_answer_nop_pass: 0.0,
    gate_cal_run_id: 'job-90456',
    aa_verdict: 'no_detectable_change',
    known_bad_verdict: 'worse',
    known_good_verdict: 'better',
    overall_trust_status: 'pass',
    recorded_at: '2026-12-12T12:00:00Z',
    recorded_by: 'cap-eval',
    ...overrides,
  };
}

function renderReceipts(calibrations: StudyCalibrationReceipt[]) {
  const html = renderToStaticMarkup(
    <TrustCheckPanel
      study={makeLockedStudy()}
      loadState={{ kind: 'ready', calibrations }}
      canEdit={true}
      onProceedStep9={() => undefined}
    />
  );
  const button = html.match(/<button[^>]*data-testid="proceed-step9-btn"[^>]*>/)?.[0];
  expect(button).toBeDefined();
  return { html, disabled: button?.includes('disabled') };
}

describe('Studio P4-3: TrustCheckPanel & Step 9 Gate', () => {
  it.each([false, true])('offers only the grader and measurement for a first readout (guided %s)', (guided) => {
    const study = makeLockedStudy({
      claims_matrix: {
        suite_name: 'envs/prod/suites/sample.yaml',
        rows: [],
        sealed_suite_digest: SUITE_DIGEST,
        measurement_mode: 'pilot',
      },
    });
    const receipt = makeReceipt({
      calibration_id: 'pilot-90123',
      gate_cal_run_id: null,
      aa_verdict: null,
      known_bad_verdict: null,
      known_good_verdict: null,
      overall_trust_status: 'warn',
    });
    const render = (knownAnswerCompleted: boolean, calibrations: StudyCalibrationReceipt[]) =>
      renderToStaticMarkup(
        <TrustCheckPanel
          study={study}
          guided={guided}
          canEdit={true}
          knownAnswerCompleted={knownAnswerCompleted}
          loadState={{ kind: 'ready', calibrations }}
          onLaunchKnownAnswer={vi.fn()}
          onLaunchCalibration={vi.fn()}
          onProceedStep9={vi.fn()}
        />
      );
    expect(render(false, [])).toContain('launch-known-answer-btn');
    expect(render(false, [receipt])).not.toContain('proceed-step9-btn');
    expect(render(true, [])).not.toContain('launch-calibration-btn');
    expect(render(true, [receipt])).toContain('proceed-step9-btn');
    expect(render(true, [receipt])).toContain('no separate consistency run');
    expect(render(true, [makeReceipt()])).not.toContain('proceed-step9-btn');
    expect(render(true, [{ ...receipt, known_answer_reference_pass: 0 }])).not.toContain('proceed-step9-btn');
  });
  it('previews unique cases with the launch defaults before cost review, without exposing controls to viewers', () => {
    const row = {
      claim_id: 'first',
      task_slug: 'alpha',
      origin: 'uploaded' as const,
      work_type: 'fix',
      claims_covered: [],
      prompt_goal: 'fix',
      gating_reward_rule: 'pass',
      report_only_metrics: [],
    };
    const study = makeLockedStudy({
      claims_matrix: {
        suite_name: 'example',
        rows: [row, { ...row, claim_id: 'second' }, { ...row, claim_id: 'third', task_slug: 'beta' }],
      },
      arms_plan: { job_key: 'cap_harbor_codex', attempts: 4, n_concurrent: 1, arms: [{ name: 'current' }] },
    });
    const review = vi.fn();
    const show = (canEdit: boolean) =>
      renderToStaticMarkup(
        <TrustCheckPanel
          study={study}
          guided
          knownAnswerCompleted
          canEdit={canEdit}
          loadState={{ kind: 'ready', calibrations: [] }}
          onLaunchCalibration={review}
        />
      );
    expect(show(false)).not.toContain('launch-calibration-btn');
    const html = show(true);
    expect(html).toContain('24 planned trials');
    expect(html).toContain('2 cases × 4 attempts × 3 setups · 1 worker per setup');
    expect(html.indexOf('24 planned trials')).toBeLessThan(html.indexOf('launch-calibration-btn'));
    expect(html).toContain('Repeatability only');
    study.claims_matrix!.rows = [];
    expect(show(true)).toContain('Case count unavailable');
    expect(show(true)).not.toContain('0 planned trials');
    expect(review).not.toHaveBeenCalled();
  });

  it.each([
    { study_id: 'another-study' },
    { value_card_digest: 'd'.repeat(64) },
    { study_lock_digest: 'e'.repeat(64) },
  ])('ignores newer mismatched evidence %o for the banner, both layers and launch', (identity) => {
    const stale = makeReceipt({
      ...identity,
      calibration_id: 'cal-unrelated',
      recorded_at: '2026-12-13T12:00:00Z',
      overall_trust_status: 'fail',
      known_answer_job_run_id: 88888,
      gate_cal_run_id: 'job-unrelated',
    });
    const { html, disabled } = renderReceipts([stale, makeReceipt({ overall_trust_status: 'warn' })]);
    expect(html).toContain('data-trust-status="warn"');
    expect(html).toContain('cal-001');
    expect(html).toContain('90123');
    expect(html).toContain('job-90456');
    expect(html).not.toMatch(/unrelated|88888/);
    expect(disabled).toBe(false);
  });

  it('shows the newest matching failure even with an older pass and a newer stale pass', () => {
    const { html, disabled } = renderReceipts([
      makeReceipt(),
      makeReceipt({ calibration_id: 'cal-failed', recorded_at: '2026-12-12T13:00:00Z', overall_trust_status: 'fail' }),
      makeReceipt({ recorded_at: '2026-12-12T14:00:00Z', study_lock_digest: 'e'.repeat(64) }),
    ]);
    expect(html).toContain('data-trust-status="fail"');
    expect(html).toContain('cal-failed');
    expect(html).not.toContain('cal-001');
    expect(disabled).toBe(true);
  });

  it.each(['2026-12-12T12:00:00Z', ''])(
    'blocks ambiguous matching timestamps (%s) without displaying a winner',
    (recorded_at) => {
      const { html, disabled } = renderReceipts([
        makeReceipt(),
        makeReceipt({ recorded_at, calibration_id: 'cal-002' }),
        makeReceipt({ recorded_at: '2026-12-13T12:00:00Z', value_card_digest: 'd'.repeat(64) }),
      ]);
      expect(html).toContain('data-trust-status="ambiguous"');
      expect(html).not.toMatch(/cal-00|90123|job-90456|trust-check-empty/);
      expect(disabled).toBe(true);
    }
  );

  it('treats receipts from other studies as empty and hides stale metrics for this study', () => {
    const other = renderReceipts([makeReceipt({ study_id: 'another-study' })]);
    expect(other.html).toContain('trust-check-empty');
    expect(other.disabled).toBe(true);
    const stale = renderReceipts([makeReceipt({ value_card_digest: 'd'.repeat(64) })]);
    expect(stale.html).toContain('data-trust-status="stale"');
    expect(stale.html).not.toMatch(/cal-001|90123|job-90456/);
    expect(stale.disabled).toBe(true);
  });

  it('evaluates Step 9 gate deterministically across unlocked, empty, stale digest, fail, warn, and pass receipts', () => {
    const locked = makeLockedStudy();
    const draft = makeLockedStudy({ status: 'draft', study_lock_digest: null });

    expect(evaluateStep9Gate(draft, makeReceipt())).toMatchObject({ allowed: false, reason: 'study_not_locked' });
    expect(evaluateStep9Gate(locked, null)).toMatchObject({ allowed: false, reason: 'no_calibration' });
    expect(evaluateStep9Gate(locked, makeReceipt({ study_lock_digest: 'f'.repeat(64) }))).toMatchObject({
      allowed: false,
      reason: 'digest_mismatch',
    });
    expect(evaluateStep9Gate(locked, makeReceipt({ value_card_digest: 'e'.repeat(64) }))).toMatchObject({
      allowed: false,
      reason: 'digest_mismatch',
    });
    expect(evaluateStep9Gate(locked, makeReceipt({ overall_trust_status: 'fail' }))).toMatchObject({
      allowed: false,
      reason: 'trust_failed',
    });
    expect(evaluateStep9Gate(locked, makeReceipt({ overall_trust_status: 'warn' }))).toMatchObject({
      allowed: true,
      withWarning: true,
    });
    expect(evaluateStep9Gate(locked, makeReceipt({ overall_trust_status: 'pass' }))).toMatchObject({
      allowed: true,
      withWarning: false,
    });

    // Latest receipt selected by recorded_at descending
    const older = makeReceipt({
      calibration_id: 'cal-old',
      recorded_at: '2026-12-12T11:30:00Z',
      overall_trust_status: 'fail',
    });
    const newer = makeReceipt({
      calibration_id: 'cal-new',
      recorded_at: '2026-12-12T12:30:00Z',
      overall_trust_status: 'pass',
    });
    expect(selectLatestCalibrationReceipt([older, newer])?.calibration_id).toBe('cal-new');
  });

  it('renders loading, error, and empty states with Step 9 blocked', () => {
    const study = makeLockedStudy();

    const loadingHtml = renderToStaticMarkup(
      <TrustCheckPanel study={study} loadState={{ kind: 'loading' }} canEdit={true} />
    );
    expect(loadingHtml).toContain('data-testid="trust-check-loading"');

    const errorHtml = renderToStaticMarkup(
      <TrustCheckPanel
        study={study}
        loadState={{ kind: 'error', error: 'Warehouse offline', nextAction: 'Retry in a few seconds.' }}
        canEdit={true}
      />
    );
    expect(errorHtml).toContain('data-testid="trust-check-error"');
    expect(errorHtml).toContain('Warehouse offline');
    expect(errorHtml).toContain('Retry in a few seconds.');

    const emptyHtml = renderToStaticMarkup(
      <TrustCheckPanel
        study={study}
        loadState={{ kind: 'ready', calibrations: [] }}
        canEdit={true}
        onProceedStep9={() => undefined}
      />
    );
    expect(emptyHtml).toContain('data-testid="trust-check-empty"');
    expect(emptyHtml).toContain('Zero study candidate arms');
    // Step 9 launch button MUST be disabled when no calibration receipt exists
    expect(emptyHtml).toMatch(
      /disabled=""[^>]*data-testid="proceed-step9-btn"|data-testid="proceed-step9-btn"[^>]*disabled=""/
    );
  });

  it.each(['pass', 'warn'] as const)('keeps disconnected actions disabled after a %s calibration', (status) => {
    const html = renderToStaticMarkup(
      <TrustCheckPanel
        study={makeLockedStudy()}
        loadState={{
          kind: 'ready',
          calibrations: [makeReceipt({ overall_trust_status: status })],
        }}
        canEdit={true}
      />
    );
    for (const id of ['launch-known-answer-btn', 'launch-calibration-btn', 'proceed-step9-btn']) {
      expect(html.match(new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`))?.[0]).toContain('disabled');
    }
    expect(html.match(/Not connected in this release/g)).toHaveLength(3);
    expect(html).toContain('Calibration digests verified. Study launch is unavailable');
    expect(html).not.toContain('unlocked');
  });

  it('renders pass receipt with cap-known-answer metrics, A/A + known-bad verdicts, and Step 9 enabled', () => {
    const html = renderToStaticMarkup(
      <TrustCheckPanel
        study={makeLockedStudy()}
        loadState={{ kind: 'ready', calibrations: [makeReceipt({ overall_trust_status: 'pass' })] }}
        canEdit={true}
        onProceedStep9={() => undefined}
      />
    );
    expect(html).toContain('data-testid="trust-status-banner"');
    expect(html).toContain('data-trust-status="pass"');
    expect(html).toContain('data-testid="trust-layer-a"');
    expect(html).toContain('data-testid="trust-layer-b"');
    expect(html).toContain('100.0%');
    expect(html).toContain('0.0%');
    expect(html).toContain('4.0%');
    expect(html).toContain('no_detectable_change');
    expect(html).toContain('worse');
    expect(html).toContain('better');
    expect(html).toContain('job-90456');
    expect(html).toContain('90123');
    // Step 9 button MUST be enabled on pass
    const btnMatch = html.match(/<button[^>]*data-testid="proceed-step9-btn"[^>]*>/);
    expect(btnMatch).not.toBeNull();
    expect(btnMatch?.[0]).not.toContain('disabled');
  });

  it('renders warn receipt allowing Step 9 with explicit warning, and blocks Step 9 on fail or stale digest', () => {
    const warnHtml = renderToStaticMarkup(
      <TrustCheckPanel
        study={makeLockedStudy()}
        loadState={{
          kind: 'ready',
          calibrations: [makeReceipt({ overall_trust_status: 'warn', known_good_verdict: null })],
        }}
        canEdit={true}
        onProceedStep9={() => undefined}
      />
    );
    expect(warnHtml).toContain('data-trust-status="warn"');
    const warnBtn = warnHtml.match(/<button[^>]*data-testid="proceed-step9-btn"[^>]*>/);
    expect(warnBtn).not.toBeNull();
    expect(warnBtn?.[0]).not.toContain('disabled');

    const failHtml = renderToStaticMarkup(
      <TrustCheckPanel
        study={makeLockedStudy()}
        loadState={{
          kind: 'ready',
          calibrations: [
            makeReceipt({
              overall_trust_status: 'fail',
              known_answer_fp_upper_bound: 0.35,
              known_bad_verdict: 'no_detectable_change',
            }),
          ],
        }}
        canEdit={true}
        onProceedStep9={() => undefined}
      />
    );
    expect(failHtml).toContain('data-trust-status="fail"');
    expect(failHtml).toContain('35.0%');
    expect(failHtml).toContain('Step 9 blocked');
    const failBtn = failHtml.match(/<button[^>]*data-testid="proceed-step9-btn"[^>]*>/);
    expect(failBtn).not.toBeNull();
    expect(failBtn?.[0]).toContain('disabled');

    const staleHtml = renderToStaticMarkup(
      <TrustCheckPanel
        study={makeLockedStudy()}
        loadState={{
          kind: 'ready',
          calibrations: [makeReceipt({ study_lock_digest: '9'.repeat(64), overall_trust_status: 'pass' })],
        }}
        canEdit={true}
        onProceedStep9={() => undefined}
      />
    );
    expect(staleHtml).toContain('data-trust-status="stale"');
    const staleBtn = staleHtml.match(/<button[^>]*data-testid="proceed-step9-btn"[^>]*>/);
    expect(staleBtn).not.toBeNull();
    expect(staleBtn?.[0]).toContain('disabled');
  });
});
