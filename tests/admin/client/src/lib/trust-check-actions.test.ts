import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCalibrationPrepareRequest,
  buildKnownAnswerPrepareRequest,
  canLaunchStudyCalibration,
  canLaunchStudyKnownAnswer,
  confirmStudyTrustAction,
  prepareCalibrationForStudy,
  prepareKnownAnswerForStudy,
  resolveStudyTrustLaunchContext,
  stagePlanOnlyControl,
} from '@/lib/trust-check-actions';
import type { StudySpecRevision } from '@app/shared/study-types';

const DIGEST_CARD = 'a'.repeat(64);
const DIGEST_LOCK = 'b'.repeat(64);
const DIGEST_SUITE = 'c'.repeat(64);
const CONTROL_FILE = '/Volumes/demo_cat/cap_evals/study_config/instructions/demo-study-1-abc123456789/CLAUDE.md';

function makeSealedStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'demo-study-1',
    revision_num: 4,
    status: 'study_locked',
    current_step: 8,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    created_at: '2026-12-12T00:00:00Z',
    subject: {
      example_ids: ['ex-1'],
      subject_kind: 'skill',
      subject_ref: 'demo/harness',
      redaction_checked: true,
    },
    purpose_brief: {
      summary: 'Evaluate candidate harness behavior.',
      citations: [{ source: 'benchmark_examples', ref: 'ex-1' }],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Deterministic verifier pass rate.' }],
      out_of_scope: ['Production writes'],
    },
    value_card: {
      claims: [
        {
          claim_id: 'C1',
          claim_text: 'Candidate passes tasks without regression.',
          estimand: 'fixed_suite',
          pre_registered_claim: 'better',
          ground_truth_source: 'independent_test_suite',
          ground_truth_ref: 'pytest',
          falsifier_rule: 'Worse verdict on locked suite',
          sequence_order: 1,
        },
      ],
      non_productivity_caveat: 'Measures workspace suite pass rate only.',
      planned_attempts: 5,
    },
    value_card_digest: DIGEST_CARD,
    card_locked_at: '2026-12-12T00:05:00Z',
    card_locked_by: 'admin@example.com',
    metrics: [],
    claims_matrix: {
      suite_name: 'envs/prod/suites/demo-suite.yaml',
      rows: [],
    },
    environment: { mode: 'default_ubuntu', allowed_cli_executables: [] },
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 2,
      current_model: 'coding_default',
      arms: [{ name: 'current' }, { name: 'candidate', model: 'coding_opus' }],
    },
    study_lock_digest: DIGEST_LOCK,
    study_locked_at: '2026-12-12T00:10:00Z',
    study_locked_by: 'admin@example.com',
    ...overrides,
  };
}

