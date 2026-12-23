import { describe, expect, it } from 'vitest';
import {
  buildInitialMultiPartArmDraft,
  buildMeasureCliCommand,
  buildMeasureProposeRequest,
  buildMultiPartArmSpec,
  buildWhatChangedWhatPreset,
  computeArmDeclaredCoverage,
  computeCandidatesDeclaredCoverage,
  describeArmModels,
  filterHarnessOfferedModels,
  formatArmSetupSummary,
  formatHarborModelParam,
  makeUniqueCandidateArmName,
  resolveInstalledHarnessDefaultModel,
  suggestMultiPartArmName,
  validateCandidateArmSpecs,
  type MeasureCandidateTarget,
} from '@/lib/measure-candidate';

const SKILL_TARGET: MeasureCandidateTarget = {
  kind: 'skill',
  name: 'release-notes',
  candidateValue: 'my_cat.cap_skills_beta.release-notes-v2',
  livePricingModel: 'claude-opus-5-5',
  currentLivePricingModel: 'claude-opus-5-5',
  declaredTaskCount: 4,
  declaredTasks: ['custom/t1'],
};

const MODEL_TARGET: MeasureCandidateTarget = {
  kind: 'model',
  name: 'coding_sonnet_next',
  candidateValue: 'my_cat.cap_gateway.coding_sonnet_next',
  livePricingModel: 'claude-sonnet-5-5',
  currentLivePricingModel: 'claude-opus-5-5',
  declaredTaskCount: 0,
  declaredTasks: [],
};

