import { describe, expect, it } from 'vitest';
import { getStudyTemplateAsset } from '@app/server/assistant/study-templates';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { validateStudySubject } from '@app/server/studies';
import {
  assessStudioReadiness,
  offlineBlocker,
  parseStudioExecution,
  proposedSdkComparison,
  publishedToolComparison,
  studioSetupError,
  unavailableStudioInventory,
} from '@app/shared/studio-readiness';
import type { StudyArmsPlan, StudySpecRevision } from '@app/shared/study-types';

function fixture(id = 'first_measurement_v1'): StudySpecRevision {
  const { design, ...raw } = getStudyTemplateAsset(id)!.body;
  const subject = validateStudySubject(raw);
  return {
    ...compileStudyDesign(design, subject),
    study_id: 'demo',
    subject,
    status: 'draft',
    revision_num: 1,
    current_step: 3,
    owner_user: 'owner@example.com',
    assistant_session_id: null,
    value_card_digest: null,
    study_lock_digest: null,
    card_locked_at: null,
    card_locked_by: null,
    study_locked_at: null,
    study_locked_by: null,
    created_at: '2026-01-01',
  };
}
describe('Execution and evidence in a fresh evaluation', () => {
  it('limits offline preparation to eligible cases after locking and keeps full coverage counts', () => {
    const study = fixture();
    const rows = study.claims_matrix!.rows;
    for (let i = 0; i < 26; i++) {
      rows.push({
        ...rows[0],
        task_slug: 'installed-' + i,
        prompt_goal: 'Run the documented commands.',
        ...(i % 2
          ? { origin: 'from_session' as const }
          : {
              proof_status: { good: true, weak: true, nop: true, integrity: true },
            }),
      });
    }
    expect(assessStudioReadiness(study).canPrepare).toBe(false);
    study.status = 'card_locked';
    expect(offlineBlocker(study)).toBeNull();
    expect(assessStudioReadiness(study)).toMatchObject({ canPrepare: true, taskCount: 27 });
    rows[0].prompt_goal = 'Deploy the app to a live workspace.';
    expect(offlineBlocker(study)).toContain('live workspace');
    rows.shift();
    expect(assessStudioReadiness(study).canPrepare).toBe(false);
  });

  it('accepts native subagents only for a native factory and checks the actual direct comparison', () => {
    const study = fixture('sdk_factory_comparison_v1');
    const plan: StudyArmsPlan = {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      arms: [{ name: 'factory', subagents_dir: '/Volumes/test_cat/cap_evals/study_config/subagents/example' }],
    };
    study.purpose_brief!.execution!.harness = 'claude-code';
    expect(studioSetupError(study, plan)).toContain('SDK');
    study.subject.subject_ref = study.purpose_brief!.summary = 'Compare a native factory against a single agent.';
    expect(studioSetupError(study, plan)).toBeNull();
    study.purpose_brief!.execution!.target = 'Mason SDK';
    expect(studioSetupError(study, plan)).toContain('SDK');
    const root = '/Volumes/test_cat/cap_evals/study_config/byo/demo-release';
    const sha = 'a'.repeat(64);
    const runtime = (study.subject.byo_runtime = {
      runtime_kind: 'python_sdk',
      sdk_package: 'mason-sdk==1.2.3',
      sdk_wheel_sha256: sha,
      driver_argv_json: '["/opt/approved/driver"]',
      agent_dir_ref: root + '/config',
    });
    const pin = (study.environment!.byo_runtime_pin = {
      strategy: 'hash_pinned_requirements',
      setup_requirements_path: root + '/requirements.lock',
      setup_requirements_lock: 'mason_sdk==1.2.3 --hash=sha256:' + sha,
      config_dir: runtime.agent_dir_ref,
    });
    plan.arms.push(
      { name: 'guided', skills: 'example.skills.mason' },
      {
        name: 'sdk',
        agent: 'command',
        command_argv_json: runtime.driver_argv_json,
        command_setup_requirements: pin.setup_requirements_path,
        command_config_dir: pin.config_dir,
      }
    );
    study.status = 'card_locked';
    study.purpose_brief!.execution!.kind = 'sdk';
    expect(proposedSdkComparison(study)).toMatchObject({
      job_key: 'cap_harbor_regression',
      attempts: 5,
      shipped_components: 'none',
      arms: [
        {
          agent: 'command',
          command_argv_json: runtime.driver_argv_json,
          command_config_dir: pin.config_dir,
          command_setup_requirements: pin.setup_requirements_path,
        },
      ],
    });
    expect(studioSetupError(study, plan)).toBeNull();
    study.purpose_brief!.execution!.target = 'Mason SDK v1.2.4';
    expect(studioSetupError(study, plan)).toContain('SDK');
    study.purpose_brief!.execution!.target = 'Mason SDK v1.2.3';
    expect(studioSetupError(study, plan)).toBeNull();
    expect(studioSetupError(study, { ...plan, report_pair: { reference: 'guided', candidate: 'factory' } })).toContain(
      'SDK'
    );
    for (const lock of [
      'other-sdk==1.2.3 --hash=sha256:' + sha,
      'mason-sdk==2.0 --hash=sha256:' + sha,
      'mason-sdk==1.2.3 --hash=sha256:' + 'b'.repeat(64),
      '# mason-sdk==1.2.3 --hash=sha256:' + sha + '\nother==1 --hash=sha256:' + sha,
    ]) {
      pin.setup_requirements_lock = lock;
      expect(studioSetupError(study, plan)).toContain('SDK');
    }
    runtime.sdk_package = 'other==1';
    expect(proposedSdkComparison(study)).toBeNull();
    expect(studioSetupError(study, plan)).toContain('SDK');
  });

  it('requires the reviewed wheel digest for an SDK baked into a custom image', () => {
    const study = fixture();
    study.purpose_brief!.execution = { kind: 'sdk', harness: 'codex', verification: 'offline', target: 'Sample SDK' };
    const config = '/Volumes/test_cat/cap_evals/study_config/byo/demo-release/config';
    const driver = '["/opt/approved/driver"]';
    const sha = 'a'.repeat(64);
    study.subject.byo_runtime = {
      runtime_kind: 'container_baked',
      driver_argv_json: driver,
      agent_dir_ref: config,
      sdk_package: 'sample-sdk==2',
      sdk_wheel_sha256: sha,
    };
    const wheel = {
      package_spec: 'sample-sdk==2',
      sha256: sha,
      volume_path: '/Volumes/test_cat/cap_evals/upload_inbox/sample.whl',
    };
    study.environment = {
      mode: 'custom_image',
      image_slug: 'sample',
      base_image: 'sample@sha256:' + 'c'.repeat(64),
      byo_runtime_pin: { strategy: 'custom_image', config_dir: config, sdk_pins: [wheel] },
    };
    const plan: StudyArmsPlan = {
      job_key: 'cap_harbor_codex',
      attempts: 3,
      arms: [{ name: 'sample', agent: 'command', command_config_dir: config, command_argv_json: driver }],
    };
    expect(studioSetupError(study, plan)).toBeNull();
    wheel.sha256 = 'b'.repeat(64);
    expect(studioSetupError(study, plan)).toContain('SDK');
  });
  it('keeps the real handoff goal when a matching product has examples but no usable installation', () => {
    const study = fixture('sdk_factory_comparison_v1');
    study.purpose_brief!.execution = {
      harness: 'claude-code',
      kind: 'sdk',
      target: 'Mason SDK',
      verification: 'clean_install',
    };
    const inventory = unavailableStudioInventory();
    inventory.suites = {
      state: 'checked',
      matches: [{ name: 'mason-evaluation', taskCount: 10, proofCount: 0, examples: ['mason-cost-attribution'] }],
    };
    inventory.runtime = { state: 'checked', matches: [] };
    inventory.published = {
      state: 'checked',
      agents: [{ harness: 'claude-code', model: 'example.agent.default' }],
      skills: ['example.skills.mason'],
      tools: [],
    };
    const result = assessStudioReadiness(study, inventory);
    expect(result).toMatchObject({ canPrepare: false, taskCount: 4, trials: null, inventory });
    expect(result.blockers.join(' ')).toMatch(/offline tests.*Mason SDK/);
    expect(
      studioSetupError(study, {
        job_key: 'cap_harbor_regression',
        arms: [{ name: 'mason', skills: 'example.skills.mason' }],
        attempts: 3,
      })
    ).toContain('executable setup');
    expect(study.arms_plan).toBeNull();
  });
  it('supports offline generation separately from runtime verification and never counts repeats as new cases', () => {
    const study = fixture();
    study.purpose_brief!.execution = {
      harness: 'claude-code',
      kind: 'sdk',
      target: 'Mason SDK',
      verification: 'offline',
    };
    study.arms_plan = null;
    const result = assessStudioReadiness(study);
    expect(result.canPrepare).toBe(true);
    expect(result.blockers.join(' ')).toContain('Mason SDK');
    expect(result.trials).toBeNull();
    expect(result.taskCount).toBe(study.claims_matrix!.rows.length);
  });
  it.each([
    'Install dependencies from scratch.',
    'Follow the instructions on a clean machine.',
    'Deploy the app to a live workspace.',
    'Run the documented commands.',
  ])('refuses contradictory or legacy criteria before generating files: %s', (text) => {
    const s = fixture();
    s.value_card!.claims[0].ground_truth_ref = text;
    expect(offlineBlocker(s)).toBeTruthy();
    delete s.purpose_brief!.execution;
    expect(assessStudioReadiness(s).canPrepare).toBe(false);
  });
  it('does not turn an unverified service name, availability claim or user-controlled path into execution evidence', () => {
    for (const props of [
      { verified: true },
      { target: '../config' },
      { target: 'https://example.com' },
      { harness: 'unknown' },
    ])
      expect(() =>
        parseStudioExecution({ kind: 'sdk', harness: 'claude-code', verification: 'offline', ...props })
      ).toThrow();
  });
  it('only proposes an isolated tool comparison for an exact requested published service', () => {
    const study = fixture('sdk_factory_comparison_v1');
    const tool = 'example.ai.search';
    study.purpose_brief!.execution = { harness: 'codex', kind: 'tool', target: tool, verification: 'offline' };
    expect(publishedToolComparison(study, ['example.ai.search_v2'])).toBeNull();
    expect(publishedToolComparison(study, [tool, tool])).toBeNull();
    const plan = publishedToolComparison(study, [tool])!;
    expect(studioSetupError(study, plan)).toBeNull();
    expect(studioSetupError(study, { ...plan, shipped_components: undefined })).toContain(tool);
    delete study.purpose_brief!.execution.target;
    expect(studioSetupError(study, plan)).toContain('full tool service name');
    expect(studioSetupError(study, { ...plan, shipped_components: undefined })).toContain('full tool service name');
    expect(studioSetupError(study, { ...plan, baseline_only: true, arms: [] })).toBeNull();
    study.purpose_brief!.execution.target = tool;
    const pair = {
      ...plan,
      arms: [{ name: 'other', mcp_servers: 'example.ai.other' }, ...plan.arms],
      report_pair: { reference: 'other', candidate: 'with-tool' },
    };
    expect(studioSetupError(study, pair)).toBeNull();
    expect(studioSetupError(study, { ...pair, shipped_components: undefined })).toContain(tool);
    for (const arm of [
      { name: 'search', skills: tool },
      { name: 'search', mcp_servers: tool + '_v2' },
      { name: 'search', variant: 'with-tool' },
    ])
      expect(studioSetupError(study, { ...plan, arms: [arm] })).toContain(tool);
    expect(
      studioSetupError(study, {
        ...plan,
        arms: [...plan.arms, { name: 'also', mcp_servers: tool }],
        report_pair: { reference: 'also', candidate: 'with-tool' },
      })
    ).toContain(tool);
    expect(plan).toMatchObject({
      job_key: 'cap_harbor_codex',
      shipped_components: 'none',
      attempts: study.value_card?.planned_attempts,
      arms: [{ mcp_servers: tool }],
    });
    study.purpose_brief!.execution.kind = 'sdk';
    expect(publishedToolComparison(study, [tool])).toBeNull();
    expect(studioSetupError(study, plan)).toBeTruthy();
  });
});
