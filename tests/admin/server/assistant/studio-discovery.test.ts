import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  discoverStudioAssets,
  verifyInstalledLookups,
  readerModelEnabled,
} from '@app/server/assistant/studio-discovery';
import { lookupMetadata, lookupNotice } from '@app/server/assistant/study-lookup';
import { questionDigest, questionInstruction, questionMetadata } from '@app/server/assistant/question-contract';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { getStudyTemplateAsset } from '@app/server/assistant/study-templates';
import { compileMetricTemplatesToTaskArtifacts, validateMetricTemplate } from '@app/server/metric-template';
import { installedMetrics } from '@app/server/assistant/installed-metrics';
import { matchesInstalledMetrics } from '@app/shared/studio-metrics';
import { studyTaskDraftMetrics } from '@app/shared/study-types';
import { computeHarborTaskChecksum } from '@app/server/tasks-staging';
import type { ApiCall, SqlRunner } from '@app/server/install-record';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const suiteRoot = 'evals/harbor/envs/prod/suites/';
const taskRoot = 'evals/harbor/tasks/examples/';
const configRoot = '/api/2.0/fs/directories/Volumes/kit/cap_evals/study_config';
const registryRoot = '/api/2.1/unity-catalog/software-artifacts';
const skill = (name: string, version = 'v1') => `skills/${name}/${version}/${name}/SKILL.md`;
const example = 'mason-sdk-create-client';
const directory = (name: string) => ({ name, is_directory: true });
const yaml = (slug: string) => 'tasks:\n- path: tasks/examples/' + slug + '\n';
function fixture(extra: Record<string, string> = {}) {
  const task: Record<string, string> = {
    'task.toml': `[task]\nname = "examples/${example}"\n[metadata]\nproof_status = "proven"\n`,
    'instruction.md': 'private body',
    'environment/Dockerfile': 'private body',
    'tests/test.sh': 'private body',
    'solution/solve.sh': 'private body',
  };
  const tree = new Map(Object.entries(task).map(([name, body]) => [taskRoot + example + '/' + name, body]));
  const proof = 'evals/harbor/envs/prod/proofs/examples/' + example + '.json';
  tree.set(
    proof,
    JSON.stringify({
      schema_version: 1,
      task_repo: 'examples',
      task_slug: example,
      task_checksum: computeHarborTaskChecksum(new Map(Object.entries(task).map(([name, body]) => [name, hash(body)]))),
      proof_id: 'proof-1',
      oracle_passed: true,
      nop_failed: true,
      proven_at: '2025-01-01T00:00:00Z',
    })
  );
  tree.set(suiteRoot + 'clients.yaml', yaml(example) + '- path: tasks/examples/handle-timeouts\n');
  tree.set(suiteRoot + 'unrelated-sdk.yaml', yaml('other-sdk'));
  tree.set(suiteRoot + 'clients.profile.yaml', 'suite_role: value\n');
  tree.set('evals/harbor/envs/dev/suites/mason.yaml', 'private body');
  for (const [path, body] of Object.entries(extra)) tree.set(path, body);
  const manifest = [...tree.keys()]
    .sort()
    .map((path) => '100644 ' + hash(tree.get(path)!) + ' ' + path + '\n')
    .join('');
  tree.set('INPUTS', manifest);
  const install = { status: 'finished', environment: 'prod', release: hash('release'), inputs_digest: hash(manifest) };
  const root = '/Volumes/kit/cap_ops/inputs/prod/' + install.inputs_digest + '/';
  const readVolumeFileBytesObo = vi.fn((path: string, limit: number) => {
    const body = tree.get(path.slice(root.length));
    if (!path.startsWith(root) || !body || body === 'private body' || body.length > limit)
      throw new Error('unexpected read');
    return Promise.resolve(Buffer.from(body));
  });
  const cfg = {
    enabled_agents: [
      {
        agent: 'CODING_AGENT_CODEX',
        config: { default_models: { default_model: 'kit.gateway.default' }, settings_json: 'private body' },
      },
    ],
    skills: { names: ['kit.skills.review-v1'] },
    mcp_servers: { names: ['kit.tools.search'] },
  };
  const apiCall = vi.fn<ApiCall>((method, path, query) => {
    if (method !== 'GET') throw new Error('unexpected write');
    if (path === '/api/2.0/workspace/export' && query?.path === '/Workspace/kit/.cap-deploy/install.json')
      return Promise.resolve({ content: Buffer.from(JSON.stringify(install)).toString('base64') });
    if (path === '/api/ai-gateway/v2/coding-agent-configs') return Promise.resolve({ coding_agent_configs: [cfg] });
    if (path === configRoot)
      return Promise.resolve({
        contents: [directory('byo'), directory('other-sdk'), { name: 'mason_sdk-1.0.whl', is_directory: false }],
      });
    if (path === configRoot + '/byo')
      return Promise.resolve({ contents: [directory('mason-factory'), directory('masonry-sdk')] });
    throw new Error('unexpected path');
  });
  const deps = {
    catalog: 'kit',
    target: 'prod',
    kitFolder: '/Workspace/kit',
    query: 'Mason SDK',
    denylist: ['withheld'],
    apiCall,
    runSql: vi.fn<SqlRunner>(),
    readVolumeFileBytesObo,
  };
  return { deps, install, tree, root, proof, cfg };
}

