import { describe, expect, it } from 'vitest';
import { getStudyTemplateAsset } from '@app/server/assistant/study-templates';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { validateStudySubject } from '@app/server/studies';
import { readOntologyService } from '@app/server/assistant/studio-ontology';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { unchangedSetup } from '@/lib/studio-setup';
import { setupAlternatives, setupDescription } from '@app/shared/studio-provision';
import { CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE, readerPlan } from '@app/shared/studio-readers';
import { protectedMatrix } from '../server/protected-reader-fixture';
import {
  assessStudioReadiness,
  offlineBlocker,
  parseStudioExecution,
  proposedSdkComparison,
  readerInventory,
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
describe('Studio prepares isolated configurations', () => {
  it('distinguishes a new protected request, legacy ownership block and an approved Sandbox', () => {
    const study = fixture('data_comparison_v1');
    study.claims_matrix = protectedMatrix('envs/prod/suites/demo.yaml', 'C1');
    const inventory = unavailableStudioInventory();
    const assess = () => assessStudioReadiness(study, inventory);
    const base = { protectedGrading: true, broadMetastoreOwner: true } as const;
    inventory.readers = { ...base, state: 'missing' };
    expect(assess().nextAction).toContain('--prepare-readers');
    expect(assess().nextAction).toContain('--controlled-query');
    expect(assess().nextAction).toContain(CONTROLLED_QUERY_NOTICE);
    expect(assess().nextAction).not.toContain(RESTRICTED_SANDBOX_NOTICE);
    expect(assess().inventory.readers?.restrictedSandbox).toBeUndefined();
    expect(assess().inventory.readers?.controlledQuery).toBeUndefined();
    inventory.readers = { state: 'missing', protectedGrading: true };
    expect(assess().nextAction).toContain(RESTRICTED_SANDBOX_NOTICE);
    inventory.readers = { ...base, state: 'blocked', issue: 'metastore' };
    expect(assess().nextAction).toContain('eval reuse STUDY_ID --as NEW_ID');
    expect(assess().nextAction).toContain('eval access NEW_ID --prepare-readers');
    inventory.readers = { ...base, state: 'approved', allowSyntheticNames: true };
    expect(assess().nextAction).toContain('eval reuse');
    inventory.readers = { ...base, state: 'approved', restrictedSandbox: true };
    expect(assess().nextAction).toContain('model-free known-answer');
    expect(assess().nextAction.split(RESTRICTED_SANDBOX_NOTICE)).toHaveLength(2);
    expect(assess().environmentChecks?.some((c) => c.status === 'Check released')).toBe(false);
  });

  it('discloses controlled query from registration to release without inferring access or a score', () => {
    const study = fixture('data_comparison_v1');
    study.claims_matrix = protectedMatrix('envs/prod/suites/demo.yaml', 'C1');
    study.status = 'study_locked';
    study.study_lock_digest = 'a'.repeat(64);
    study.arms_plan = readerPlan(study, 'b'.repeat(64), 'openai/kit.cap_gateway.coding_astra');
    const inventory = unavailableStudioInventory();
    const assess = () => assessStudioReadiness(study, inventory);
    const policy = { restrictedSandbox: true, controlledQuery: true } as const;
    for (const state of ['available', 'approved'] as const) {
      inventory.readers = { state, ...policy, protectedGrading: true };
      const result = assess();
      expect(result.inventory.readers).toMatchObject(policy);
      expect(result.nextAction).toContain(CONTROLLED_QUERY_NOTICE);
      expect(result.nextAction).not.toContain(RESTRICTED_SANDBOX_NOTICE);
      expect(result.canPrepare).toBe(false);
      expect(result.environmentChecks?.find((c) => c.resource === 'Warehouse and data isolation')?.detail).toContain(
        'trusted runner'
      );
    }
    for (const visibility of ['hidden', 'names_only', undefined] as const) {
      inventory.readers = {
        state: 'approved',
        ...policy,
        protectedGrading: true,
        preflight: { state: 'released', seconds: 7, visibility },
      };
      const result = assess();
      expect(result.nextAction).toContain(visibility === 'hidden' ? 'grader receipt' : 'could not be matched');
      expect(result.environmentChecks?.some((c) => c.status === 'Check released')).toBe(visibility === 'hidden');
      inventory.readers = { state: 'released', ...policy, visibility };
      expect(assess().nextAction).toContain(visibility === 'hidden' ? CONTROLLED_QUERY_NOTICE : 'could not be matched');
    }
    inventory.readers = { state: 'released', ...policy, visibility: 'hidden' };
    study.purpose_brief!.execution!.harness = 'claude-code';
    expect(assess().inventory.readers?.unverifiedCheck).toBe(true);
    expect(assess().nextAction).not.toContain(CONTROLLED_QUERY_NOTICE);
  });

  it('offers a fresh comparison only for a failed direct SQL Sandbox, after cleanup', () => {
    const study = fixture('data_comparison_v1');
    study.claims_matrix = protectedMatrix('envs/prod/suites/demo.yaml', 'C1');
    const inventory = unavailableStudioInventory();
    const assess = () => assessStudioReadiness(study, inventory);
    const review = {
      state: 'approved',
      restrictedSandbox: true,
      protectedGrading: true,
      preflight: { state: 'blocked', seconds: 20, issue: 'sql_definition' },
    } as const;
    inventory.readers = review;
    expect(assess().nextAction).toContain('SQL DESCRIBE');
    expect(assess().nextAction).toContain('eval reuse STUDY_ID --as NEW_ID');
    expect(assess().nextAction).toContain('--prepare-readers --controlled-query');
    expect(assess().nextAction).not.toContain('eval known-answer');
    inventory.readers = { ...review, controlledQuery: true };
    expect(assess().nextAction).not.toContain('eval reuse');
    inventory.readers = { ...review, state: 'attention' };
    expect(assess().nextAction).toContain('Cleanup is unverified');
    expect(assess().nextAction).not.toContain('--controlled-query');
  });

  it.each(['hidden', 'names_only', undefined] as const)(
    'requires verified hidden names inside each restricted Sandbox (%s)',
    (visibility) => {
      const study = fixture('data_comparison_v1');
      study.claims_matrix = protectedMatrix('envs/prod/suites/demo.yaml', 'C1');
      const inventory = unavailableStudioInventory();
      inventory.readers = {
        state: 'approved',
        restrictedSandbox: true,
        protectedGrading: true,
        preflight: { state: 'released', seconds: 7, visibility },
      };
      const result = assessStudioReadiness(study, inventory);
      const isolation = result.environmentChecks?.find((c) => c.resource === 'Warehouse and data isolation');
      expect(isolation?.status).toBe(visibility === 'hidden' ? 'Check released' : 'Review needed');
      expect(isolation?.detail).toContain('outside the Sandbox');
      expect(result.inventory.readers?.preflight?.visibility).toBe(visibility === 'hidden' ? 'hidden' : undefined);
      expect(result.nextAction).toContain(visibility === 'hidden' ? 'grader receipt' : 'could not be matched');
    }
  );

  it.each([
    { state: 'blocked', issue: 'metastore' },
    { state: 'approved', allowSyntheticNames: true, preflight: { state: 'blocked', issue: 'metastore', seconds: 0 } },
  ] as const)('explains inherited authority before further reader work ($#)', (review) => {
    const inventory = unavailableStudioInventory();
    inventory.readers = review;
    const result = assessStudioReadiness(fixture('data_comparison_v1'), inventory);
    expect(result.canPrepare).toBe(false);
    expect(result.blockers[0]).toBe(result.nextAction);
    expect(result.nextAction).toMatch(/every service principal/i);
    expect(result.nextAction).toContain('restricted execution path');
    expect(result.nextAction).toContain('excludes both readers');
    expect(result.nextAction).toContain('recheck reader access');
    expect(result.nextAction).not.toMatch(
      /retry|eval known-answer|eval reuse|register|prepare-readers|approve temporary/i
    );
    const isolation = result.environmentChecks?.find((row) => row.resource === 'Warehouse and data isolation');
    expect(isolation).toMatchObject({ role: 'Both readers', status: 'Review needed' });
    expect(isolation?.detail).toContain('object definitions');
    expect(assessStudioReadiness(fixture(), inventory).nextAction).not.toContain('metastore');
  });

  it.each(['attention', 'cleaning'] as const)('keeps %s ahead of ownership guidance', (state) => {
    const inventory = unavailableStudioInventory();
    inventory.readers = { state, preflight: { state: 'blocked', issue: 'metastore', seconds: 0 } };
    const result = assessStudioReadiness(fixture('data_comparison_v1'), inventory);
    expect(result.nextAction).toMatch(/cleanup/i);
    expect(result.nextAction).not.toMatch(/retry|eval known-answer|metastore/);
  });

  it('derives the environment from the selected workflow without disclosing private settings', () => {
    const study = fixture();
    const inventory = unavailableStudioInventory();
    inventory.published = {
      state: 'checked',
      tools: ['kit.tools.search'],
      skills: [],
      agents: [{ harness: 'codex', model: 'kit.cap_gateway.demo' }],
    };
    study.purpose_brief!.execution = { kind: 'offline', harness: 'codex', verification: 'offline' };
    study.arms_plan = {
      job_key: 'cap_harbor_codex',
      baseline_only: true,
      attempts: 2,
      shipped_components: 'none',
      arms: [],
    };
    const resources = () => assessStudioReadiness(study, inventory).environmentChecks!;
    expect(resources().map((item) => item.resource)).toEqual(['Sandbox and model', 'Acceptance checks']);
    study.arms_plan = {
      ...study.arms_plan,
      baseline_only: undefined,
      arms: [{ name: 'search', mcp_servers: 'kit.tools.search' }],
    };
    expect(resources()).toContainEqual(
      expect.objectContaining({ role: 'Trial', resource: 'MCP services', status: 'Configured' })
    );
    study.arms_plan.arms = [{ name: 'driver', agent: 'command', command_argv_json: 'private-argument' }];
    study.environment = { mode: 'custom_image', image_slug: 'private-image' };
    expect(resources().map((r) => r.resource)).toEqual([
      'Sandbox and model',
      'Runtime image and packages',
      'Workflow files and entry point',
      'Acceptance checks',
    ]);
    expect(JSON.stringify(resources())).not.toMatch(/private-|kit.tools/);
    study.purpose_brief!.execution = { kind: 'workspace', harness: 'codex', verification: 'live_workspace' };
    expect(resources()).toContainEqual(
      expect.objectContaining({ resource: 'Workspace access', status: 'Review needed' })
    );
  });
  it('keeps a safe reader diagnosis in assistant inventory without Job or reader identifiers', () => {
    const study = fixture('data_comparison_v1');
    const inventory = unavailableStudioInventory();
    const review = {
      state: 'approved',
      pair: 'private-pair',
      handoff: 'private-handoff',
      preflight: {
        run: '987654',
        state: 'blocked',
        side: 'current',
        seconds: 20,
        issue: 'membership',
        error: 'private',
      },
    } as const;
    inventory.readers = review;
    const result = assessStudioReadiness(study, inventory);
    expect(result.inventory.readers).toEqual(readerInventory(review));
    expect(result.inventory.readers?.preflight).toEqual({
      state: 'blocked',
      side: 'current',
      seconds: 20,
      issue: 'membership',
    });
    expect(JSON.stringify(result)).not.toMatch(/private-pair|private-handoff|987654|"error"/);
    expect(result.nextAction).toContain('SQL engine');
    expect(result.nextAction).toContain('eval known-answer');
    expect(result.nextAction).not.toContain('eval run');
    expect(result.blockers).toContain(result.nextAction);
  });

  it('explains synthetic visibility to Studio only with complete, matching evidence', () => {
    const inventory = unavailableStudioInventory();
    const study = fixture('data_comparison_v1');
    const assess = () => assessStudioReadiness(study, inventory);
    const isolation = () => assess().environmentChecks?.find((r) => r.resource === 'Warehouse and data isolation');
    const review = {
      state: 'approved',
      allowSyntheticNames: true,
      preflight: { state: 'released', seconds: 20, visibility: 'names_only', run: '987654' },
    } as const;
    inventory.readers = review;
    expect(isolation()?.status).toBe('Check released');
    expect(isolation()?.detail).toContain('known names');
    expect(JSON.stringify(assess())).not.toContain('987654');
    inventory.readers = { ...review, preflight: { state: 'released', seconds: 20 } };
    expect(isolation()?.status).toBe('Review needed');
    expect(assess().nextAction).toContain('could not be matched');
    inventory.readers = { ...review, allowSyntheticNames: undefined };
    expect(isolation()?.status).toBe('Review needed');
    inventory.readers = { ...review, preflight: { state: 'blocked', seconds: 20, issue: 'definition' } };
    expect(assess().nextAction).toContain('object definitions');
    for (const [issue, detail] of [
      ['sql_definition', 'SQL DESCRIBE'],
      ['sql_columns', 'SQL information schema'],
      ['mcp_definition', 'MCP check'],
    ] as const) {
      inventory.readers = { ...review, preflight: { state: 'blocked', seconds: 20, issue } };
      expect(assess().nextAction).toContain(detail);
      expect(assess().nextAction).not.toContain('eval run');
    }
  });

  it.each(['cleaning', 'attention', 'released'] as const)('never infers a passing check from %s', (state) => {
    const inventory = unavailableStudioInventory();
    inventory.readers = { state: 'approved', preflight: { state, seconds: 0 } };
    const result = assessStudioReadiness(fixture('data_comparison_v1'), inventory);
    expect(result.nextAction).not.toMatch(/eval run|eval known-answer|approved for one measurement/);
    expect(result.nextAction).toMatch(/cleanup|Cleanup|receipt/);
  });

  it('keeps offline generation disabled without calling an approved comparison design-only', () => {
    const study = fixture('data_comparison_v1');
    const inventory = unavailableStudioInventory();
    inventory.readers = { state: 'approved' };
    const review = assessStudioReadiness(study, inventory);
    expect(review).toMatchObject({ canPrepare: false, setups: 2 });
    expect(review.blockers.join(' ')).not.toMatch(/Design only|register a reader/);
    expect(review.nextAction).toContain('approved for one measurement');
  });

  it.each([
    ['enabled', 'assigned to this workspace'],
    ['not_enabled', 'disabled or not configured for readers'],
    ['unverified', 'couldn’t verify the reader model opt-in'],
  ] as const)('offers only a private handoff for missing readers with model policy %s', (modelPolicy, explanation) => {
    const study = fixture('data_comparison_v1');
    const inventory = unavailableStudioInventory();
    inventory.readers = { state: 'missing', modelPolicy };
    const review = assessStudioReadiness(study, inventory);
    expect(review).toMatchObject({ canPrepare: false, setups: null, trials: null });
    expect(review.suggestedPlan).toBeUndefined();
    expect(review.nextAction).toContain(explanation);
    expect(review.nextAction).toContain('/readers');
    expect(review.nextAction).toContain('harnessops --profile PROFILE eval access STUDY_ID --prepare-readers');
    expect(review.nextAction).toContain('private proposal for operator review');
    expect(review.nextAction).toContain('Download access request for an admin');
    expect(review.nextAction).toContain('Registration, access approval and launch are separate');
  });

  it('keeps a sealed study with a missing profile bound to its original readers', () => {
    const study = fixture('data_comparison_v1');
    study.study_lock_digest = 'b'.repeat(64);
    const inventory = unavailableStudioInventory();
    inventory.readers = { state: 'missing' };
    const review = assessStudioReadiness(study, inventory);
    expect(review.nextAction).toContain('original reader registration');
    expect(review.nextAction).not.toMatch(/\/readers|--prepare-readers|Download/);
    expect(review.canPrepare).toBe(false);
  });

  it.each([null, 13, 14])('distinguishes unavailable counts from unverified cases (%s proofs)', (proofCount) => {
    const study = fixture();
    study.claims_matrix!.suite_name = 'envs/prod/suites/inventory.yaml';
    const inventory = unavailableStudioInventory();
    inventory.suites = {
      state: proofCount === null ? 'partial' : 'checked',
      matches: [{ name: 'inventory', taskCount: 14, proofCount, examples: [] }],
    };
    const reasons = assessStudioReadiness(study, inventory).blockers.join(' ');
    expect(reasons.includes('couldn’t confirm the installed verification records')).toBe(proofCount === null);
    expect(reasons.includes('still needs verification')).toBe(proofCount === 13);
  });

  const image = {
    name: 'kit.cap_images.local-mason-sdk-base',
    digest: 'sha256:' + 'a'.repeat(64),
    tag: '0.12.0-sandbox',
    accelerated: true,
  };
  function pilot() {
    const study = fixture();
    study.arms_plan = null;
    study.value_card!.claims[0].pre_registered_claim = 'better';
    study.purpose_brief!.execution = {
      kind: 'sdk',
      target: 'Mason SDK',
      harness: 'claude-code',
      verification: 'offline',
    };
    const inventory = unavailableStudioInventory();
    inventory.registry = { state: 'checked', matches: [image] };
    inventory.published = {
      state: 'checked',
      agents: [{ harness: 'claude-code', model: 'kit.gateway.standard' }],
      skills: [],
      tools: [STUDIO_MCP_SERVER],
    };
    return { study, inventory, intent: study.purpose_brief!.execution };
  }
  it('prepares a pinned native SDK setup without asking for a factory driver or mutating the draft', () => {
    const { study, inventory, intent } = pilot();
    const readiness = assessStudioReadiness(study, inventory);
    expect(readiness.canPrepare).toBe(true);
    expect(readiness.trials).toEqual(readiness.taskCount * readiness.attempts! * 2);
    const plan = readiness.suggestedPlan!;
    expect(plan).toMatchObject({
      shipped_components: 'none',
      arms: [
        {
          name: 'with-sdk',
          sdk_package: 'mason-sdk==0.12.0',
          runtime_image: image.name + '@' + image.digest,
        },
      ],
    });
    expect(unchangedSetup(plan)).toBeUndefined();
    expect(studioSetupError(study, plan)).toBeNull();
    expect(study.arms_plan).toBeNull();
    expect(setupDescription(plan)).toContain('absence');
    intent.verification = 'clean_install';
    expect(assessStudioReadiness(study, inventory)).toMatchObject({ canPrepare: false, suggestedPlan: plan });
    intent.kind = 'factory';
    expect(studioSetupError(study, plan)).toBeTruthy();
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
  });
  it('refuses ambiguous versions, partial inventory, unrelated packages, invalid image digests and cold images', () => {
    const { study, inventory, intent } = pilot();
    const plan = assessStudioReadiness(study, inventory).suggestedPlan!;
    for (const change of [
      { name: 'kit.cap_images.masonry-sdk' },
      { tag: 'latest' },
      { digest: 'sha256:zzz' },
      { accelerated: false },
    ]) {
      inventory.registry!.matches = [{ ...image, ...change }];
      expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
    }
    inventory.registry!.matches = [image, { ...image, digest: 'sha256:' + '3'.repeat(64), tag: '0.13.0-sandbox' }];
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
    expect(setupAlternatives(study, inventory).map((p) => p.arms[0].sdk_package)).toEqual([
      'mason-sdk==0.12.0',
      'mason-sdk==0.13.0',
    ]);
    intent.target = 'Mason SDK v0.12.0';
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toEqual(plan);
    inventory.registry!.state = 'partial';
    expect(setupAlternatives(study, inventory)).toEqual([]);
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
    intent.target = 'Mason SDK 0.13.0';
    expect(studioSetupError(study, plan)).toBeTruthy();
    intent.target = 'Mason SDK';
    for (const change of [
      { runtime_image: 'kit.cap_images.other@' + image.digest },
      { sdk_package: 'other==0.12.0' },
      { sdk_package: undefined },
      { skills: 'foo' },
    ])
      expect(studioSetupError(study, { ...plan, arms: [{ ...plan.arms[0], ...change }] })).toBeTruthy();
  });
  it('keeps an installed skill separate from the SDK even if both match the request', () => {
    const { study, inventory, intent } = pilot();
    inventory.installedSkills = { state: 'checked', paths: ['skills/mason-sdk/v2'] };
    intent.kind = 'skill';
    const plan = assessStudioReadiness(study, inventory).suggestedPlan!;
    expect(plan.arms).toEqual([{ name: 'with-skill', skills: 'skills/mason-sdk/v2' }]);
    expect(studioSetupError(study, plan)).toBeNull();
    expect(
      studioSetupError(study, { ...plan, arms: [{ ...plan.arms[0], mcp_servers: STUDIO_MCP_SERVER }] })
    ).toBeTruthy();
    inventory.installedSkills.paths.push('skills/mason-sdk/v3');
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
    intent.target = 'mason-sdk-v2';
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toEqual(plan);
    intent.kind = 'sdk';
    expect(studioSetupError(study, plan)).toBeTruthy();
  });
  it('pins only a unique offered Codex default on a new published-tool comparison', () => {
    const { study, inventory, intent } = pilot();
    const target = 'kit.tools.search';
    const service = 'kit.cap_gateway.coding_astra';
    intent.kind = 'tool';
    intent.harness = 'codex';
    intent.target = target;
    const agent = { harness: 'codex' as const, model: service };
    const model = { harness: 'codex' as const, service, destinations: [], fallbacks: [] };
    const published = { ...inventory.published, agents: [agent], models: [model], tools: [target] };
    const inherited = publishedToolComparison(study, [target])!;
    expect(publishedToolComparison(study, [target], published)).toStrictEqual({
      ...inherited,
      current_model: 'openai/' + service,
      reasoning_effort: 'high',
    });
    for (const patch of [{ models: [] }, { agents: [agent, agent] }, { models: [model, model] }]) {
      expect(publishedToolComparison(study, [target], { ...published, ...patch })).toStrictEqual(inherited);
    }
    study.arms_plan = inherited;
    expect(publishedToolComparison(study, [target], published)).toBeNull();
    study.arms_plan = null;
    intent.harness = 'claude-code';
    expect(publishedToolComparison(study, [target], published)).toStrictEqual({
      ...inherited,
      job_key: 'cap_harbor_regression',
    });
  });
  it('requires an exact service and the three read tools, never the whole Genie One service', async () => {
    const { study, inventory, intent } = pilot();
    intent.kind = 'tool';
    intent.target = 'Unity Ontology';
    const name = 'mcp-services/' + STUDIO_MCP_SERVER;
    const selectors = (tools: unknown) =>
      readOntologyService((path) => {
        expect(path).toBe('/api/2.1/unity-catalog/' + name);
        return Promise.resolve({ name, config: { include_tool_selectors: tools } });
      });
    expect(publishedToolComparison(study, inventory.published.tools)).toBeNull();
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
    inventory.ontology = await selectors(['ontology_search']);
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
    for (const list of [['*'], ['ontology_*'], STUDIO_MCP_TOOLS.split(',')]) {
      inventory.ontology = await selectors(list);
      if (list[0] === 'ontology_*') {
        intent.target = STUDIO_MCP_SERVER;
        study.purpose_brief!.summary = 'Compare the published KPI definition.';
        study.claims_matrix!.rows[0].lookup = {
          metric: 'scope',
          source: 'Delivery glossary v3',
          rule: 'Use the first scan',
          alternative: 'Use the label date',
        };
      }
      const plan = assessStudioReadiness(study, inventory).suggestedPlan!;
      expect(plan.arms).toEqual([
        { name: 'with-ontology', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS },
      ]);
      expect(studioSetupError(study, plan)).toBeNull();
      expect(studioSetupError(study, { ...plan, arms: [{ name: 'all', mcp_servers: STUDIO_MCP_SERVER }] })).toContain(
        'Unity Ontology'
      );
    }
    expect((await selectors([true])).state).toBe('unavailable');
    expect((await readOntologyService(() => Promise.reject(new Error('private')))).state).toBe('unavailable');
    inventory.published.tools = [];
    expect(assessStudioReadiness(study, inventory).suggestedPlan).toBeUndefined();
  });
});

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
      attempts: study.value_card!.planned_attempts,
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
