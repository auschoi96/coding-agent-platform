import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCandidateArmSpec,
  buildMeasureCliCommand,
  buildMeasureProposeRequest,
  buildMultiPartArmSpec,
  ucSkillFqnToFolder,
  type MeasureCandidateTarget,
} from '../../client/src/lib/measure-candidate';
import { buildJobParameters, validatePrepareRequest } from './broker';

const CATALOG = 'prod_cat';
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');
const HARBOR_DIR = path.join(REPO_ROOT, 'evals/harbor');

function findPython(): string {
  const bin = process.env.CAP_HARBOR_PYTHON?.trim() || 'python3';
  try {
    execFileSync(bin, ['-c', 'import sys; assert sys.version_info >= (3, 10)'], { stdio: 'pipe' });
    return bin;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Python >= 3.10 is required to run the cap_harbor.arms.parse seam test (tried ${JSON.stringify(bin)}; set CAP_HARBOR_PYTHON to override): ${detail}`
    );
  }
}

interface ParsedPythonArm {
  name: string;
  run_id: string;
  model: string;
  skills: string[];
  mcp_servers: string[];
  variant: string;
}

function parseArmsViaPython(
  armsJson: string,
  base: { model?: string; skills?: string[]; mcp_servers?: string[] } = {}
): ParsedPythonArm[] {
  const py = findPython();
  const baseModel = base.model ?? `anthropic/${CATALOG}.cap_gateway.coding_default`;
  const baseSkills = JSON.stringify(base.skills ?? []);
  const baseMcps = JSON.stringify(base.mcp_servers ?? []);
  const script = `
import json, re, sys
from cap_harbor import arms
VARIANT = re.compile(r"[a-z0-9][a-z0-9._:@/+-]{0,79}")
parsed = arms.parse(
    sys.argv[1],
    run_id="job-12345",
    model=sys.argv[2],
    skills=json.loads(sys.argv[3]),
    mcp_servers=json.loads(sys.argv[4]),
    variant="",
    n_concurrent=2,
    variant_pattern=VARIANT,
)
print(json.dumps([
    {
        "name": a.name,
        "run_id": a.run_id,
        "model": a.model,
        "skills": list(a.skills),
        "mcp_servers": list(a.mcp_servers),
        "variant": a.variant,
    }
    for a in parsed
]))
`;
  const out = execFileSync(py, ['-c', script, armsJson, baseModel, baseSkills, baseMcps], {
    env: { ...process.env, PYTHONPATH: HARBOR_DIR },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim()) as ParsedPythonArm[];
}

function extractCliArmsJson(cliCommand: string): string {
  const match = /--json '(.+)' --no-wait$/.exec(cliCommand);
  expect(match, `CLI command did not match expected --json wrapper: ${cliCommand}`).not.toBeNull();
  const payload = JSON.parse(match![1]) as { job_parameters: Record<string, string> };
  expect(typeof payload.job_parameters.arms).toBe('string');
  return payload.job_parameters.arms;
}

describe('O-2 cross-seam contract: MeasureCandidateModal -> validatePrepareRequest -> buildJobParameters -> Python arms.parse', () => {
  it('maps published UC skill FQNs to skills/<name>/v<N> wheel folders and passes existing folders through', () => {
    expect(ucSkillFqnToFolder(`${CATALOG}.cap_skills_beta.release-notes-v2`)).toBe('skills/release-notes/v2');
    expect(ucSkillFqnToFolder(`${CATALOG}.cap_skills_stable.sql_audit-v10`)).toBe('skills/sql_audit/v10');
    expect(ucSkillFqnToFolder('skills/release-notes/v2')).toBe('skills/release-notes/v2');
  });

  const cases: Array<{
    kind: MeasureCandidateTarget['kind'];
    target: MeasureCandidateTarget;
    expectArm: (cand: ParsedPythonArm) => void;
  }> = [
    {
      kind: 'model',
      target: {
        kind: 'model',
        name: 'coding_sonnet_next',
        candidateValue: `${CATALOG}.cap_gateway.coding_sonnet_next`,
        livePricingModel: 'system.ai.claude-sonnet-4-6',
        currentLivePricingModel: 'system.ai.claude-sonnet-4-6',
        declaredTaskCount: 0,
        declaredTasks: [],
      },
      expectArm: (cand) => {
        expect(cand.name).toBe('cand-coding-sonnet-next');
        expect(cand.model).toBe(`anthropic/${CATALOG}.cap_gateway.coding_sonnet_next`);
        expect(cand.skills).toEqual([]);
        expect(cand.mcp_servers).toEqual([]);
      },
    },
    {
      kind: 'mcp',
      target: {
        kind: 'mcp',
        name: 'github_issues',
        candidateValue: `${CATALOG}.mcp_tools.github_issues`,
        livePricingModel: 'system.ai.claude-sonnet-4-6',
        currentLivePricingModel: 'system.ai.claude-sonnet-4-6',
        declaredTaskCount: 2,
        declaredTasks: ['task-a', 'task-b'],
      },
      expectArm: (cand) => {
        expect(cand.name).toBe('cand-github-issues');
        expect(cand.mcp_servers).toEqual([`${CATALOG}.mcp_tools.github_issues`]);
        expect(cand.skills).toEqual([]);
      },
    },
    {
      kind: 'skill',
      target: {
        kind: 'skill',
        name: 'release-notes',
        candidateValue: `${CATALOG}.cap_skills_beta.release-notes-v2`,
        livePricingModel: 'system.ai.claude-sonnet-4-6',
        currentLivePricingModel: 'system.ai.claude-sonnet-4-6',
        declaredTaskCount: 1,
        declaredTasks: ['task-rn'],
      },
      expectArm: (cand) => {
        expect(cand.name).toBe('cand-release-notes');
        expect(cand.skills).toEqual(['skills/release-notes/v2']);
        expect(cand.mcp_servers).toEqual([]);
      },
    },
  ];

  for (const { kind, target, expectArm } of cases) {
    it(`accepts ${kind} candidate end-to-end across modal request, broker validation, job params, CLI fallback, and Python arms.parse`, () => {
      // 1. Arm spec uses comma-separated strings (never arrays) and folder path for skills.
      const spec = buildCandidateArmSpec(target);
      expect(typeof spec).toBe('object');
      if (kind === 'mcp') expect(typeof spec.mcp_servers).toBe('string');
      if (kind === 'skill') expect(typeof spec.skills).toBe('string');

      // 2. Real modal request passes broker validatePrepareRequest (arms must be objects, never JSON strings).
      const reqBody = buildMeasureProposeRequest({
        target,
        jobKey: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        attempts: 2,
        nConcurrent: 2,
      });
      expect(typeof reqBody.params.arms[0]).toBe('object');
      const validated = validatePrepareRequest(reqBody, CATALOG);
      expect(validated.action_name).toBe('launch_eval_run');
      expect(validated.params.arms).toHaveLength(1);

      // 3. Broker-built Job parameters parse cleanly through real Python cap_harbor.arms.parse.
      const jobParams = buildJobParameters(validated.params);
      expect(typeof jobParams.arms).toBe('string');
      const parsedBroker = parseArmsViaPython(jobParams.arms);
      expect(parsedBroker).toHaveLength(2);
      expect(parsedBroker[0].name).toBe('current');
      expectArm(parsedBroker[1]);

      // 4. 1-click CLI fallback builds the exact same arms JSON and parses identically in Python.
      const cli = buildMeasureCliCommand({
        target,
        jobKey: 'cap_harbor_regression',
        selectedJobId: '98765',
        suite: 'suites/calibrated.yaml',
        attempts: 2,
        nConcurrent: 2,
      });
      const cliArmsJson = extractCliArmsJson(cli);
      const parsedCli = parseArmsViaPython(cliArmsJson);
      expect(parsedCli).toEqual(parsedBroker);
    });
  }

  it('Codex candidate arms seam: keeps openai/ prefix (MP7) through broker and real Python cap_harbor.arms.parse for skill and multi-part arms', () => {
    const codexCurrentModel = `${CATALOG}.cap_gateway.coding_codex`;
    const codexNextModel = `${CATALOG}.cap_gateway.coding_codex_next`;
    const skillTarget: MeasureCandidateTarget = {
      kind: 'skill',
      name: 'example-skill',
      candidateValue: `${CATALOG}.cap_skills_beta.example-skill-v2`,
      livePricingModel: null,
      currentLivePricingModel: null,
      declaredTaskCount: 8,
      declaredTasks: ['example-cli-init'],
    };

    const reqBody = buildMeasureProposeRequest({
      target: skillTarget,
      jobKey: 'cap_harbor_codex',
      suite: 'suites/calibrated.yaml',
      attempts: 2,
      nConcurrent: 2,
      currentModel: codexCurrentModel,
    });
    expect(reqBody.params.model).toBe(`openai/${codexCurrentModel}`);
    expect(reqBody.params.arms).toEqual([{ name: 'cand-example-skill', skills: 'skills/example-skill/v2' }]);

    const validated = validatePrepareRequest(reqBody, CATALOG);
    expect(validated.params.arms).toHaveLength(1);
    const jobParams = buildJobParameters(validated.params);
    expect(typeof jobParams.arms).toBe('string');
    const parsedBroker = parseArmsViaPython(jobParams.arms, {
      model: jobParams.model,
    });
    expect(parsedBroker).toHaveLength(2);
    expect(parsedBroker[0]).toMatchObject({
      name: 'current',
      model: `openai/${codexCurrentModel}`,
      skills: [],
    });
    expect(parsedBroker[1]).toMatchObject({
      name: 'cand-example-skill',
      model: `openai/${codexCurrentModel}`,
      skills: ['skills/example-skill/v2'],
    });

    // Multi-part Codex arm (candidate model + skill) keeps openai/ on both current and candidate.
    const multiPartCodex = buildMultiPartArmSpec(
      {
        id: 'codex-combined',
        name: 'codex-next-example',
        model: codexNextModel,
        skills: ['skills/example-skill/v2'],
        mcpServers: [],
      },
      { model: codexCurrentModel, skills: [], mcpServers: [] },
      'cap_harbor_codex'
    );
    expect(multiPartCodex.model).toBe(`openai/${codexNextModel}`);
    const multiReq = buildMeasureProposeRequest({
      target: skillTarget,
      jobKey: 'cap_harbor_codex',
      suite: 'suites/calibrated.yaml',
      attempts: 2,
      nConcurrent: 2,
      currentModel: codexCurrentModel,
      candidateArms: [multiPartCodex],
    });
    const multiValidated = validatePrepareRequest(multiReq, CATALOG);
    const multiJobParams = buildJobParameters(multiValidated.params);
    const parsedMulti = parseArmsViaPython(multiJobParams.arms, { model: multiJobParams.model });
    expect(parsedMulti[0].model).toBe(`openai/${codexCurrentModel}`);
    expect(parsedMulti[1]).toMatchObject({
      name: 'codex-next-example',
      model: `openai/${codexNextModel}`,
      skills: ['skills/example-skill/v2'],
    });

    // 1-click CLI fallback emits identical arms JSON for Codex and parses identically through arms.parse.
    const cli = buildMeasureCliCommand({
      target: skillTarget,
      jobKey: 'cap_harbor_codex',
      selectedJobId: '54321',
      suite: 'suites/calibrated.yaml',
      attempts: 2,
      nConcurrent: 2,
      currentModel: codexCurrentModel,
    });
    const cliArmsJson = extractCliArmsJson(cli);
    expect(parseArmsViaPython(cliArmsJson, { model: `openai/${codexCurrentModel}` })).toEqual(parsedBroker);
  });

  it('multi-part full-list replace seam: keeps Job current skills & MCP servers through broker and real Python cap_harbor.arms.parse', () => {
    const current = {
      model: `${CATALOG}.cap_gateway.coding_default`,
      skills: ['skills/baseline-lint/v1'],
      mcpServers: [`${CATALOG}.mcp_tools.uc_readonly`],
    };
    const combinedSpec = buildMultiPartArmSpec(
      {
        id: 'combined',
        name: 'opus-example-docs',
        model: `${CATALOG}.cap_gateway.coding_opus`,
        skills: ['skills/baseline-lint/v1', 'skills/example/v2'],
        mcpServers: [`${CATALOG}.mcp_tools.uc_readonly`, `${CATALOG}.mcp_tools.docs`],
      },
      current
    );
    const reqBody = buildMeasureProposeRequest({
      target: cases[0].target,
      jobKey: 'cap_harbor_regression',
      suite: 'suites/calibrated.yaml',
      attempts: 2,
      nConcurrent: 2,
      currentModel: current.model,
      candidateArms: [combinedSpec],
    });
    const validated = validatePrepareRequest(reqBody, CATALOG);
    const jobParams = buildJobParameters(validated.params);
    const parsed = parseArmsViaPython(jobParams.arms, {
      skills: current.skills,
      mcp_servers: current.mcpServers,
    });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      name: 'current',
      model: `anthropic/${CATALOG}.cap_gateway.coding_default`,
      skills: ['skills/baseline-lint/v1'],
      mcp_servers: [`${CATALOG}.mcp_tools.uc_readonly`],
    });
    expect(parsed[1]).toMatchObject({
      name: 'opus-example-docs',
      model: `anthropic/${CATALOG}.cap_gateway.coding_opus`,
      skills: ['skills/baseline-lint/v1', 'skills/example/v2'],
      mcp_servers: [`${CATALOG}.mcp_tools.uc_readonly`, `${CATALOG}.mcp_tools.docs`],
    });
  });
});