describe('measure-candidate: current arm follows installed harness default', () => {
  it('resolves Claude Code and Codex defaults from applied coding-agent-config.json with coding_default/coding_codex fallback', () => {
    const modelRows = [
      {
        fqn: 'my_cat.cap_gateway.coding_default',
        shortName: 'coding_default',
        pricingDestinationModel: 'claude-sonnet-5-5',
      },
      { fqn: 'my_cat.cap_gateway.coding_opus', shortName: 'coding_opus', pricingDestinationModel: 'claude-opus-5-5' },
      { fqn: 'my_cat.cap_gateway.coding_codex', shortName: 'coding_codex', pricingDestinationModel: 'gpt-6-1-sol' },
    ];
    const enabledAgents = [
      {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        defaults: {
          default_model: 'my_cat.cap_gateway.coding_opus',
          default_sonnet_model: 'my_cat.cap_gateway.coding_default',
        },
      },
      {
        agent: 'CODING_AGENT_CODEX',
        defaults: {
          default_model: 'my_cat.cap_gateway.coding_codex',
        },
      },
    ];

    expect(
      resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents,
        modelRows,
        catalog: 'my_cat',
      })
    ).toEqual({
      fqn: 'my_cat.cap_gateway.coding_opus',
      pricingDestinationModel: 'claude-opus-5-5',
    });

    expect(
      resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_codex',
        enabledAgents,
        modelRows,
        catalog: 'my_cat',
      })
    ).toEqual({
      fqn: 'my_cat.cap_gateway.coding_codex',
      pricingDestinationModel: 'gpt-6-1-sol',
    });

    // Fallback when no agent default is set in coding-agent-config.json
    expect(
      resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents: [],
        modelRows,
        catalog: 'my_cat',
      })
    ).toEqual({
      fqn: 'my_cat.cap_gateway.coding_default',
      pricingDestinationModel: 'claude-sonnet-5-5',
    });
  });

  it('emits top-level params.model and job_parameters.model in both propose request and CLI command', () => {
    const propose = buildMeasureProposeRequest({
      target: SKILL_TARGET,
      jobKey: 'cap_harbor_regression',
      suite: 'suites/calibrated.yaml',
      attempts: 5,
      nConcurrent: 4,
      currentModel: 'my_cat.cap_gateway.coding_opus',
    });
    expect(propose.params.model).toBe('anthropic/my_cat.cap_gateway.coding_opus');
    expect(propose.params.arms).toEqual([{ name: 'cand-release-notes', skills: 'skills/release-notes/v2' }]);

    const cli = buildMeasureCliCommand({
      target: SKILL_TARGET,
      jobKey: 'cap_harbor_regression',
      selectedJobId: '42',
      suite: 'suites/calibrated.yaml',
      attempts: 5,
      nConcurrent: 4,
      currentModel: 'my_cat.cap_gateway.coding_opus',
    });
    const m = /--json '(.+)' --no-wait$/.exec(cli);
    expect(m).not.toBeNull();
    const parsed = JSON.parse(m![1]) as { job_id: number; job_parameters: Record<string, string> };
    expect(parsed.job_id).toBe(42);
    expect(parsed.job_parameters.model).toBe('anthropic/my_cat.cap_gateway.coding_opus');

    // Codex prefixes openai/
    expect(formatHarborModelParam('my_cat.cap_gateway.coding_codex', 'cap_harbor_codex')).toBe(
      'openai/my_cat.cap_gateway.coding_codex'
    );
  });

  it('describes both arms real models clearly for skill and model candidates', () => {
    expect(
      describeArmModels({
        target: SKILL_TARGET,
        jobKey: 'cap_harbor_regression',
        currentModel: 'my_cat.cap_gateway.coding_opus',
      })
    ).toEqual({
      currentModelLabel: 'my_cat.cap_gateway.coding_opus',
      candidateModelLabel: 'my_cat.cap_gateway.coding_opus + skill release-notes',
    });

    expect(
      describeArmModels({
        target: MODEL_TARGET,
        jobKey: 'cap_harbor_regression',
        currentModel: 'my_cat.cap_gateway.coding_opus',
      })
    ).toEqual({
      currentModelLabel: 'my_cat.cap_gateway.coding_opus',
      candidateModelLabel: 'my_cat.cap_gateway.coding_sonnet_next',
    });
  });

  it('labels an inherited baseline with the selected job default and preserves a selected Astra service', () => {
    const codex = { target: SKILL_TARGET, jobKey: 'cap_harbor_codex' } as const;
    expect(describeArmModels({ ...codex, currentModel: null })).toEqual({
      currentModelLabel: 'job default (coding_codex)',
      candidateModelLabel: 'job default (coding_codex) + skill release-notes',
    });
    const astra = 'my_cat.cap_gateway.coding_astra';
    expect(describeArmModels({ ...codex, currentModel: astra })).toEqual({
      currentModelLabel: astra,
      candidateModelLabel: astra + ' + skill release-notes',
    });
    expect(
      describeArmModels({ target: MODEL_TARGET, jobKey: 'cap_harbor_regression', currentModel: ' ' }).currentModelLabel
    ).toBe('job default (coding_default)');
  });

  it('M1: prefers default_model over default_opus_model / default_sonnet_model / default_haiku_model regardless of key order', () => {
    const modelRows = [
      {
        fqn: 'my_cat.cap_gateway.coding_default',
        shortName: 'coding_default',
        pricingDestinationModel: 'claude-sonnet-5-5',
      },
      { fqn: 'my_cat.cap_gateway.coding_opus', shortName: 'coding_opus', pricingDestinationModel: 'claude-opus-5-5' },
      { fqn: 'my_cat.cap_gateway.coding_fast', shortName: 'coding_fast', pricingDestinationModel: 'claude-haiku-5-5' },
    ];
    const enabledAgents = [
      {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        defaults: {
          default_opus_model: 'my_cat.cap_gateway.coding_opus',
          default_sonnet_model: 'my_cat.cap_gateway.coding_default',
          default_haiku_model: 'my_cat.cap_gateway.coding_fast',
          default_model: 'my_cat.cap_gateway.coding_default',
        },
        models: [
          'my_cat.cap_gateway.coding_default',
          'my_cat.cap_gateway.coding_opus',
          'my_cat.cap_gateway.coding_fast',
        ],
      },
    ];
    expect(
      resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents,
        modelRows,
        catalog: 'my_cat',
      })
    ).toEqual({
      fqn: 'my_cat.cap_gateway.coding_default',
      pricingDestinationModel: 'claude-sonnet-5-5',
    });
  });

  it('M2: excludes admin-only model rows from default matching', () => {
    const modelRows = [
      {
        fqn: 'my_cat.cap_gateway.cap_assistant',
        shortName: 'cap_assistant',
        pricingDestinationModel: 'claude-sonnet-5-5',
        isAdminOnly: true,
      },
      {
        fqn: 'my_cat.cap_gateway.coding_default',
        shortName: 'coding_default',
        pricingDestinationModel: 'claude-sonnet-5-5',
        isAdminOnly: false,
      },
    ];
    expect(
      resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            defaults: { default_model: 'my_cat.cap_gateway.cap_assistant' },
          },
        ],
        modelRows,
        catalog: 'my_cat',
      })
    ).toEqual({
      fqn: 'my_cat.cap_gateway.coding_default',
      pricingDestinationModel: 'claude-sonnet-5-5',
    });
  });

  it('filterHarnessOfferedModels keeps only non-admin models listed in the harness applied config', () => {
    const modelOptions = [
      {
        fqn: 'my_cat.cap_gateway.coding_default',
        shortName: 'coding_default',
        pricingDestinationModel: 'claude-sonnet-5-5',
      },
      {
        fqn: 'my_cat.cap_gateway.coding_opus',
        shortName: 'coding_opus',
        pricingDestinationModel: 'claude-opus-5-5',
      },
      {
        fqn: 'my_cat.cap_gateway.coding_unlisted',
        shortName: 'coding_unlisted',
        pricingDestinationModel: 'claude-sonnet-5-5',
      },
      {
        fqn: 'my_cat.cap_gateway.cap_assistant',
        shortName: 'cap_assistant',
        pricingDestinationModel: 'claude-sonnet-5-5',
        isAdminOnly: true,
      },
    ];
    const enabledAgents = [
      {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        defaults: { default_model: 'my_cat.cap_gateway.coding_opus' },
        models: ['my_cat.cap_gateway.coding_default', 'my_cat.cap_gateway.coding_opus'],
      },
    ];

    const filtered = filterHarnessOfferedModels({
      jobKey: 'cap_harbor_regression',
      enabledAgents,
      modelOptions,
    });
    expect(filtered.map((m) => m.shortName)).toEqual(['coding_default', 'coding_opus']);
  });

  it('never invents a catalog name when catalog is empty while parts load', () => {
    expect(
      resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents: [],
        modelRows: [],
        catalog: '',
      })
    ).toEqual({
      fqn: '',
      pricingDestinationModel: null,
    });
    expect(
      resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents: [{ agent: 'CODING_AGENT_CLAUDE_CODE', defaults: { default_model: 'coding_default' } }],
        modelRows: [],
        catalog: '',
      })
    ).toEqual({
      fqn: '',
      pricingDestinationModel: null,
    });
  });

  it('validates multi-arm candidate specs (1-3 valid, rejects 4th, current, invalid chars, duplicates) and forwards extraArms to request & CLI', () => {
    expect(makeUniqueCandidateArmName('candidate', new Set(['cand-candidate']))).toBe('cand-candidate-2');
    expect(makeUniqueCandidateArmName('candidate', new Set(['cand-candidate', 'cand-candidate-2']))).toBe(
      'cand-candidate-3'
    );

    expect(
      validateCandidateArmSpecs([
        { name: 'cand-a', skills: 'skills/a/v1' },
        { name: 'cand-b', skills: 'skills/b/v1' },
        { name: 'cand-c', model: 'anthropic/my_cat.cap_gateway.coding_alt' },
      ])
    ).toBeNull();
    expect(
      validateCandidateArmSpecs([
        { name: 'a', skills: 'skills/a/v1' },
        { name: 'b', skills: 'skills/b/v1' },
        { name: 'c', skills: 'skills/c/v1' },
        { name: 'd', skills: 'skills/d/v1' },
      ])
    ).toContain('At most 3 candidate arms');
    expect(validateCandidateArmSpecs([{ name: 'current', skills: 'skills/a/v1' }])).toContain(
      'Invalid candidate arm name'
    );
    expect(validateCandidateArmSpecs([{ name: 'BadName', skills: 'skills/a/v1' }])).toContain(
      'Invalid candidate arm name'
    );
    expect(
      validateCandidateArmSpecs([
        { name: 'cand-a', skills: 'skills/a/v1' },
        { name: 'cand-a', skills: 'skills/b/v1' },
      ])
    ).toContain('Duplicate candidate arm name');

    const extraArms = [
      { name: 'candidate-2', model: 'anthropic/my_cat.cap_gateway.coding_alt' },
      { name: 'candidate-3', skills: 'skills/struct-v3' },
    ];
    const req = buildMeasureProposeRequest({
      target: SKILL_TARGET,
      jobKey: 'cap_harbor_regression',
      suite: 'suites/calibrated.yaml',
      attempts: 3,
      nConcurrent: 2,
      currentModel: 'my_cat.cap_gateway.coding_default',
      extraArms,
    });
    expect(req.params.arms).toHaveLength(3);
    expect(req.params.arms[1]).toEqual(extraArms[0]);
    expect(req.params.arms[2]).toEqual(extraArms[1]);

    const cli = buildMeasureCliCommand({
      target: SKILL_TARGET,
      jobKey: 'cap_harbor_regression',
      selectedJobId: '777',
      suite: 'suites/calibrated.yaml',
      attempts: 3,
      nConcurrent: 2,
      currentModel: 'my_cat.cap_gateway.coding_default',
      extraArms,
    });
    expect(cli).toContain('candidate-2');
    expect(cli).toContain('candidate-3');
  });

  it('BUG-6: buildMeasureCliCommand supports measurement groups (canonical role order + claim), guards non-numeric selectedJobId, and escapes POSIX single quotes', () => {
    // 1. Measurement group emits one command per suite in canonical role order (value -> guard -> diagnostic)
    const groupCli = buildMeasureCliCommand({
      target: SKILL_TARGET,
      jobKey: 'cap_harbor_regression',
      selectedJobId: '777',
      suite: 'suites/calibrated.yaml',
      suites: [
        { suite: 'suites/guard.yaml', role: 'guard' },
        { suite: 'envs/prod/suites/value.yaml', role: 'value' },
      ],
      preRegisteredClaim: 'safe',
      attempts: 4,
      nConcurrent: 6,
      currentModel: 'my_cat.cap_gateway.coding_default',
    });
    const lines = groupCli.split('\n');
    expect(lines).toHaveLength(2);
    const parseLine = (line: string) => {
      const m = /^databricks jobs run-now --json '([\s\S]+)' --no-wait$/.exec(line);
      expect(m).not.toBeNull();
      return JSON.parse(m![1]) as { job_id: number | string; job_parameters: Record<string, string> };
    };
    const first = parseLine(lines[0]);
    const second = parseLine(lines[1]);
    expect(first.job_id).toBe(777);
    expect(first.job_parameters.suite).toBe('envs/prod/suites/value.yaml');
    expect(first.job_parameters.suite_role).toBe('value');
    expect(first.job_parameters.measurement_group).toBe('<measurement_group_id>');
    expect(first.job_parameters.measurement_group_roles).toBe('value,guard');
    expect(first.job_parameters.launch_mode).toBe('measure_first');
    expect(first.job_parameters.pre_registered_claim).toBe('safe');
    expect(second.job_parameters.suite).toBe('suites/guard.yaml');
    expect(second.job_parameters.suite_role).toBe('guard');
    expect(second.job_parameters.measurement_group_roles).toBe('value,guard');
    expect(second.job_parameters.pre_registered_claim).toBe('safe');

    // 2. Non-numeric or non-positive selectedJobId falls back to "<job_id>" (never JSON null!)
    for (const badId of ['abc', '', '   ', '0', '-5', '12.3', null]) {
      const cmd = buildMeasureCliCommand({
        target: SKILL_TARGET,
        jobKey: 'cap_harbor_regression',
        selectedJobId: badId,
        suite: 'suites/smoke.yaml',
        attempts: 1,
        nConcurrent: 2,
      });
      expect(cmd).toContain('"job_id":"<job_id>"');
      expect(cmd).not.toContain('"job_id":null');
    }

    // 3. Single quotes in any parameter value are POSIX-escaped as '\'' so they never break out of --json '...'
    const quotedCli = buildMeasureCliCommand({
      target: SKILL_TARGET,
      jobKey: 'cap_harbor_regression',
      selectedJobId: '42',
      suite: "suites/bob's-suite.yaml",
      attempts: 1,
      nConcurrent: 2,
      variant: "v1'quote",
    });
    expect(quotedCli).toContain("bob'\\''s-suite.yaml");
    expect(quotedCli).toContain("v1'\\''quote");
    // Unescaping '\'' back to ' recovers valid JSON
    const inner = quotedCli.slice("databricks jobs run-now --json '".length, -"' --no-wait".length);
    const recovered = JSON.parse(inner.replace(/'\\''/g, "'")) as { job_parameters: Record<string, string> };
    expect(recovered.job_parameters.suite).toBe("suites/bob's-suite.yaml");
    expect(recovered.job_parameters.variant).toBe("v1'quote");
  });

  it('multi-part arms: full-list replace semantics keep current skills & MCP servers, omit unchanged keys, and format "current setup + changes"', () => {
    const current = {
      model: 'my_cat.cap_gateway.coding_default',
      skills: ['skills/baseline-lint/v1', 'skills/sql-audit/v1'],
      mcpServers: ['my_cat.mcp_tools.uc_readonly'],
    };

    const initialSkillDraft = buildInitialMultiPartArmDraft(
      {
        kind: 'skill',
        name: 'example',
        candidateValue: 'my_cat.cap_skills_beta.example-v2',
        livePricingModel: 'system.ai.claude-sonnet-5-5',
        currentLivePricingModel: 'system.ai.claude-sonnet-5-5',
        declaredTaskCount: 2,
        declaredTasks: ['task-m1', 'task-m2'],
      },
      current
    );
    expect(initialSkillDraft.skills).toEqual(['skills/baseline-lint/v1', 'skills/sql-audit/v1', 'skills/example/v2']);
    const skillOnlySpec = buildMultiPartArmSpec(initialSkillDraft, current);
    expect(skillOnlySpec).toEqual({
      name: 'cand-example',
      skills: 'skills/baseline-lint/v1,skills/sql-audit/v1,skills/example/v2',
    });
    expect(skillOnlySpec.model).toBeUndefined();
    expect(skillOnlySpec.mcp_servers).toBeUndefined();
    expect(formatArmSetupSummary(initialSkillDraft, current)).toBe('current setup + skill example');

    const multiDraft = {
      ...initialSkillDraft,
      model: 'my_cat.cap_gateway.coding_opus',
      mcpServers: ['my_cat.mcp_tools.uc_readonly', 'my_cat.mcp_tools.docs'],
    };
    const suggestedName = suggestMultiPartArmName(multiDraft, current);
    expect(suggestedName).toBe('opus-example-docs');
    expect(formatArmSetupSummary(multiDraft, current)).toBe(
      'current setup + model coding_opus + skill example + MCP docs'
    );
    const multiSpec = buildMultiPartArmSpec({ ...multiDraft, name: suggestedName }, current);
    expect(multiSpec).toEqual({
      name: 'opus-example-docs',
      model: 'anthropic/my_cat.cap_gateway.coding_opus',
      skills: 'skills/baseline-lint/v1,skills/sql-audit/v1,skills/example/v2',
      mcp_servers: 'my_cat.mcp_tools.uc_readonly,my_cat.mcp_tools.docs',
    });

    const noopDraft = {
      id: 'noop',
      name: 'noop-arm',
      model: 'my_cat.cap_gateway.coding_default',
      skills: ['skills/baseline-lint/v1', 'skills/sql-audit/v1'],
      mcpServers: ['my_cat.mcp_tools.uc_readonly'],
    };
    expect(formatArmSetupSummary(noopDraft, current)).toBe('current setup (no changes)');
    expect(buildMultiPartArmSpec(noopDraft, current)).toEqual({ name: 'noop-arm' });
  });

  it('multi-part arms: "What changed what" preset builds combined + singles for 2 parts and combined + first 2 singles with notice for 3 parts', () => {
    const current = {
      model: 'my_cat.cap_gateway.coding_default',
      skills: ['skills/baseline-lint/v1'],
      mcpServers: ['my_cat.mcp_tools.uc_readonly'],
    };

    const onePart = {
      id: 'p1',
      name: 'opus',
      model: 'my_cat.cap_gateway.coding_opus',
      skills: ['skills/baseline-lint/v1'],
      mcpServers: ['my_cat.mcp_tools.uc_readonly'],
    };
    expect(buildWhatChangedWhatPreset(onePart, current)).toBeNull();

    const twoParts = {
      ...onePart,
      skills: ['skills/baseline-lint/v1', 'skills/example/v2'],
    };
    const preset2 = buildWhatChangedWhatPreset(twoParts, current);
    expect(preset2).not.toBeNull();
    expect(preset2!.truncatedNotice).toBeNull();
    expect(preset2!.arms).toHaveLength(3);
    expect(preset2!.arms.map((a) => a.name)).toEqual(['opus-example', 'opus', 'example']);
    const specs2 = preset2!.arms.map((a) => buildMultiPartArmSpec(a, current));
    expect(specs2).toEqual([
      {
        name: 'opus-example',
        model: 'anthropic/my_cat.cap_gateway.coding_opus',
        skills: 'skills/baseline-lint/v1,skills/example/v2',
      },
      {
        name: 'opus',
        model: 'anthropic/my_cat.cap_gateway.coding_opus',
      },
      {
        name: 'example',
        skills: 'skills/baseline-lint/v1,skills/example/v2',
      },
    ]);
    expect(validateCandidateArmSpecs(specs2, current)).toBeNull();

    const threeParts = {
      ...twoParts,
      mcpServers: ['my_cat.mcp_tools.uc_readonly', 'my_cat.mcp_tools.docs'],
    };
    const preset3 = buildWhatChangedWhatPreset(threeParts, current);
    expect(preset3).not.toBeNull();
    expect(preset3!.arms).toHaveLength(3);
    expect(preset3!.arms.map((a) => a.name)).toEqual(['opus-example-docs', 'opus', 'example']);
    expect(preset3!.truncatedNotice).toContain('3-candidate limit');
    expect(preset3!.truncatedNotice).toContain('docs');
    const specs3 = preset3!.arms.map((a) => buildMultiPartArmSpec(a, current));
    expect(specs3[0]).toEqual({
      name: 'opus-example-docs',
      model: 'anthropic/my_cat.cap_gateway.coding_opus',
      skills: 'skills/baseline-lint/v1,skills/example/v2',
      mcp_servers: 'my_cat.mcp_tools.uc_readonly,my_cat.mcp_tools.docs',
    });
    expect(validateCandidateArmSpecs(specs3, current)).toBeNull();

    const fourParts = {
      ...threeParts,
      skills: ['skills/baseline-lint/v1', 'skills/example/v2', 'skills/extra/v1'],
    };
    expect(buildWhatChangedWhatPreset(fourParts, current)).toBeNull();
  });

  it('multi-part arms: rejects identical-to-current ("this arm changes nothing") and duplicate candidate setups (including reordered lists)', () => {
    const current = {
      model: 'my_cat.cap_gateway.coding_default',
      skills: ['skills/baseline-lint/v1'],
      mcpServers: ['my_cat.mcp_tools.uc_readonly'],
    };

    expect(validateCandidateArmSpecs([{ name: 'empty-arm' }], current)).toContain('this arm changes nothing');
    expect(validateCandidateArmSpecs([{ name: 'empty-arm' }])).toContain('this arm changes nothing');

    expect(
      validateCandidateArmSpecs(
        [
          {
            name: 'same-as-current',
            model: 'anthropic/my_cat.cap_gateway.coding_default',
            skills: 'skills/baseline-lint/v1',
            mcp_servers: 'my_cat.mcp_tools.uc_readonly',
          },
        ],
        current
      )
    ).toContain('this arm changes nothing');

    expect(
      validateCandidateArmSpecs(
        [
          {
            name: 'arm-one',
            skills: 'skills/baseline-lint/v1,skills/example/v2',
          },
          {
            name: 'arm-two',
            model: 'anthropic/my_cat.cap_gateway.coding_default',
            skills: 'skills/example/v2,skills/baseline-lint/v1',
          },
        ],
        current
      )
    ).toContain('have the same setup');
  });

  it('multi-part arms: computes deduplicated coverage union across changed parts and enforces 40-char arm naming', () => {
    const current = {
      model: 'my_cat.cap_gateway.coding_default',
      skills: ['skills/baseline-lint/v1'],
      mcpServers: [],
    };
    const draft = {
      id: 'cov',
      name: 'opus-example-docs',
      model: 'my_cat.cap_gateway.coding_opus',
      skills: ['skills/baseline-lint/v1', 'skills/example/v2'],
      mcpServers: ['my_cat.mcp_tools.docs'],
    };
    const lookup = {
      skills: {
        'skills/baseline-lint/v1': ['task-baseline-only'],
        'skills/example/v2': ['task-shared', 'task-example-1'],
      },
      mcpServers: {
        'my_cat.mcp_tools.docs': ['task-shared', 'task-docs-1'],
      },
    };
    expect(computeArmDeclaredCoverage(draft, current, lookup)).toEqual([
      'task-docs-1',
      'task-example-1',
      'task-shared',
    ]);
    expect(computeCandidatesDeclaredCoverage([draft], current, lookup)).toEqual({
      declaredTasks: ['task-docs-1', 'task-example-1', 'task-shared'],
      declaredTaskCount: 3,
    });

    const longName = suggestMultiPartArmName(
      {
        model: 'my_cat.cap_gateway.coding_super_long_experimental_model_name',
        skills: ['skills/very-long-skill-name-for-testing/v1'],
        mcpServers: ['my_cat.mcp_tools.extremely_long_mcp_server_name'],
      },
      { model: 'my_cat.cap_gateway.coding_default', skills: [], mcpServers: [] }
    );
    expect(longName.length).toBeLessThanOrEqual(40);
    expect(longName).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
    expect(longName).not.toBe('current');

    const currentSkillName = suggestMultiPartArmName(
      { model: '', skills: ['skills/current/v1'], mcpServers: [] },
      { model: '', skills: [], mcpServers: [] }
    );
    expect(currentSkillName).toBe('cand-current');
  });
});
