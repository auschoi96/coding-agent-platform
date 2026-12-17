import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { discoverStudioAssets } from '@app/server/assistant/studio-discovery';
import { computeHarborTaskChecksum } from '@app/server/tasks-staging';
import type { ApiCall, SqlRunner } from '@app/server/install-record';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const suiteRoot = 'evals/harbor/envs/prod/suites/';
const taskRoot = 'evals/harbor/tasks/examples/';
const configRoot = '/api/2.0/fs/directories/Volumes/kit/cap_evals/study_config';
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
  tree.set(suiteRoot + 'clients.profile.yaml', 'private body');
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
  it('matches Mason SDK by task example and scoped runtime names, returning only published names and installed proof counts', async () => {
    const { deps, root, proof } = fixture();
    const result = await discoverStudioAssets(deps);
    expect(result).toEqual({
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
    const { deps, tree, install } = fixture();
    tree.set('INPUTS', tree.get('INPUTS')! + 'x');
    expect((await discoverStudioAssets(deps)).suites.state).toBe('unavailable');
    expect(deps.readVolumeFileBytesObo).toHaveBeenCalledTimes(1);
    install.environment = 'dev';
    expect((await discoverStudioAssets(deps)).suites.state).toBe('unavailable');
    expect(deps.readVolumeFileBytesObo).toHaveBeenCalledTimes(1);
    const drift = fixture();
    drift.deps.readVolumeFileBytesObo.mockImplementationOnce(() => {
      drift.install.inputs_digest = hash('changed');
      return Promise.resolve(Buffer.from(drift.tree.get('INPUTS')!));
    });
    expect((await discoverStudioAssets(drift.deps)).suites).toEqual({ state: 'unavailable', matches: [] });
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
