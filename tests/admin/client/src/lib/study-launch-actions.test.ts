import { describe, expect, it } from 'vitest';
import {
  buildStep9MeasurementRequest,
  resolveStep9LaunchContext,
  validatePreparedStudyBinding,
} from '@/lib/study-launch-actions';
import type { PrepareActionResponse } from '@app/shared/action-types';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { projectStudyArmToBrokerSpec } from '@app/shared/study-types';

import {
  CARD_DIGEST,
  LOCK_DIGEST,
  SUITE_DIGEST,
  DRIFT_DIGEST,
  VALID_CLAUDE_MODEL,
  VALID_CODEX_MODEL,
  makeCalibratedStudy,
  makeReceipt,
} from '../../../shared/study-launch-fixture';
function makePreparedResponse(
  bindingOverride?: Partial<NonNullable<PrepareActionResponse['card']['study_binding']>> | null
): PrepareActionResponse {
  const defaultBinding = {
    study_id: 'step9-study-1',
    study_revision: 5,
    value_card_digest: CARD_DIGEST,
    study_lock_digest: LOCK_DIGEST,
    study_suite_digest: SUITE_DIGEST,
    study_run_kind: 'measurement' as const,
  };
  return {
    confirm_token: 'tok-1',
    confirm_token_id: 'tid-1',
    expires_at: '2026-12-12T02:00:00Z',
    card: {
      action_name: 'launch_eval_run',
      job_key: 'cap_harbor_regression',
      target_resource: 'cap_harbor_regression:77',
      suite: 'envs/prod/suites/sql-migration.yaml',
      arms: [{ name: 'candidate-skill', agent: 'claude-code', skills: 'sql-migration', model: VALID_CLAUDE_MODEL }],
      attempts: 5,
      n_concurrent: 3,
      estimated_cost_usd: 12.5,
      cost_basis_note: 'Estimated list cost.',
      spend_counting_note: 'Counts against cap.',
      requires_unknown_cost_ack: false,
      unknown_cost_warning: null,
      reason: 'Step 9 launch',
      target_part: null,
      params_sha256: SUITE_DIGEST,
      params_summary: 'study=step9-study-1',
      clicked_by: 'admin@example.com',
      audit_notice: 'Audited.',
      daily_spent_usd: 0,
      daily_cap_usd: 50,
      max_launch_usd: 25,
      has_invisible_unicode: false,
      expires_at: '2026-12-12T02:00:00Z',
      ...(bindingOverride === null ? {} : { study_binding: { ...defaultBinding, ...bindingOverride } }),
    },
  };
}