describe('current Studio inventory', () => {
  it('requires proof for the exact installed files and derives a fresh Harbor digest when a grader changes', async () => {
    const sample = getStudyTemplateAsset('first_measurement_v1')!.body;
    const design = compileStudyDesign(sample.design, { subject_ref: String(sample.subject_ref), example_ids: [] });
    const row = { ...design.claims_matrix.rows[0], task_slug: example };
    const metrics = studyTaskDraftMetrics(row, design.metrics)!;
    const artifacts = compileMetricTemplatesToTaskArtifacts(metrics, {
      testIdsByMetric: Object.fromEntries(metrics.map((m) => [m.name, ['checks.Example.test_' + m.name]])),
    });
    if (!artifacts.ok) throw new Error('Bad fixture');
    const matrix = { rows: [row], suite_name: 'envs/prod/suites/clients.yaml' };
    const prefix = taskRoot + example + '/';
    const files = {
      [suiteRoot + 'clients.yaml']: yaml(example),
      [prefix + 'tests/metrics.json']: artifacts.value.metricsJsonText,
    };
    const { tree, proof } = fixture(files);
    const checksum = (script: string) =>
      computeHarborTaskChecksum(
        new Map(
          [...tree]
            .filter(([path]) => path.startsWith(prefix))
            .map(([path, body]) => [path.slice(prefix.length), hash(path === prefix + 'tests/test.sh' ? script : body)])
        )
      );
    function read(script: string, proven: string, extra: Record<string, string> = {}) {
      const { deps } = fixture({
        ...files,
        [prefix + 'tests/test.sh']: script,
        [proof]: JSON.stringify({ ...JSON.parse(tree.get(proof)!), task_checksum: checksum(proven) }),
        ...extra,
      });
      return verifyInstalledLookups(deps, matrix, false, design.metrics, [], true);
    }
    expect((await read('one', 'one'))?.suiteDigest).toBe(hash(checksum('one')));
    await expect(read('two', 'one')).rejects.toThrow(/matching proof/);
    expect((await read('two', 'two'))?.suiteDigest).toBe(hash(checksum('two')));
    expect(checksum('one')).not.toBe(checksum('two'));
    await expect(
      read('two', 'two', { [suiteRoot + 'clients.profile.yaml']: 'canaries:\n- mason-sdk-create-client\n' })
    ).rejects.toThrow();
  });

  it('admits only an installed, live, single-service reader group', async () => {
    const group = 'cap-study-model-123-prod-coding_astra';
    const run = (
      services: string[],
      killed: string[] = [],
      roles: Record<string, string[]> = {},
      offered = ['kit.cap_gateway.coding_astra']
    ) => {
      const { deps } = fixture({
        'config/prod/kit.yaml':
          [
            'catalog: "kit"',
            'workspace_id: "123"',
            'terraform:',
            '  model_service_users: []',
            '  study_reader_model_services: ' + JSON.stringify(services),
            ...(Object.keys(roles).length ? ['  pilot_model_service_users:'] : []),
            ...Object.entries(roles).map(([key, members]) => '    ' + key + ': ' + JSON.stringify(members)),
          ].join('\n') + '\n',
        'config/prod/kill-switch.json': JSON.stringify({ killed_model_services: killed }),
        'config/prod/coding-agent-config.json': JSON.stringify({
          enabled_agents: [{ agent: 'CODING_AGENT_CODEX', config: { models: { model_services: offered } } }],
        }),
      });
      return readerModelEnabled(deps, '123', 'openai/kit.cap_gateway.coding_astra');
    };
    expect(await run(['coding_astra'])).toBe(true);
    expect(await run(['coding_astra'], ['coding_astra'])).toBe(false);
    expect(await run(['coding_astra'], [], { coding_default: [group] })).toBe(false);
    expect(await run(['coding_astra'], [], { coding_astra: ['other'] })).toBe(false);
    expect(await run([])).toBe(false);
    expect(await run(['coding_astra'], [], {}, ['other.cap_gateway.coding_astra'])).toBe(false);
  });
  it('does not match unrelated studies just because of a shared setup, tool, or benchmark category', async () => {
    const { deps } = fixture({
      [suiteRoot + 'telecom-ontology.yaml']: yaml('telecom-accuracy-control'),
      [suiteRoot + 'portfolio-risk.yaml']: yaml('exposure-lookup'),
    });
    deps.query = 'Compare portfolio risk with Codex using the same Unity Ontology tools and business metrics';
    expect((await discoverStudioAssets(deps)).suites.matches.map((s) => s.name)).toEqual(['portfolio-risk']);
    deps.query = 'Test telecom on Genie and Unity Ontology';
    expect((await discoverStudioAssets(deps)).suites.matches.map((s) => s.name)).toEqual(['telecom-ontology']);
  });
  it.each(['uploaded', 'from_session', 'from_pr'] as const)(
    'checks installed scoring before locking a %s case even if all task names match',
    async (origin) => {
      const sample = getStudyTemplateAsset('first_measurement_v1')!.body;
      const design = compileStudyDesign(sample.design, { subject_ref: String(sample.subject_ref), example_ids: [] });
      const row = { ...design.claims_matrix.rows[0], task_slug: example, origin };
      const metrics = studyTaskDraftMetrics(row, design.metrics)!;
      const compiled = compileMetricTemplatesToTaskArtifacts(metrics, {
        testIdsByMetric: Object.fromEntries(metrics.map((m) => [m.name, ['checks.test_task.Work.test_' + m.name]])),
      });
      if (!compiled.ok) throw new Error('Bad fixture.');
      const make = (text: string) =>
        fixture({ [suiteRoot + 'clients.yaml']: yaml(example), [taskRoot + example + '/tests/metrics.json']: text })
          .deps;
      const matrix = { rows: [row], suite_name: 'envs/prod/suites/clients.yaml' };
      const valid = compiled.value.metricsJsonText;
      expect(matchesInstalledMetrics(row, design.metrics, installedMetrics(valid))).toBe(true);
      await verifyInstalledLookups(make(valid), matrix, false, design.metrics);
      const legacy = { ...row, required_metrics: undefined };
      expect(matchesInstalledMetrics(legacy, design.metrics, installedMetrics(valid))).toBe(true);
      await verifyInstalledLookups(make(valid), { ...matrix, rows: [legacy] }, false, design.metrics);
      for (const altered of [
        valid.replace(metrics[0].description, 'All cases pass'),
        valid.replace('"gating"', '"side"'),
        valid.replace('"side"', '"gating"'),
        valid.replace('"higher_is_better"', '"lower_is_better"'),
        valid.replace('"source": "tests"', '"source": "tests", "gating_threshold": 0.5'),
        '{}',
      ]) {
        expect(matchesInstalledMetrics(row, design.metrics, installedMetrics(altered))).toBe(false);
        await expect(verifyInstalledLookups(make(altered), matrix, false, design.metrics)).rejects.toThrow();
      }
      for (const changed of [
        { ...row, report_only_metrics: [] },
        { ...row, required_metrics: [metrics[1].name] },
        { ...legacy, gating_reward_rule: metrics[0].name + ' >= 0.9' },
      ]) {
        expect(matchesInstalledMetrics(changed, design.metrics, installedMetrics(valid))).toBe(false);
        await expect(
          verifyInstalledLookups(make(valid), { ...matrix, rows: [changed] }, false, design.metrics)
        ).rejects.toThrow();
      }
      expect(matchesInstalledMetrics(row, design.metrics, null)).toBe(false);
      expect(matchesInstalledMetrics(row, null, installedMetrics(valid))).toBe(false);
      await expect(verifyInstalledLookups(make(valid), matrix, false, null)).rejects.toThrow();
      await expect(verifyInstalledLookups(make(''), matrix, false, design.metrics)).rejects.toThrow();
    }
  );
  it('uses Harbor defaults only for valid session test declarations', () => {
    const sample = getStudyTemplateAsset('first_measurement_v1')!.body;
    const design = compileStudyDesign(sample.design, {
      subject_ref: String(sample.subject_ref),
      example_ids: ['ex-1'],
    });
    const row = { ...design.claims_matrix.rows[0], report_only_metrics: [] };
    const [gate] = design.metrics;
    const test = { description: gate.description, tests: ['test_result'] };
    const flat = JSON.stringify({ [gate.name]: test });
    const v2 = JSON.stringify({ schema_version: 2, metrics: { [gate.name]: { ...test, kind: 'gating' } } });
    expect(matchesInstalledMetrics(row, design.metrics, installedMetrics(flat))).toBe(true);
    expect(installedMetrics(v2)).toBe(installedMetrics(flat));
    expect(matchesInstalledMetrics(design.claims_matrix.rows[0], design.metrics, installedMetrics(flat))).toBe(false);
    for (const invalid of [
      flat.replace('["test_result"]', '[]'),
      flat.replace('["test_result"]', '["same","same"]'),
      flat.replace('"tests"', '"kind":"side","tests"'),
      v2.replace('"metrics"', '"other":false,"metrics"'),
      v2.replace('"kind"', '"kind":"side","kind"'),
    ])
      expect(installedMetrics(invalid)).toBeNull();
  });
  it('never treats a linked collector or a changed threshold as a verified test-only match', async () => {
    const sample = getStudyTemplateAsset('first_measurement_v1')!.body;
    const design = compileStudyDesign(sample.design, { subject_ref: String(sample.subject_ref), example_ids: [] });
    const collector = validateMetricTemplate(getStudyTemplateAsset('metric_template_v1')!.body);
    if (!collector.ok) throw new Error('Bad collector fixture.');
    const [gate] = design.metrics;
    const row = { ...design.claims_matrix.rows[0], task_slug: example, report_only_metrics: [] };
    const valid = JSON.stringify({ [gate.name]: { description: gate.description, tests: ['test_result'] } });
    const digest = installedMetrics(valid);
    const mixed = {
      ...row,
      required_metrics: [gate.name, collector.value.name],
      gating_reward_rule: row.gating_reward_rule + ' && ' + collector.value.name + ' >= 1',
    };
    const matrix = { rows: [mixed], suite_name: 'envs/prod/suites/clients.yaml' };
    const { deps } = fixture({
      [suiteRoot + 'clients.yaml']: yaml(example),
      [taskRoot + example + '/tests/metrics.json']: valid,
    });
    expect(matchesInstalledMetrics(row, [gate, collector.value], digest)).toBe(true);
    expect(matchesInstalledMetrics(row, [{ ...gate, gating_threshold: 0.9 }], digest)).toBe(false);
    for (const gating_threshold of [1, 0.9]) {
      const catalog = [gate, { ...collector.value, gating_threshold }];
      expect(matchesInstalledMetrics(mixed, catalog, digest)).toBe(false);
      expect(matchesInstalledMetrics(mixed, catalog, null)).toBe(false);
      await expect(verifyInstalledLookups(deps, matrix, false, catalog)).rejects.toThrow();
    }
    const catalog = [gate, collector.value];
    const compiled = compileMetricTemplatesToTaskArtifacts(catalog, {
      testIdsByMetric: { [gate.name]: ['test_result'] },
    });
    if (!compiled.ok || !compiled.value.collectorsJsonText) throw new Error('Bad mixed fixture.');
    const { metricsJsonText, collectorsJsonText } = compiled.value;
    const make = (metrics: string, collectors: string) =>
      fixture({
        [suiteRoot + 'clients.yaml']: yaml(example),
        [taskRoot + example + '/tests/metrics.json']: metrics,
        [taskRoot + example + '/tests/collectors.json']: collectors,
      }).deps;
    expect(installedMetrics(metricsJsonText)).toBeNull();
    for (const required_metrics of [mixed.required_metrics, undefined]) {
      const manual = { ...matrix, rows: [{ ...mixed, required_metrics }] };
      await verifyInstalledLookups(make(metricsJsonText, collectorsJsonText), manual, false, catalog);
      for (const changed of [
        make(metricsJsonText, collectorsJsonText.replace('"ruff"', '"other"')),
        make(metricsJsonText, collectorsJsonText.replace('"fail_closed"', '"null"')),
        make(metricsJsonText.replace('"gating_threshold": 1', '"gating_threshold": 0.9'), collectorsJsonText),
        make(metricsJsonText.replace('"gating"', '"side"'), collectorsJsonText),
      ])
        await expect(verifyInstalledLookups(changed, manual, false, catalog)).rejects.toThrow();
    }
  });
  it('compares the installed public contract and exact brief against the saved question before sealing', async () => {
    const q = { question_id: 'closing', answer_type: 'number' as const, decimals: 2, source_digest: 'a'.repeat(64) };
    const prompt = 'What was the closing amount?';
    const row = {
      claim_id: 'C1',
      task_slug: example,
      origin: 'uploaded' as const,
      work_type: 'report',
      claims_covered: ['C1'],
      prompt_goal: prompt,
      gating_reward_rule: 'answer_correct == 1',
      required_metrics: ['answer_correct'],
      report_only_metrics: [],
      protected_answer: q,
      question_digest: questionDigest(prompt, q),
    };
    const matrix = { suite_name: 'envs/prod/suites/clients.yaml', rows: [row] };
    const make = (lines = questionMetadata(q), instruction = questionInstruction(prompt, q)) =>
      fixture({
        [suiteRoot + 'clients.yaml']: yaml(example),
        [taskRoot + example + '/task.toml']:
          '[task]\nname = "examples/' + example + '"\n[metadata]\n' + lines.join('\n') + '\n',
        [taskRoot + example + '/instruction.md']: instruction,
      }).deps;
    await verifyInstalledLookups(make(), matrix, true);
    for (const changed of [
      make([], prompt),
      make(undefined, 'Different question'),
      make(questionMetadata({ ...q, question_id: 'opening' })),
      make(questionMetadata({ ...q, answer_type: 'integer' })),
      make(questionMetadata({ ...q, decimals: 3 })),
      make(questionMetadata({ ...q, source_digest: 'b'.repeat(64) })),
      make([...questionMetadata(q), 'studio_answer_id = "duplicate"']),
    ])
      await expect(verifyInstalledLookups(changed, matrix, true)).rejects.toThrow(/question/);
  });
  it('matches the reviewed rule to the installed task and rejects stale or contradictory lookups', async () => {
    const lookup = {
      metric: 'correct_scope',
      source: 'Operations glossary v3',
      rule: 'Use only scanned shipments',
      alternative: 'Count printed labels',
    };
    const row = {
      claim_id: 'C1',
      task_slug: example,
      origin: 'uploaded' as const,
      work_type: 'report',
      claims_covered: ['C1'],
      prompt_goal: 'Prepare the KPI',
      gating_reward_rule: 'correct_scope == 1',
      required_metrics: ['correct_scope'],
      report_only_metrics: [],
      lookup,
    };
    const matrix = { suite_name: 'envs/prod/suites/clients.yaml', rows: [row] };
    const make = (instruction = 'Prepare the shipping KPI', stamp = lookupMetadata(lookup)) =>
      fixture({
        [suiteRoot + 'clients.yaml']: yaml(example),
        [taskRoot + example + '/task.toml']:
          '[task]\nname = "examples/' + example + '"\n[metadata]\n' + stamp.join('\n') + '\n',
        [taskRoot + example + '/instruction.md']: instruction + lookupNotice(true),
      }).deps;
    await verifyInstalledLookups(make(), matrix, true);
    await expect(verifyInstalledLookups(make(), matrix, false)).rejects.toThrow();
    for (const deps of [
      make('Work offline'),
      make(lookup.rule),
      make(undefined, []),
      make(undefined, lookupMetadata({ ...lookup, source: 'Replaced source' })),
      fixture().deps,
    ]) {
      await expect(verifyInstalledLookups(deps, matrix, true)).rejects.toThrow();
    }
    const untouched = make();
    await verifyInstalledLookups(untouched, { ...matrix, rows: [{ ...row, lookup: undefined }] }, true);
    expect(untouched.apiCall).not.toHaveBeenCalled();
  });
  it('matches Mason SDK by task example and scoped runtime names, returning only published names and installed proof counts', async () => {
    const { deps, root, proof } = fixture();
    const result = await discoverStudioAssets(deps);
    expect(result).toEqual({
      registry: { state: 'unavailable', matches: [] },
      installedSkills: { state: 'checked', paths: [] },
      suites: {
        state: 'checked',
        matches: [{ name: 'clients', taskCount: 2, examples: [example, 'handle-timeouts'], proofCount: 1 }],
      },
      runtime: {
        state: 'checked',
        matches: [
          { kind: 'whl', name: 'mason_sdk-1.0.whl' },
          { kind: 'byo', name: 'mason-factory' },
        ],
      },
      published: {
        state: 'checked',
        agents: [{ harness: 'codex', model: 'kit.gateway.default' }],
        skills: ['kit.skills.review-v1'],
        tools: ['kit.tools.search'],
      },
    });
    expect(deps.readVolumeFileBytesObo.mock.calls.map(([p]) => p).sort()).toEqual(
      ['INPUTS', suiteRoot + 'clients.yaml', suiteRoot + 'unrelated-sdk.yaml', proof, taskRoot + example + '/task.toml']
        .map((p) => root + p)
        .sort()
    );
    expect(deps.runSql).not.toHaveBeenCalled();
    expect(deps.apiCall.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(deps.apiCall).toHaveBeenCalledTimes(5);
  });

  it('uses only the dedicated reader for registry metadata and filters names and actual tags before returning them', async () => {
    const { deps } = fixture();
    deps.query = 'Try an offline pilot with the Mason SDK in a clean Python project.';
    const name = 'kit.cap_images.mason-kit';
    const digest = 'sha256:' + hash('image');
    const registryApiCall = vi.fn<ApiCall>((_, path) =>
      Promise.resolve(
        path === registryRoot
          ? {
              software_artifacts: [
                'other-python-sdk',
                'masonry-sdk',
                'pilot-kit',
                'mason-credentials',
                'mason-withheld',
                'mason_dapi' + 'b'.repeat(24),
                'mason-kit',
                'mason-kit',
              ].map((leaf) => ({ name: 'software-artifacts/kit.cap_images.' + leaf })),
            }
          : {
              software_artifact_versions: [
                {
                  name: `software-artifacts/${name}/versions/${digest}`,
                  digest,
                  tags: ['withheld', 'api_key', 'v1.0-sandbox', 'dapi' + 'a'.repeat(24)],
                  image_acceleration_details: { status: 'SUCCESS' },
                  created_by: 'private body',
                },
              ],
            }
      )
    );
    const result = await discoverStudioAssets({ ...deps, registryApiCall });
    expect(result.registry).toEqual({
      state: 'checked',
      matches: [{ name, digest, tag: 'v1.0-sandbox', accelerated: true }],
    });
    expect(registryApiCall.mock.calls).toEqual([
      ['GET', registryRoot, { parent: 'schemas/kit.cap_images', page_size: '50' }],
      ['GET', registryRoot + '/' + name + '/versions', { page_size: '50' }],
    ]);
    expect(deps.apiCall.mock.calls.some(([, path]) => path.includes('unity-catalog'))).toBe(false);
    expect(deps.runSql).not.toHaveBeenCalled();
  });

  it('isolates a denied registry and skips metadata calls for generic and out-of-scope requests', async () => {
    const { deps } = fixture();
    const registryApiCall = vi.fn<ApiCall>().mockRejectedValue(new Error('private body'));
    const result = await discoverStudioAssets({ ...deps, registryApiCall });
    expect(result.registry).toEqual({ state: 'unavailable', matches: [] });
    expect([result.suites.state, result.published.state, result.runtime.state]).toEqual([
      'checked',
      'checked',
      'checked',
    ]);
    expect(deps.apiCall).toHaveBeenCalledTimes(5);
    await discoverStudioAssets({ ...deps, registryApiCall, query: 'install SDK kit' });
    await discoverStudioAssets({ ...deps, registryApiCall, target: '../dev' });
    expect(registryApiCall).toHaveBeenCalledTimes(1);
  });

  it('maps only matching safe installed skill identities without reading their bodies or assuming publication', async () => {
    const { deps } = fixture({
      [skill('mason-kit')]: 'private body',
      [skill('mason-kit', 'v12')]: 'private body',
      [skill('mason-withheld')]: 'private body',
      [skill('mason-credentials')]: 'private body',
      [skill('refund-kit')]: 'private body',
      [skill('masonry-sdk')]: 'private body',
      'skills/mason-kit/v1/mason-kit/extras.md': 'private body',
    });
    deps.query = 'Use the Mason kit for refund checks';
    const result = await discoverStudioAssets(deps);
    expect(result.installedSkills).toEqual({
      state: 'checked',
      paths: ['skills/mason-kit/v1', 'skills/mason-kit/v12'],
    });
    expect(result.published.skills).toEqual(['kit.skills.review-v1']);
    expect(deps.apiCall).toHaveBeenCalledTimes(5);
    expect(deps.readVolumeFileBytesObo.mock.calls.some(([path]) => path.includes('/skills/'))).toBe(false);
    expect(deps.readVolumeFileBytesObo.mock.calls.filter(([path]) => path.endsWith('/INPUTS'))).toHaveLength(1);
  });

  it('withholds all choices when a relevant skill path is ambiguous, malformed or beyond the result bound', async () => {
    for (const extra of [
      { 'skills/mason-sdk/v2/other/SKILL.md': 'private body' },
      { 'skills/mason-sdk/v2/mason-sdk/extras.md': 'private body' },
      { [skill('mason-sdk', 'v01')]: 'private body' },
      { [skill('mason-sdk', 'other-v2')]: 'private body' },
      Object.fromEntries(Array.from({ length: 12 }, (_, i) => [skill('mason-' + i), 'private body'])),
    ]) {
      const { deps } = fixture({ [skill('mason-sdk')]: 'private body', ...extra });
      const result = await discoverStudioAssets(deps);
      expect(result.installedSkills).toEqual({ state: 'partial', paths: [] });
      expect(result.suites.state).toBe('checked');
    }
  });

  it('filters denied and credential names, unsafe paths and unrelated SDKs across sources', async () => {
    const { deps, cfg } = fixture({
      [suiteRoot + 'mason-withheld.yaml']: yaml(example),
      [suiteRoot + 'mason-more.yaml']: yaml('mason-credentials'),
      [suiteRoot + 'mason-invalid.yaml']: yaml('../other'),
    });
    cfg.skills.names.push('kit.skills.withheld', 'kit.skills.dapi' + 'a'.repeat(24));
    const api = deps.apiCall.getMockImplementation()!;
    deps.apiCall.mockImplementation(async (method, path, query) =>
      path === configRoot
        ? {
            contents: [
              directory('mason_credentials'),
              directory('masonAccessKey'),
              directory('mason-withheld'),
              directory('mason-dapi' + 'a'.repeat(24)),
              directory('mason/../other'),
              { ...directory('mason-cross'), path: '/Volumes/other/mason-cross' },
              directory('other-sdk'),
            ],
          }
        : api(method, path, query)
    );
    const result = await discoverStudioAssets(deps);
    expect(result.runtime.matches).toEqual([]);
    expect(result.suites.matches.map((m) => m.name)).toEqual(['clients']);
    expect(result.published.skills).toEqual(['kit.skills.review-v1']);
    expect(JSON.stringify(result)).not.toMatch(/dapi|withheld|credentials|private body|other-sdk|mason-cross/);
  });

  it('reports truncated listings and unreadable categories without following a page token or package path', async () => {
    const { deps } = fixture();
    const api = deps.apiCall.getMockImplementation()!;
    deps.apiCall.mockImplementation((method, path, query) => {
      if (path === configRoot)
        return Promise.resolve({
          contents: [directory('wheelhouse'), directory('mason-sdk')],
          next_page_token: 'private body',
        });
      if (path === configRoot + '/wheelhouse') return Promise.reject(new Error('private body'));
      return api(method, path, query);
    });
    const result = await discoverStudioAssets(deps);
    expect(result.runtime).toEqual({ state: 'partial', matches: [{ kind: 'directory', name: 'mason-sdk' }] });
    const calls = deps.apiCall.mock.calls.filter(([, path]) => path.startsWith(configRoot));
    expect(calls).toEqual([
      ['GET', configRoot, { page_size: '100' }],
      ['GET', configRoot + '/wheelhouse', { page_size: '100' }],
    ]);
  });

  it('uses scoped package names in longer questions and ignores generic setup terms', async () => {
    const { deps } = fixture();
    deps.query = 'Can we install the Mason SDK in a clean Python project?';
    const api = deps.apiCall.getMockImplementation()!;
    deps.apiCall.mockImplementation((method, path, query) =>
      path === configRoot
        ? Promise.resolve({
            contents: [
              directory('other-python-sdk-install'),
              { path: '/Volumes/kit/cap_evals/study_config/mason_factory.py', is_directory: false },
            ],
          })
        : api(method, path, query)
    );
    const result = await discoverStudioAssets(deps);
    expect(result.runtime.matches).toEqual([{ kind: 'py', name: 'mason_factory.py' }]);
  });

  it('keeps a named SDK scoped when a generic pilot follow-up shares words with other assets', async () => {
    const { deps } = fixture({ [suiteRoot + 'refund-pilot.yaml']: yaml('refund-only') });
    deps.query = 'Draft an offline pilot for output only, same comparison. The team uses Mason SDK.';
    const api = deps.apiCall.getMockImplementation()!;
    deps.apiCall.mockImplementation((method, path, q) =>
      path === configRoot
        ? Promise.resolve({ contents: [directory('refund-pilot-control'), directory('mason-config')] })
        : api(method, path, q)
    );
    const result = await discoverStudioAssets(deps);
    expect(result.suites.matches.map((s) => s.name)).toEqual(['clients']);
    expect(result.runtime.matches.map((r) => r.name)).toEqual(['mason-config']);
  });

  it('distinguishes a completed empty search from denied sources without reflecting errors', async () => {
    const { deps } = fixture();
    deps.query = 'different sdk';
    const empty = await discoverStudioAssets(deps);
    expect(empty.suites).toEqual({ state: 'checked', matches: [] });
    expect(empty.runtime).toEqual({ state: 'checked', matches: [] });
    deps.apiCall.mockRejectedValue(new Error('PERMISSION_DENIED private body'));
    const denied = await discoverStudioAssets(deps);
    expect(denied.suites).toEqual({ state: 'unavailable', matches: [] });
    expect(denied.runtime).toEqual({ state: 'unavailable', matches: [] });
    expect(denied.published).toEqual({ state: 'unavailable', agents: [], tools: [], skills: [] });
  });

  it('rejects manifest tampering, a changed install, and a different environment', async () => {
    const { deps, tree, install } = fixture({ [skill('mason-sdk')]: 'private body' });
    tree.set('INPUTS', tree.get('INPUTS')! + 'x');
    const tampered = await discoverStudioAssets(deps);
    expect(tampered.suites.state).toBe('unavailable');
    expect(tampered.installedSkills).toEqual({ state: 'unavailable', paths: [] });
    expect(deps.readVolumeFileBytesObo).toHaveBeenCalledTimes(1);
    install.environment = 'dev';
    expect((await discoverStudioAssets(deps)).suites.state).toBe('unavailable');
    expect(deps.readVolumeFileBytesObo).toHaveBeenCalledTimes(1);
    const drift = fixture({ [skill('mason-sdk')]: 'private body' });
    drift.deps.readVolumeFileBytesObo.mockImplementationOnce(() => {
      drift.install.inputs_digest = hash('changed');
      return Promise.resolve(Buffer.from(drift.tree.get('INPUTS')!));
    });
    const changed = await discoverStudioAssets(drift.deps);
    expect(changed.suites).toEqual({ state: 'unavailable', matches: [] });
    expect(changed.installedSkills).toEqual({ state: 'unavailable', paths: [] });
  });

  it.each([14, 25, 26])('checks every receipt in a supported batch and bounds discovery for %i tasks', async (size) => {
    const entries: Record<string, string> = {};
    const names = Array.from({ length: size }, (_, i) => 'item-' + i);
    entries[suiteRoot + 'inventory.yaml'] =
      'tasks:\n' + names.map((name) => '- path: tasks/examples/' + name + '\n').join('');
    for (const name of names) {
      const files = new Map<string, string>();
      for (const path of [
        'task.toml',
        'instruction.md',
        'environment/Dockerfile',
        'tests/test.sh',
        'solution/solve.sh',
      ]) {
        const content =
          path === 'task.toml'
            ? `[task]\nname = "examples/${name}"\n[metadata]\nproof_status = "proven"\n`
            : 'private body';
        entries[taskRoot + name + '/' + path] = content;
        files.set(path, hash(content));
      }
      entries['evals/harbor/envs/prod/proofs/examples/' + name + '.json'] = JSON.stringify({
        schema_version: 1,
        task_repo: 'examples',
        task_slug: name,
        task_checksum: computeHarborTaskChecksum(files),
        proof_id: 'proof-' + name,
        oracle_passed: true,
        nop_failed: true,
        proven_at: '2025-01-01T00:00:00Z',
      });
    }
    const { deps } = fixture(entries);
    deps.query = 'inventory';
    const result = await discoverStudioAssets(deps);
    expect(result.suites.matches).toMatchObject([
      { name: 'inventory', taskCount: size, proofCount: size <= 25 ? size : null },
    ]);
    expect(result.suites.state).toBe(size <= 25 ? 'checked' : 'partial');
    const reads = deps.readVolumeFileBytesObo.mock.calls.map(([path]) => path);
    expect(reads.filter((p) => p.includes('/proofs/'))).toHaveLength(size <= 25 ? size : 0);
    expect(reads.filter((p) => p.includes('/tasks/') && !p.endsWith('/task.toml'))).toEqual([]);
  });

  it('never counts a stale or unreadable proof and drops a corrupt suite', async () => {
    const stale = fixture({ [taskRoot + example + '/tests/test.sh']: 'changed' });
    expect((await discoverStudioAssets(stale.deps)).suites.matches[0].proofCount).toBe(0);
    const { deps, tree, proof } = fixture();
    tree.set(proof, 'corrupt');
    expect((await discoverStudioAssets(deps)).suites).toMatchObject({
      state: 'partial',
      matches: [{ proofCount: null }],
    });
    tree.set(suiteRoot + 'clients.yaml', yaml('mason-fake'));
    expect((await discoverStudioAssets(deps)).suites).toEqual({ state: 'partial', matches: [] });
  });

  it('bounds suite reads, ranks stronger matches first and returns at most three', async () => {
    const { deps } = fixture(
      Object.fromEntries(
        Array.from({ length: 50 }, (_, i) => [
          suiteRoot + 'mason-' + i + '.yaml',
          yaml(i === 0 ? 'mason-sdk-report' : 'report'),
        ])
      )
    );
    const result = await discoverStudioAssets(deps);
    expect(result.suites.state).toBe('partial');
    expect(result.suites.matches).toHaveLength(3);
    expect(result.suites.matches[0].name).toBe('mason-0');
    expect(deps.readVolumeFileBytesObo).toHaveBeenCalledTimes(25);
  });

  it('refuses invalid installation paths before any I/O', async () => {
    const { deps } = fixture();
    for (const override of [{ catalog: "kit' OR true" }, { target: '../dev' }, { kitFolder: '/Workspace/../other' }])
      await discoverStudioAssets({ ...deps, ...override });
    expect(deps.apiCall).not.toHaveBeenCalled();
    expect(deps.readVolumeFileBytesObo).not.toHaveBeenCalled();
    expect(deps.runSql).not.toHaveBeenCalled();
  });
});
