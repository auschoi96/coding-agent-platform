import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateMetricTemplates } from '@app/server/metric-template';
import {
  buildGuidedInterviewPrompt,
  buildStudyBenchmarkTasksHref,
  computeStudySetupStatus,
  createStudy,
  isBareCurrentArmPlaceholder,
  lockStudyCard,
  sanitizeArmsPlanForServer,
  saveStudyRevision,
  sealStudyLock,
  validateReuseStudyIdClient,
  validateStep5ClaimsMatrixClient,
  validateStep7ArmsPlanClient,
} from '@/lib/studies';
import { evaluateStep9Gate, selectLatestMatchingCalibrationReceipt } from '@/lib/trust-check';
import type { StudyArmsPlan, StudyCalibrationReceipt, StudySpecRevision } from '@app/shared/study-types';

const SERVER_STUDIES_PATH = path.resolve(process.cwd(), 'server/studies.ts');

async function loadRealValidateArmsPlan(): Promise<(raw: unknown) => StudyArmsPlan> {
  // Load real server/studies.ts dynamically so tsconfig.client.json does not compile server/ under erasableSyntaxOnly.
  const mod = (await import(/* @vite-ignore */ SERVER_STUDIES_PATH)) as {
    validateArmsPlan: (raw: unknown) => StudyArmsPlan;
  };
  return mod.validateArmsPlan;
}

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'sdk-v2-study',
    revision_num: 4,
    status: 'draft',
    current_step: 2,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    created_at: '2026-12-13T00:00:00Z',
    subject: {
      example_ids: ['ex-001', 'ex-002'],
      subject_kind: 'skill',
      subject_ref: 'skills/sql-migration/v2',
      redaction_checked: true,
    },
    purpose_brief: null,
    value_card: null,
    value_card_digest: null,
    card_locked_by: null,
    card_locked_at: null,
    metrics: null,
    claims_matrix: null,
    environment: null,
    arms_plan: null,
    study_lock_digest: null,
    study_locked_by: null,
    study_locked_at: null,
    ...overrides,
  };
}