describe('trust-check-actions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [1, 1],
    [2, 4],
    [3, 4],
    [4, 4],
    [undefined, 4],
  ])('chooses a separate calibration default when measurement concurrency is %s', (n, normal) => {
    const study = makeSealedStudy();
    study.arms_plan!.n_concurrent = n;
    const options = { knownBadInstructionsFile: CONTROL_FILE };
    const base = buildCalibrationPrepareRequest(study, options);
    expect(base.params.n_concurrent).toBe(normal);
    const override = normal === 4 ? 2 : 4;
    const custom = buildCalibrationPrepareRequest(study, { ...options, nConcurrent: override });
    expect(custom.params).toEqual({ ...base.params, n_concurrent: override });
    expect(custom.params.attempts).toBe(5);
    expect(study.arms_plan!.n_concurrent).toBe(n);
  });

  it('refuses unsealed/draft studies, missing digests, missing suite, and read-only viewers', () => {
    const draft = makeSealedStudy({ status: 'draft', study_lock_digest: null });
    expect(resolveStudyTrustLaunchContext(draft).ok).toBe(false);
    expect(canLaunchStudyKnownAnswer(draft, true)).toBe(false);
    expect(canLaunchStudyCalibration(draft, true)).toBe(false);
    expect(() => buildKnownAnswerPrepareRequest(draft)).toThrow(/not sealed/i);
    expect(() => buildCalibrationPrepareRequest(draft)).toThrow(/not sealed/i);

    const noSuite = makeSealedStudy({ claims_matrix: { suite_name: '   ', rows: [] } });
    expect(resolveStudyTrustLaunchContext(noSuite).ok).toBe(false);
    expect(canLaunchStudyKnownAnswer(noSuite, true)).toBe(false);

    const badDigest = makeSealedStudy({ study_lock_digest: 'not-a-sha' });
    expect(resolveStudyTrustLaunchContext(badDigest).ok).toBe(false);

    const sealed = makeSealedStudy();
    expect(canLaunchStudyKnownAnswer(sealed, false)).toBe(false);
    expect(canLaunchStudyCalibration(sealed, false)).toBe(false);
    expect(canLaunchStudyKnownAnswer(sealed, true)).toBe(true);
    expect(canLaunchStudyCalibration(sealed, true)).toBe(true);

    const noArmsPlan = makeSealedStudy({ arms_plan: null });
    expect(canLaunchStudyKnownAnswer(noArmsPlan, true)).toBe(true);
    expect(canLaunchStudyCalibration(noArmsPlan, true)).toBe(false);
    expect(() => buildCalibrationPrepareRequest(noArmsPlan)).toThrow(/arms_plan\.job_key/i);
  });

  it('builds exact study-bound launch_known_answer prepare payload', () => {
    const study = makeSealedStudy();
    const req = buildKnownAnswerPrepareRequest(study, {
      checkId: 'demo-check-1',
      suiteDigest: DIGEST_SUITE.toUpperCase(),
      dryRun: true,
    });

    expect(req).toEqual({
      action_name: 'launch_known_answer',
      params: {
        job_key: 'cap_known_answer',
        suite: 'envs/prod/suites/demo-suite.yaml',
        study_id: 'demo-study-1',
        study_revision: 4,
        value_card_digest: DIGEST_CARD,
        study_lock_digest: DIGEST_LOCK,
        check_id: 'demo-check-1',
        suite_digest: DIGEST_SUITE,
        dry_run: true,
        reason: 'Step 8 Layer A known-answer check for study demo-study-1 rev 4',
      },
    });
  });

  it('builds non-circular study-bound calibration_mode payload with zero study candidate arms and zero overrides on aa-null', () => {
    const study = makeSealedStudy();
    const req = buildCalibrationPrepareRequest(study, {
      knownBadInstructionsFile: CONTROL_FILE,
      knownBadModel: 'coding_fast',
      includeKnownGoodHint: true,
      studySuiteDigest: DIGEST_SUITE,
    });

    expect(req.action_name).toBe('launch_eval_run');
    expect(req.params.job_key).toBe('cap_harbor_regression');
    expect(req.params.suite).toBe('envs/prod/suites/demo-suite.yaml');
    expect(req.params.calibration_mode).toBe(true);
    expect(req.params).not.toHaveProperty('shipped_components');
    expect(req.params.study_run_kind).toBe('calibration');
    expect(req.params.study_id).toBe('demo-study-1');
    expect(req.params.study_revision).toBe(4);
    expect(req.params.value_card_digest).toBe(DIGEST_CARD);
    expect(req.params.study_lock_digest).toBe(DIGEST_LOCK);
    expect(req.params.study_suite_digest).toBe(DIGEST_SUITE);
    expect(req.params.model).toBe('coding_default');
    expect(req.params.attempts).toBe(5);
    expect(req.params.n_concurrent).toBe(4);

    // Zero study candidate arms (`candidate` from study.arms_plan must NEVER appear)
    const armNames = req.params.arms.map((a) => a.name);
    expect(armNames).toEqual(['aa-null', 'known-bad', 'known-good-oracle-hint']);
    expect(armNames).not.toContain('candidate');

    // aa-null must carry zero overrides
    expect(req.params.arms[0]).toEqual({ name: 'aa-null', variant: 'cal:aa-null' });
    expect(req.params.arms[1]).toEqual({
      name: 'known-bad',
      variant: 'cal:known-bad',
      model: 'coding_fast',
      instructions_file: CONTROL_FILE,
    });
    expect(req.params.arms[2]).not.toHaveProperty('instructions_file');
  });

  it('uses sealed high effort for Codex calibration only and leaves the default absent', () => {
    const study = makeSealedStudy({
      arms_plan: {
        job_key: 'cap_harbor_codex',
        current_model: 'openai/demo_cat.cap_gateway.coding_codex',
        attempts: 5,
        shipped_components: 'none',
        arms: [{ name: 'candidate' }],
      },
    });
    const inherited = buildCalibrationPrepareRequest(study);
    expect(inherited.params).not.toHaveProperty('reasoning_effort');
    study.arms_plan!.reasoning_effort = 'high';
    expect(buildCalibrationPrepareRequest(study).params).toStrictEqual({
      ...inherited.params,
      reasoning_effort: 'high',
    });
    expect(buildKnownAnswerPrepareRequest(study).params).not.toHaveProperty('reasoning_effort');
    study.arms_plan!.job_key = 'cap_harbor_regression';
    expect(() => buildCalibrationPrepareRequest(study)).toThrow(/reasoning_effort/);
    expect(canLaunchStudyCalibration(study, true)).toBe(false);
  });

  it('refuses a calibration review with changed effort before confirmation', async () => {
    const study = makeSealedStudy({
      arms_plan: { job_key: 'cap_harbor_codex', attempts: 1, arms: [], baseline_only: true, reasoning_effort: 'high' },
    });
    const review = (params_summary: string) => {
      const card = { job_key: 'cap_harbor_codex', n_concurrent: 4, params_summary };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ card })));
      return prepareCalibrationForStudy(study);
    };
    await expect(review('job=cap_harbor_codex effort=high')).resolves.toHaveProperty('card');
    for (const summary of ['', 'effort=medium', 'effort=high effort=low'])
      await expect(review(summary)).rejects.toThrow(/reasoning effort/);
    delete study.arms_plan!.reasoning_effort;
    await expect(review('effort=high')).rejects.toThrow(/reasoning effort/);
  });

  it('refuses missing Claude instructions and refuses Claude-only instructions on Codex', () => {
    const study = makeSealedStudy();
    expect(() => buildCalibrationPrepareRequest(study)).toThrow(/stage/i);
    expect(() => buildCalibrationPrepareRequest(study, { knownBadInstructionsFile: ' ' })).toThrow(/stage/i);
    study.arms_plan!.job_key = 'cap_harbor_codex';
    expect(() => buildCalibrationPrepareRequest(study, { knownBadInstructionsFile: CONTROL_FILE })).toThrow(/Claude/);
  });

  it('refuses invalid study IDs and too little space for a unique slug without writing', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const id of ['../another', 'x'.repeat(64)]) {
      await expect(stagePlanOnlyControl(id)).rejects.toThrow(/study ID/);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(() => buildCalibrationPrepareRequest(makeSealedStudy({ study_id: 'x'.repeat(51) }))).toThrow(/stage/i);
  });

  it('applies the sealed exclusion only to Layer B and keeps candidate MCP servers out of calibration', () => {
    const study = makeSealedStudy();
    study.arms_plan = {
      ...study.arms_plan!,
      shipped_components: 'none',
      arms: [{ name: 'with-genie', mcp_servers: 'demo_cat.cap_mcp.genie' }],
    };
    expect(() => buildCalibrationPrepareRequest({ ...study, status: 'card_locked' })).toThrow(/not sealed/i);
    expect(buildKnownAnswerPrepareRequest(study).params).not.toHaveProperty('shipped_components');
    const { params } = buildCalibrationPrepareRequest(study, { knownBadInstructionsFile: CONTROL_FILE });
    expect(params.shipped_components).toBe('none');
    expect(params).not.toHaveProperty('variant');
    expect(params).not.toHaveProperty('mcp_servers');
    expect(params.arms).toStrictEqual([
      { name: 'aa-null', variant: 'cal:aa-null' },
      { name: 'known-bad', variant: 'cal:known-bad', instructions_file: CONTROL_FILE },
    ]);
  });

  it('dispatches POST /api/cc/actions/prepare and POST /api/cc/actions/confirm with CSRF header', async () => {
    const calls: Array<{ url: string; method: string; headers: unknown; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({
          url,
          method: init?.method ?? 'GET',
          headers: init?.headers,
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
        });
        if (url === '/api/cc/actions/prepare') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                confirm_token: 'tok-1',
                confirm_token_id: 'tid-1',
                expires_at: '2026-12-12T01:00:00Z',
                card: { n_concurrent: 4 },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              action_id: 'act-1',
              action_name: 'launch_known_answer',
              job_key: 'cap_known_answer',
              job_id: 101,
              run_id: 'job-555',
              result_ref: null,
              estimated_cost_usd: 0,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      })
    );

    const study = makeSealedStudy();
    await prepareKnownAnswerForStudy(study);
    await prepareCalibrationForStudy(study, { knownBadInstructionsFile: CONTROL_FILE });
    await confirmStudyTrustAction('tok-1', true);

    expect(calls).toHaveLength(3);
    expect(calls[0].url).toBe('/api/cc/actions/prepare');
    expect((calls[0].body as { action_name: string }).action_name).toBe('launch_known_answer');
    expect(calls[1].url).toBe('/api/cc/actions/prepare');
    expect(calls[1].body).toMatchObject({
      params: {
        n_concurrent: 4,
        arms: [
          { name: 'aa-null', variant: 'cal:aa-null' },
          { name: 'known-bad', variant: 'cal:known-bad', instructions_file: CONTROL_FILE },
        ],
      },
    });
    expect(
      (calls[1].body as { params: { calibration_mode: boolean; study_run_kind: string } }).params.calibration_mode
    ).toBe(true);
    expect((calls[1].body as { params: { study_run_kind: string } }).params.study_run_kind).toBe('calibration');
    expect(calls[2].url).toBe('/api/cc/actions/confirm');
    expect(calls[2].body).toEqual({ confirm_token: 'tok-1', acknowledge_unknown_cost: true });
  });
});