describe('study-launch-actions', () => {
  it('forwards only the sealed Codex effort for the entire Ontology comparison', () => {
    const study = makeCalibratedStudy({
      arms_plan: {
        job_key: 'cap_harbor_codex',
        current_model: VALID_CODEX_MODEL,
        attempts: 5,
        shipped_components: 'none',
        arms: [{ name: 'ontology', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS }],
      },
    });
    const resolve = () => resolveStep9LaunchContext(study, [makeReceipt()], true);
    const request = () => {
      const result = resolve();
      if (!result.ok) throw new Error(result.reason);
      return buildStep9MeasurementRequest(result.context);
    };
    const inherited = request();
    expect(inherited).not.toHaveProperty('reasoning_effort');
    study.arms_plan!.reasoning_effort = 'high';
    expect(request()).toStrictEqual({ ...inherited, reasoning_effort: 'high' });
    const locked = resolve();
    if (!locked.ok) throw new Error(locked.reason);
    const prepared = makePreparedResponse();
    prepared.card.job_key = 'cap_harbor_codex';
    expect(validatePreparedStudyBinding(prepared, locked.context).ok).toBe(false);
    prepared.card.params_summary += ' effort=high';
    expect(validatePreparedStudyBinding(prepared, locked.context).ok).toBe(true);
    prepared.card.params_summary += ' effort=medium';
    expect(validatePreparedStudyBinding(prepared, locked.context).ok).toBe(false);
    study.arms_plan!.job_key = 'cap_harbor_regression';
    const refused = resolve();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toMatch(/reasoning_effort/);
  });

  it('blocks read-only caller, unsealed/archived study, missing/failing/drifted calibration, or invalid suite_digest', () => {
    const study = makeCalibratedStudy();
    const receipt = makeReceipt();

    expect(resolveStep9LaunchContext(study, [receipt], false)).toMatchObject({ ok: false, needsCalibration: false });
    expect(resolveStep9LaunchContext(makeCalibratedStudy({ status: 'draft' }), [receipt], true)).toMatchObject({
      ok: false,
      needsCalibration: false,
    });
    expect(resolveStep9LaunchContext(makeCalibratedStudy({ status: 'archived' }), [receipt], true)).toMatchObject({
      ok: false,
      needsCalibration: false,
    });
    expect(resolveStep9LaunchContext(study, [], true)).toMatchObject({ ok: false, needsCalibration: true });
    expect(resolveStep9LaunchContext(study, [makeReceipt({ overall_trust_status: 'fail' })], true)).toMatchObject({
      ok: false,
      needsCalibration: true,
    });
    expect(resolveStep9LaunchContext(study, [makeReceipt({ study_lock_digest: DRIFT_DIGEST })], true)).toMatchObject({
      ok: false,
      needsCalibration: true,
    });
    expect(resolveStep9LaunchContext(study, [makeReceipt({ suite_digest: 'not-a-hex64' })], true)).toMatchObject({
      ok: false,
      needsCalibration: true,
    });
  });

  it('refuses bare suite names, non-shortest suite paths, bare model names, wrong provider prefix, and wrong catalog', () => {
    const receipt = makeReceipt();

    const bareSuite = makeCalibratedStudy({ claims_matrix: { suite_name: 'sql-migration-v1', rows: [] } });
    expect(resolveStep9LaunchContext(bareSuite, [receipt], true)).toMatchObject({
      ok: false,
      needsCalibration: false,
    });

    const nonShortestSuite = makeCalibratedStudy({
      claims_matrix: { suite_name: 'suites/../suites/calibrated.yaml', rows: [] },
    });
    expect(resolveStep9LaunchContext(nonShortestSuite, [receipt], true)).toMatchObject({
      ok: false,
      needsCalibration: false,
    });

    const bareCurrentModel = makeCalibratedStudy({
      arms_plan: {
        job_key: 'cap_harbor_regression',
        attempts: 5,
        n_concurrent: 2,
        current_model: 'databricks-claude-sonnet-4-5',
        arms: [{ name: 'candidate-skill', skills: 'sql-migration' }],
      },
    });
    expect(resolveStep9LaunchContext(bareCurrentModel, [receipt], true)).toMatchObject({
      ok: false,
      needsCalibration: false,
    });

    const bareArmModel = makeCalibratedStudy({
      arms_plan: {
        job_key: 'cap_harbor_regression',
        attempts: 5,
        n_concurrent: 2,
        arms: [{ name: 'candidate-skill', model: 'databricks-claude-sonnet-4-5' }],
      },
    });
    expect(resolveStep9LaunchContext(bareArmModel, [receipt], true)).toMatchObject({
      ok: false,
      needsCalibration: false,
    });

    const wrongProviderArm = makeCalibratedStudy({
      arms_plan: {
        job_key: 'cap_harbor_regression',
        attempts: 5,
        n_concurrent: 2,
        arms: [{ name: 'candidate-skill', model: VALID_CODEX_MODEL }],
      },
    });
    expect(resolveStep9LaunchContext(wrongProviderArm, [receipt], true)).toMatchObject({
      ok: false,
      needsCalibration: false,
    });

    const wrongCatalog = resolveStep9LaunchContext(makeCalibratedStudy(), [receipt], true, 'other_cat');
    expect(wrongCatalog).toMatchObject({ ok: false, needsCalibration: false });
  });

  it('filters receipts by study_id and both digests BEFORE picking the latest (matching broker.ts:2033-2040)', () => {
    const study = makeCalibratedStudy();
    const matchingOlder = makeReceipt({
      calibration_id: 'cal-match',
      recorded_at: '2026-12-12T01:00:00Z',
      overall_trust_status: 'pass',
    });
    const unrelatedNewerStudy = makeReceipt({
      calibration_id: 'cal-other-study',
      study_id: 'other-study',
      recorded_at: '2026-12-12T03:00:00Z',
      overall_trust_status: 'fail',
    });
    const staleDigestNewer = makeReceipt({
      calibration_id: 'cal-stale-digest',
      study_lock_digest: DRIFT_DIGEST,
      recorded_at: '2026-12-12T04:00:00Z',
      overall_trust_status: 'fail',
    });

    // Unrelated/stale newer receipts must not shadow the matching receipt.
    const ok = resolveStep9LaunchContext(study, [unrelatedNewerStudy, staleDigestNewer, matchingOlder], true);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.context.calibrationId).toBe('cal-match');
    }

    // A passing receipt belonging to another study_id must NEVER unlock this study.
    const otherPass = makeReceipt({
      calibration_id: 'cal-other-pass',
      study_id: 'other-study',
      overall_trust_status: 'pass',
    });
    expect(resolveStep9LaunchContext(study, [otherPass], true)).toMatchObject({
      ok: false,
      needsCalibration: true,
    });
  });

  it('runs the published setup alone only for an explicit baseline plan with a matching receipt', () => {
    const study = makeCalibratedStudy();
    study.arms_plan = { ...study.arms_plan!, baseline_only: true, arms: [] };
    expect(resolveStep9LaunchContext(study, [makeReceipt()], true).ok).toBe(false);
    study.value_card!.claims[0].pre_registered_claim = 'baseline';
    expect(resolveStep9LaunchContext(study, [], true).ok).toBe(false);
    expect(resolveStep9LaunchContext(study, [makeReceipt()], false).ok).toBe(false);
    const result = resolveStep9LaunchContext(study, [makeReceipt()], true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const launch = buildStep9MeasurementRequest(result.context);
    expect(launch).toMatchObject({ arms: [], study_run_kind: 'measurement', study_suite_digest: SUITE_DIGEST });
    expect(launch.pre_registered_claim).toBeUndefined();
    study.arms_plan.arms = [{ name: 'unexpected' }];
    expect(resolveStep9LaunchContext(study, [makeReceipt()], true).ok).toBe(false);
  });

  it('builds exact study-bound LaunchEvalRunInput with study_run_kind="measurement", locked candidate arms only, and zero calibration_mode', () => {
    const study = makeCalibratedStudy();
    const res = resolveStep9LaunchContext(study, [makeReceipt()], true, 'demo_cat');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const req = buildStep9MeasurementRequest(res.context);
    expect(req).toMatchObject({
      job_key: 'cap_harbor_regression',
      suite: 'envs/prod/suites/sql-migration.yaml',
      attempts: 5,
      n_concurrent: 3,
      model: VALID_CLAUDE_MODEL,
      study_id: 'step9-study-1',
      study_revision: 5,
      value_card_digest: CARD_DIGEST,
      study_lock_digest: LOCK_DIGEST,
      study_suite_digest: SUITE_DIGEST,
      study_run_kind: 'measurement',
    });
    expect(req.calibration_mode).toBeUndefined();
    expect(req).not.toHaveProperty('shipped_components');
    expect(req.arms).toEqual([
      {
        name: 'candidate-skill',
        agent: 'claude-code',
        skills: 'sql-migration',
        model: VALID_CLAUDE_MODEL,
      },
    ]);
  });

  it('measures Claude with Genie only on the explicit candidate when published components are excluded', () => {
    const study = makeCalibratedStudy();
    const candidate = { name: 'with-genie', mcp_servers: 'demo_cat.cap_mcp.genie' };
    study.arms_plan = { ...study.arms_plan!, shipped_components: 'none', arms: [{ name: 'current' }, candidate] };
    const result = resolveStep9LaunchContext(study, [makeReceipt()], true);
    if (!result.ok) throw new Error(result.reason);
    const request = buildStep9MeasurementRequest(result.context);
    expect(request.shipped_components).toBe('none');
    expect(request.arms).toStrictEqual([candidate]);
    expect(request).not.toHaveProperty('mcp_servers');
    expect(request).not.toHaveProperty('variant');
  });

  it('withholds confirmation when a previously sealed launch disagrees with its locked attempt count', () => {
    const legacy = makeCalibratedStudy();
    legacy.arms_plan = { ...legacy.arms_plan!, attempts: 3 };
    const result = resolveStep9LaunchContext(legacy, [makeReceipt()], true, 'demo_cat');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/attempts/);
  });
  it('round-trips BYO arm wheelhouse field command_pip_find_links through shared projectStudyArmsPlanToBrokerArms', () => {
    const wheelhouseDir = '/Volumes/demo_cat/cap_evals/study_config/byo/s1/wheelhouse';
    const byoStudy = makeCalibratedStudy({
      value_card: { ...makeCalibratedStudy().value_card!, planned_attempts: 3 },
      arms_plan: {
        job_key: 'cap_harbor_regression',
        attempts: 3,
        n_concurrent: 2,
        arms: [
          { name: 'current' },
          {
            name: 'byo-arm',
            kind: 'command',
            agent: 'command',
            command_argv_json: '["/opt/venv/bin/python","-I","/etc/cfg/driver.py"]',
            command_setup_requirements: '/Volumes/demo_cat/cap_evals/study_config/byo/s1/requirements.txt',
            command_pip_find_links: wheelhouseDir,
            command_config_dir: '/Volumes/demo_cat/cap_evals/study_config/byo/s1/config',
            command_env_allowlist: ['CAP_ARM=byo'],
          },
        ],
      },
    });

    const res = resolveStep9LaunchContext(byoStudy, [makeReceipt()], true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const req = buildStep9MeasurementRequest(res.context);
    expect(req.arms).toEqual([projectStudyArmToBrokerSpec(byoStudy.arms_plan!.arms[1])]);
    expect(req.arms[0].command_pip_find_links).toBe(wheelhouseDir);
    expect('kind' in req.arms[0]).toBe(false);
  });

  it('fails closed in validatePreparedStudyBinding when study_binding is missing, wrong kind, or disagrees on any identity field', () => {
    const res = resolveStep9LaunchContext(makeCalibratedStudy(), [makeReceipt()], true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ctx = res.context;

    expect(validatePreparedStudyBinding(makePreparedResponse(), ctx).ok).toBe(true);
    expect(validatePreparedStudyBinding(makePreparedResponse(null), ctx).ok).toBe(false);
    expect(validatePreparedStudyBinding(makePreparedResponse({ study_run_kind: 'calibration' }), ctx).ok).toBe(false);
    expect(validatePreparedStudyBinding(makePreparedResponse({ study_id: 'other-study' }), ctx).ok).toBe(false);
    expect(validatePreparedStudyBinding(makePreparedResponse({ study_revision: 6 }), ctx).ok).toBe(false);
    expect(validatePreparedStudyBinding(makePreparedResponse({ value_card_digest: DRIFT_DIGEST }), ctx).ok).toBe(false);
    expect(validatePreparedStudyBinding(makePreparedResponse({ study_lock_digest: DRIFT_DIGEST }), ctx).ok).toBe(false);
    expect(validatePreparedStudyBinding(makePreparedResponse({ study_suite_digest: DRIFT_DIGEST }), ctx).ok).toBe(
      false
    );
    expect(validatePreparedStudyBinding(makePreparedResponse({ study_suite_digest: undefined }), ctx).ok).toBe(false);
  });
});