describe('client/src/lib/studies — guided setup & reuse helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('validates explicit check names separately from legacy free-text rules', () => {
    function validate(required_metrics: string[] | undefined, gating_reward_rule = '') {
      return validateStep5ClaimsMatrixClient(
        {
          suite_name: 'envs/prod/suites/weekly.yaml',
          rows: [
            {
              task_slug: 'totals',
              claim_id: 'C1',
              claims_covered: ['C1'],
              origin: 'from_session',
              work_type: 'fix',
              prompt_goal: 'Fix totals.',
              report_only_metrics: ['sorted'],
              required_metrics,
              gating_reward_rule,
            },
          ],
        },
        null
      );
    }
    expect(validate(undefined).ok).toBe(false);
    expect(validate(undefined, 'Manual gate').ok).toBe(true);
    expect(validate(['total']).ok).toBe(true);
    for (const names of [[], [''], ['total', ' '], ['total', 'total'], ['sorted']]) {
      expect(validate(names, 'old_check == 1').ok).toBe(false);
    }
  });

  it('lockStudyCard sends the expected revision only when supplied', async () => {
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(Response.json({ study: makeStudy() }))
    );
    vi.stubGlobal('fetch', fetchMock);
    const card = { claims: [], planned_attempts: 5 };

    await lockStudyCard('sdk-v2-study', card, 4);
    await lockStudyCard('sdk-v2-study', card);

    const bodies = fetchMock.mock.calls.map(([url, init]) => {
      expect(url).toBe('/api/cc/studies/sdk-v2-study/lock-card');
      expect(init.method).toBe('POST');
      return JSON.parse(typeof init.body === 'string' ? init.body : '') as unknown;
    });
    expect(bodies).toEqual([{ value_card: card, expected_revision: 4 }, { value_card: card }]);
  });

  it('createStudy sends reuse_from without a subject key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ study: makeStudy({ study_id: 'sdk-v3-study', revision_num: 1 }) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await createStudy({
      study_id: 'sdk-v3-study',
      reuse_from: { study_id: 'sdk-v2-study', revision_num: 4 },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/cc/studies');
    expect(init.method).toBe('POST');
    const parsed = JSON.parse(typeof init.body === 'string' ? init.body : '') as Record<string, unknown>;
    expect(parsed).toEqual({
      study_id: 'sdk-v3-study',
      reuse_from: { study_id: 'sdk-v2-study', revision_num: 4 },
    });
    expect('subject' in parsed).toBe(false);
  });

  it('createStudy sends subject without reuse_from for fresh intake', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ study: makeStudy({ study_id: 'fresh-study', revision_num: 1 }) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await createStudy({
      study_id: 'fresh-study',
      subject: {
        example_ids: ['ex-1'],
        subject_kind: 'skill',
        subject_ref: 'skills/sql/v1',
        redaction_checked: true,
      },
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = JSON.parse(typeof init.body === 'string' ? init.body : '') as Record<string, unknown>;
    expect(parsed.study_id).toBe('fresh-study');
    expect(parsed.subject).toBeTruthy();
    expect('reuse_from' in parsed).toBe(false);
  });

  it('validateReuseStudyIdClient rejects invalid, duplicate, and secret-bearing IDs', () => {
    expect(validateReuseStudyIdClient('sdk-v3-study', 'sdk-v2-study')).toEqual({ ok: true, errors: [] });
    expect(validateReuseStudyIdClient('sdk-v2-study', 'sdk-v2-study').ok).toBe(false);
    expect(validateReuseStudyIdClient('BAD ID!', 'sdk-v2-study').ok).toBe(false);
    expect(validateReuseStudyIdClient('', 'sdk-v2-study').ok).toBe(false);
    expect(validateReuseStudyIdClient('-bad', 'sdk-v2-study').ok).toBe(false);
    expect(validateReuseStudyIdClient('dapi1234567890abcdef1234567890abcd', 'sdk-v2-study').ok).toBe(false);
  });

  it('buildStudyBenchmarkTasksHref includes study & revision only when a saved claims matrix exists and never leaks goal/config', () => {
    const noStudy = buildStudyBenchmarkTasksHref(null);
    expect(noStudy).toEqual({ href: '/evals?view=benchmarks&tab=create', hasSavedMatrix: false });

    const emptyMatrix = buildStudyBenchmarkTasksHref(
      makeStudy({ claims_matrix: { suite_name: 'envs/prod/suites/s.yaml', rows: [] } })
    );
    expect(emptyMatrix).toEqual({ href: '/evals?view=benchmarks&tab=create', hasSavedMatrix: false });

    const withMatrix = buildStudyBenchmarkTasksHref(
      makeStudy({
        study_id: 'sdk-v2_study',
        revision_num: 6,
        claims_matrix: {
          suite_name: 'envs/prod/suites/sdk-v2.yaml',
          rows: [
            {
              claim_id: 'C1',
              task_slug: 'sql-merge',
              origin: 'uploaded',
              work_type: 'sql_migration',
              claims_covered: ['C1'],
              prompt_goal: 'Migrate SQL cleanly',
              gating_reward_rule: 'pytest_pass_rate >= 0.9',
              report_only_metrics: [],
            },
          ],
        },
      })
    );
    expect(withMatrix).toEqual({
      href: '/evals?view=benchmarks&tab=create&study=sdk-v2_study&revision=6',
      hasSavedMatrix: true,
    });
    expect(withMatrix.href).not.toMatch(/goal|outcome|version|config/i);
  });

  it('buildGuidedInterviewPrompt includes study_id, revision, outcome, versions, and artifacts without auto-action', () => {
    const prompt = buildGuidedInterviewPrompt({
      study: makeStudy({ study_id: 'sdk-v2-study', revision_num: 5, status: 'card_locked', current_step: 4 }),
      intendedOutcome: 'Prove SDK v3 passes SQL tasks with no regression',
      versions: 'sdk==2.4.0 vs sdk==3.0.0',
      artifactOrExamples: 'wheelhouse /Volumes/prod_cat/cap_evals/wheels, ex-001',
      mode: 'resume',
    });
    expect(prompt).toContain('study_id=sdk-v2-study');
    expect(prompt).toContain('revision=5');
    expect(prompt).toContain('Prove SDK v3 passes SQL tasks with no regression');
    expect(prompt).toContain('sdk==2.4.0 vs sdk==3.0.0');
    expect(prompt).toContain('wheelhouse /Volumes/prod_cat/cap_evals/wheels, ex-001');
    expect(prompt).toMatch(/Explicit Save, Prove, and Launch remain human actions/i);
  });

  it('buildGuidedInterviewPrompt falls back to saved subject ref/examples when artifact input is empty', () => {
    const prompt = buildGuidedInterviewPrompt({
      study: makeStudy({ study_id: 'sdk-v2-study', revision_num: 2 }),
      intendedOutcome: '',
      versions: '',
      artifactOrExamples: '',
      mode: 'start',
    });
    expect(prompt).toContain('study_id=sdk-v2-study');
    expect(prompt).toContain('revision=2');
    expect(prompt).toContain('skills/sql-migration/v2');
    expect(prompt).toContain('ex-001, ex-002');
  });

  it('computeStudySetupStatus progresses cleanly from null draft through completed study', () => {
    expect(computeStudySetupStatus(null).nextStep).toBe(1);
    expect(computeStudySetupStatus(makeStudy()).nextStep).toBe(2);
    expect(
      computeStudySetupStatus(
        makeStudy({
          purpose_brief: {
            summary: 'Brief summary',
            citations: [{ source: 'benchmark_examples', ref: 'ex-001' }],
            pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
            out_of_scope: [],
          },
        })
      ).nextStep
    ).toBe(3);
    const step4Status = computeStudySetupStatus(
      makeStudy({
        purpose_brief: {
          summary: 'Brief summary',
          citations: [{ source: 'benchmark_examples', ref: 'ex-001' }],
          pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
          out_of_scope: [],
        },
        value_card_digest: 'a'.repeat(64),
      })
    );
    expect(step4Status.nextStep).toBe(4);
    expect(step4Status.nextActionDetail).toMatch(/test-backed metrics drive generation/i);
    expect(step4Status.nextActionDetail).toMatch(/pinned commands compile through staging/i);
    expect(
      computeStudySetupStatus(
        makeStudy({
          purpose_brief: {
            summary: 'Brief summary',
            citations: [{ source: 'benchmark_examples', ref: 'ex-001' }],
            pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
            out_of_scope: [],
          },
          value_card_digest: 'a'.repeat(64),
          metrics: [
            {
              schema_version: 1,
              template_id: 'm1',
              name: 'm1',
              description: 'd',
              kind: 'gating',
              direction: 'higher_is_better',
              range: [0, 1],
              unit: null,
              gating_threshold: 0.9,
              source: 'collector',
              provenance: 'parent-process',
              command: { argv: ['python3', '/tests/verify.py'], timeout_sec: 30 },
              parse: { mode: 'exit_code_binary' },
            },
          ],
          claims_matrix: {
            suite_name: 'envs/prod/suites/s.yaml',
            rows: [
              {
                claim_id: 'C1',
                task_slug: 't1',
                origin: 'uploaded',
                work_type: 'sql',
                claims_covered: ['C1'],
                prompt_goal: 'g',
                gating_reward_rule: 'm1 >= 0.9',
                report_only_metrics: [],
              },
            ],
          },
          study_lock_digest: 'b'.repeat(64),
          status: 'study_locked',
        }),
        [
          {
            calibration_id: 'cal-pass-1',
            study_id: 'sdk-v2-study',
            value_card_digest: 'a'.repeat(64),
            study_lock_digest: 'b'.repeat(64),
            suite_digest: 'c'.repeat(64),
            known_answer_job_run_id: 9001,
            known_answer_reference_pass: 1,
            known_answer_nop_pass: 0,
            known_answer_fp_upper_bound: 0.05,
            gate_cal_run_id: 'job-9002',
            aa_verdict: 'no_detectable_change',
            known_bad_verdict: 'worse',
            known_good_verdict: null,
            overall_trust_status: 'pass',
            recorded_by: 'admin@example.com',
            recorded_at: '2026-12-13T01:00:00Z',
          } satisfies StudyCalibrationReceipt,
        ]
      ).nextStep
    ).toBe(9);
  });

  it('computeStudySetupStatus uses qualifying calibration receipt as authority, never status alone', () => {
    const sealedBase = makeStudy({
      purpose_brief: {
        summary: 'Brief summary',
        citations: [{ source: 'benchmark_examples', ref: 'ex-001' }],
        pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
        out_of_scope: [],
      },
      value_card_digest: 'a'.repeat(64),
      metrics: [
        {
          schema_version: 1,
          template_id: 'm1',
          name: 'm1',
          description: 'd',
          kind: 'gating',
          direction: 'higher_is_better',
          range: [0, 1],
          unit: null,
          gating_threshold: 0.9,
          source: 'collector',
          provenance: 'parent-process',
          command: { argv: ['python3', '/tests/verify.py'], timeout_sec: 30 },
          parse: { mode: 'exit_code_binary' },
        },
      ],
      claims_matrix: {
        suite_name: 'envs/prod/suites/s.yaml',
        rows: [
          {
            claim_id: 'C1',
            task_slug: 't1',
            origin: 'uploaded',
            work_type: 'sql',
            claims_covered: ['C1'],
            prompt_goal: 'g',
            gating_reward_rule: 'm1 >= 0.9',
            report_only_metrics: [],
          },
        ],
      },
      study_lock_digest: 'b'.repeat(64),
    });

    // Fixture metric itself passes the REAL server validateMetricTemplates
    expect(validateMetricTemplates(sealedBase.metrics, { subjectAllowedExecutables: [] }).ok).toBe(true);

    // status='calibrated' or 'completed' WITHOUT a matching receipt must NOT claim Trust Check done
    const statusOnly = computeStudySetupStatus({ ...sealedBase, status: 'calibrated' }, []);
    expect(statusOnly.nextStep).toBe(8);
    expect(statusOnly.stages.find((s) => s.id === 'trust')?.done).toBe(false);
    expect(statusOnly.stages.find((s) => s.id === 'readout')?.done).toBe(false);

    // status='study_locked' WITH a matching pass/warn receipt qualifies for Step 9 without repeating Step 8
    const qualifyingWarn: StudyCalibrationReceipt = {
      calibration_id: 'cal-warn-1',
      study_id: sealedBase.study_id,
      value_card_digest: 'a'.repeat(64),
      study_lock_digest: 'b'.repeat(64),
      suite_digest: 'c'.repeat(64),
      known_answer_job_run_id: 9001,
      known_answer_reference_pass: 1,
      known_answer_nop_pass: 0,
      known_answer_fp_upper_bound: 0.05,
      gate_cal_run_id: 'job-9002',
      aa_verdict: 'no_detectable_change',
      known_bad_verdict: 'worse',
      known_good_verdict: null,
      overall_trust_status: 'warn',
      recorded_by: 'admin@example.com',
      recorded_at: '2026-12-13T01:00:00Z',
    };
    const withReceipt = computeStudySetupStatus({ ...sealedBase, status: 'study_locked' }, [qualifyingWarn]);
    expect(withReceipt.nextStep).toBe(9);
    expect(withReceipt.stages.find((s) => s.id === 'trust')?.done).toBe(true);
    expect(withReceipt.nextActionTitle).not.toMatch(/Run Step 8/i);

    const sealed = { ...sealedBase, status: 'study_locked' as const };
    const newer = { ...qualifyingWarn, calibration_id: 'cal-a', recorded_at: '2026-12-13T02:00:00Z' };
    for (const stale of [
      { ...newer, study_id: 'another-study' },
      { ...newer, study_lock_digest: 'd'.repeat(64) },
      { ...newer, value_card_digest: 'e'.repeat(64) },
    ]) {
      const receipts = [{ ...stale, overall_trust_status: 'fail' as const }, qualifyingWarn];
      expect(selectLatestMatchingCalibrationReceipt(sealed, receipts)).toBe(qualifyingWarn);
      expect(computeStudySetupStatus(sealed, receipts).nextStep).toBe(9);
      expect(computeStudySetupStatus(sealed, [stale]).nextStep).toBe(8);
    }

    for (const blocker of [
      { ...newer, recorded_at: qualifyingWarn.recorded_at },
      { ...newer, recorded_at: '' },
      { ...newer, overall_trust_status: 'fail' as const },
      { ...newer, suite_digest: 'invalid' },
    ]) {
      const receipts = [qualifyingWarn, blocker];
      const latest = selectLatestMatchingCalibrationReceipt(sealed, receipts);
      expect(evaluateStep9Gate(sealed, latest).allowed).toBe(false);
      const setup = computeStudySetupStatus(sealed, receipts, { hasObservedReadoutRuns: true });
      expect(setup.nextStep).toBe(8);
      expect(setup.stages.find((stage) => stage.id === 'readout')?.done).toBe(false);
    }
  });

  it('sanitizeArmsPlanForServer strips ONLY bare current placeholder, keeps current_model and configured current arms, and passes REAL validateArmsPlan', async () => {
    const validateArmsPlan = await loadRealValidateArmsPlan();
    const planWithBareCurrent: StudyArmsPlan = {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 2,
      current_model: 'anthropic/prod_cat.cap_gateway.claude-sonnet',
      arms: [{ name: 'current' }, { name: 'candidate', skills: 'skills/sql-migration/v2' }],
    };
    expect(isBareCurrentArmPlaceholder(planWithBareCurrent.arms[0])).toBe(true);
    const sanitized = sanitizeArmsPlanForServer(planWithBareCurrent);
    expect(sanitized.current_model).toBe('anthropic/prod_cat.cap_gateway.claude-sonnet');
    expect(sanitized.arms.map((a) => a.name)).toEqual(['candidate']);
    // Must pass the REAL server validateArmsPlan!
    const validated = validateArmsPlan(sanitized);
    expect(validated.arms.map((a) => a.name)).toEqual(['candidate']);
    expect(validated.current_model).toBe('anthropic/prod_cat.cap_gateway.claude-sonnet');

    const misplaced = { name: 'current', reasoning_effort: 'high' };
    const withEffort = sanitizeArmsPlanForServer({ ...sanitized, arms: [misplaced, ...sanitized.arms] });
    expect(withEffort.arms[0]).toStrictEqual(misplaced);
    expect(() => validateArmsPlan(withEffort)).toThrow(/reasoning_effort/);

    // Configured 'current' arm (including variant-only!) must NOT be silently stripped
    const planWithVariantCurrent: StudyArmsPlan = {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      arms: [
        { name: 'current', variant: 'high' },
        { name: 'candidate', skills: 'skills/sql-migration/v2' },
      ],
    };
    expect(isBareCurrentArmPlaceholder(planWithVariantCurrent.arms[0])).toBe(false);
    const variantNotDropped = sanitizeArmsPlanForServer(planWithVariantCurrent);
    expect(variantNotDropped.arms).toHaveLength(2);
    expect(variantNotDropped.arms[0]?.variant).toBe('high');

    const planWithConfiguredCurrent: StudyArmsPlan = {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      arms: [
        { name: 'current', skills: 'skills/user-configured/v1' },
        { name: 'candidate', skills: 'skills/sql-migration/v2' },
      ],
    };
    expect(isBareCurrentArmPlaceholder(planWithConfiguredCurrent.arms[0])).toBe(false);
    const notDropped = sanitizeArmsPlanForServer(planWithConfiguredCurrent);
    expect(notDropped.arms).toHaveLength(2);
    expect(notDropped.arms[0]?.skills).toBe('skills/user-configured/v1');
    // And client pre-gate explicitly refuses reserved configured 'current' rather than losing fields
    const step7Check = validateStep7ArmsPlanClient(
      makeStudy({ status: 'card_locked', value_card_digest: 'a'.repeat(64) }),
      planWithConfiguredCurrent,
      [],
      null
    );
    expect(step7Check.errors.some((e) => e.includes("'current' is reserved"))).toBe(true);

    // Both saveStudyRevision and sealStudyLock strip bare current before sending over fetch
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ study: makeStudy() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await saveStudyRevision('sdk-v2-study', { current_step: 7, arms_plan: planWithBareCurrent }, 4);
    const saveInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const saveBody = JSON.parse(typeof saveInit?.body === 'string' ? saveInit.body : '{}') as {
      arms_plan: StudyArmsPlan;
    };
    expect(() => validateArmsPlan(saveBody.arms_plan)).not.toThrow();

    await sealStudyLock('sdk-v2-study', {
      expected_suite_digest: 'f'.repeat(64),
      metrics: [],
      claims_matrix: { suite_name: 'envs/prod/suites/s.yaml', rows: [] },
      environment: { mode: 'default_ubuntu', allowed_cli_executables: [] },
      arms_plan: planWithBareCurrent,
    });
    const sealInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    const sealBody = JSON.parse(typeof sealInit?.body === 'string' ? sealInit.body : '{}') as {
      arms_plan: StudyArmsPlan;
    };
    expect(() => validateArmsPlan(sealBody.arms_plan)).not.toThrow();
  });
});
