import { describe, expect, it } from 'vitest';
import {
  buildMeasureCliCommand,
  buildMeasureProposeRequest,
  describeArmModels,
  filterHarnessOfferedModels,
  formatHarborModelParam,
  makeUniqueCandidateArmName,
  resolveInstalledHarnessDefaultModel,
  validateCandidateArmSpecs,
  type MeasureCandidateTarget,
} from './measure-candidate';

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

    expect(validateCandidateArmSpecs([{ name: 'cand-a' }, { name: 'cand-b' }, { name: 'cand-c' }])).toBeNull();
    expect(validateCandidateArmSpecs([{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }])).toContain(
      'At most 3 candidate arms'
    );
    expect(validateCandidateArmSpecs([{ name: 'current' }])).toContain('Invalid candidate arm name');
    expect(validateCandidateArmSpecs([{ name: 'BadName' }])).toContain('Invalid candidate arm name');
    expect(validateCandidateArmSpecs([{ name: 'cand-a' }, { name: 'cand-a' }])).toContain(
      'Duplicate candidate arm name'
    );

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
});
