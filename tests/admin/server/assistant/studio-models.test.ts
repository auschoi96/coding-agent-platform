import { describe, expect, it, vi } from 'vitest';
import { discoverStudioAssets } from '@app/server/assistant/studio-discovery';
import type { ApiCall, SqlRunner } from '@app/server/install-record';

const configPath = '/api/ai-gateway/v2/coding-agent-configs';
const serviceRoot = '/api/2.1/unity-catalog/model-services/';
const current = 'kit.cap_gateway.coding_codex';
const astra = 'kit.cap_gateway.coding_astra';
const backing = 'system.ai.databricks-gpt-6-3-astra';
const primary = 'system.ai.databricks-gpt-6-2-sol';
const fallback = 'system.ai.databricks-gpt-6-1-sol';
const destination = (name: string) => ({ pay_per_token_config: { model: 'models/' + name } });
const route = (model: string) => ({ config: { routing: { destinations: [destination(model)] } } });
const offer = (service: string) => ({ harness: 'codex', service, destinations: [], fallbacks: [] });
const codex = (services: unknown) => ({
  agent: 'CODING_AGENT_CODEX',
  config: { models: { model_services: services }, default_models: { default_model: current } },
});

function fixture(agents: unknown[] = [codex([current, astra])]) {
  const config = { enabled_agents: agents, skills: { names: ['kit.skills.help-v1'] }, mcp_servers: ['kit.tools.docs'] };
  const apiCall = vi.fn<ApiCall>((_, path) => {
    if (path === configPath) return Promise.resolve({ coding_agent_configs: [config] });
    return Promise.reject(new Error('Other inventory unavailable'));
  });
  return {
    catalog: 'kit',
    target: 'prod',
    kitFolder: '/Workspace/kit',
    query: '',
    denylist: ['withheld'],
    apiCall,
    registryApiCall: vi.fn<ApiCall>(),
    runSql: vi.fn<SqlRunner>(),
    readVolumeFileBytesObo: vi.fn<() => Promise<Uint8Array>>(),
  };
}

describe('published Codex models in Studio', () => {
  it('keeps the published default and resolves the offered Astra service independently through fixed metadata GETs', async () => {
    const claude = 'kit.cap_gateway.coding_default';
    const deps = fixture([
      codex([current, astra]),
      {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        config: { models: { model_services: [claude] }, default_models: { default_model: claude } },
      },
    ]);
    deps.registryApiCall
      .mockResolvedValueOnce({
        config: {
          routing: { destinations: [destination(primary)], fallback: { destinations: [destination(fallback)] } },
        },
      })
      .mockResolvedValueOnce({ name: 'model-services/' + astra, ...route(backing), comment: 'private body' });
    const { published } = await discoverStudioAssets(deps);
    expect(published).toEqual({
      state: 'checked',
      agents: [
        { harness: 'codex', model: current },
        { harness: 'claude-code', model: claude },
      ],
      skills: ['kit.skills.help-v1'],
      tools: ['kit.tools.docs'],
      models: [
        { ...offer(current), destinations: [primary], fallbacks: [fallback] },
        { ...offer(astra), destinations: [backing] },
      ],
    });
    expect(deps.apiCall).toHaveBeenCalledWith('GET', configPath);
    expect(deps.apiCall.mock.calls.some(([, path]) => path.includes('unity-catalog'))).toBe(false);
    expect(deps.registryApiCall.mock.calls).toEqual([
      ['GET', serviceRoot + current],
      ['GET', serviceRoot + astra],
    ]);
    expect(deps.runSql).not.toHaveBeenCalled();
  });

  it('never infers an offer from a default, a malformed list or an ambiguous configuration', async () => {
    for (const agents of [
      [],
      [codex([])],
      [codex(null)],
      [codex(astra)],
      [codex({ names: [astra] })],
      [codex([null, { name: astra }])],
      [codex([current]), codex([astra])],
      [codex([astra]), ...Array.from({ length: 32 }, () => ({}))],
      [{ agent: 'CODING_AGENT_CODEX', config: { default_models: { default_model: current } } }],
    ]) {
      const deps = fixture(agents);
      expect((await discoverStudioAssets(deps)).published.models).toBeUndefined();
      expect(deps.registryApiCall).not.toHaveBeenCalled();
    }
  });

  it('ignores query and settings paths, and never infers a default or a backing model from a service name', async () => {
    const deps = fixture([
      {
        agent: 'CODING_AGENT_CODEX',
        config: { models: { model_services: [astra] }, settings_json: JSON.stringify({ model: current }) },
      },
    ]);
    deps.query = 'Use kit.cap_gateway.unpublished for this benchmark';
    deps.registryApiCall.mockImplementation((_, path) =>
      Promise.resolve(path === serviceRoot + astra ? route(primary) : { software_artifacts: [] })
    );
    const { published } = await discoverStudioAssets(deps);
    expect(published.agents).toEqual([{ harness: 'codex', model: null }]);
    expect(published.models).toEqual([{ ...offer(astra), destinations: [primary] }]);
    expect(deps.registryApiCall.mock.calls.filter(([, path]) => path.startsWith(serviceRoot))).toEqual([
      ['GET', serviceRoot + astra],
    ]);
  });

  it('skips service metadata for an empty, denied, paginated or ambiguous config response', async () => {
    const config = { enabled_agents: [codex([astra])] };
    for (const response of [
      { coding_agent_configs: [] },
      { coding_agent_configs: [config], error_code: 'PERMISSION_DENIED' },
      { coding_agent_configs: [config], next_page_token: 'more' },
      { coding_agent_configs: [config, config] },
    ]) {
      const deps = fixture();
      deps.apiCall.mockResolvedValue(response);
      expect((await discoverStudioAssets(deps)).published.models).toBeUndefined();
      expect(deps.registryApiCall).not.toHaveBeenCalled();
    }
  });

  it('filters unsafe and out-of-scope services before any lookup and deduplicates valid offers', async () => {
    const allowed = 'kit.cap_gateway.custom-2';
    const deps = fixture([
      codex([
        'other.cap_gateway.coding_astra',
        'kit.other.coding_astra',
        'kit.cap_gateway.cap_assistant',
        'kit.cap_gateway.cap_judge',
        'kit.cap_gateway.withheld',
        'kit.cap_gateway.api_key',
        'kit.cap_gateway.dapi' + 'a'.repeat(24),
        'kit.cap_gateway.' + 'a'.repeat(64),
        backing,
        'model-services/' + astra,
        'openai/' + astra,
        ...['/../other', '%2fother', '.other', '?view=FULL', '#x', '\n'].map((s) => astra + s),
        allowed,
        allowed,
      ]),
    ]);
    deps.registryApiCall.mockResolvedValue({});
    const { published } = await discoverStudioAssets(deps);
    expect(published.models).toEqual([offer(allowed)]);
    expect(deps.registryApiCall.mock.calls).toEqual([['GET', serviceRoot + allowed]]);
  });

  it('uses live system.ai routing resources only, ignoring labels, mismatches, deleted and sensitive entries', async () => {
    const deps = fixture();
    deps.registryApiCall
      .mockResolvedValueOnce({ name: 'model-services/' + astra, ...route(backing) })
      .mockResolvedValueOnce({
        config: {
          routing: {
            destinations: [
              { name: primary },
              { ...destination(primary), is_deleted: true },
              { ...destination(primary), destination_type: 'DESTINATION_TYPE_EXTERNAL_FOUNDATION_MODEL' },
              destination('other.private.model'),
              destination('system.ai.withheld'),
              destination('system.ai.secret'),
              destination(backing + '/other'),
              { ...destination(backing), destination_type: 'DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL' },
              destination(backing),
            ],
            fallback: { destinations: [{ name: fallback }, null, destination('system.ai.api_key')] },
          },
        },
      });
    const { published } = await discoverStudioAssets(deps);
    expect(published.models).toEqual([offer(current), { ...offer(astra), destinations: [backing] }]);
    expect(deps.registryApiCall).toHaveBeenCalledTimes(2);
  });

  it('keeps offers when metadata is absent or denied and skips service reads if the caller cannot read config', async () => {
    const deps = fixture();
    deps.registryApiCall
      .mockRejectedValueOnce(new Error('PERMISSION_DENIED private body'))
      .mockResolvedValueOnce({ error_code: 'PERMISSION_DENIED', ...route(backing) });
    for (const registryApiCall of [undefined, deps.registryApiCall]) {
      const { published } = await discoverStudioAssets({ ...deps, registryApiCall });
      expect(published.state).toBe('checked');
      expect(published.agents).toEqual([{ harness: 'codex', model: current }]);
      expect(published.models).toEqual([offer(current), offer(astra)]);
      expect(JSON.stringify(published)).not.toContain('private body');
    }
    deps.registryApiCall.mockClear();
    deps.apiCall.mockRejectedValue(new Error('PERMISSION_DENIED private body'));
    expect((await discoverStudioAssets(deps)).published).toEqual({
      state: 'unavailable',
      agents: [],
      skills: [],
      tools: [],
    });
    expect(deps.registryApiCall).not.toHaveBeenCalled();
  });

  it('bounds offered names, service reads and destinations for large responses', async () => {
    const services = Array.from({ length: 100 }, (_, i) => 'kit.cap_gateway.pilot_' + i);
    const destinations = services.map((_, i) => destination('system.ai.model-' + i));
    const deps = fixture([codex(services)]);
    deps.registryApiCall.mockResolvedValue({ config: { routing: { destinations, fallback: { destinations } } } });
    const { published } = await discoverStudioAssets(deps);
    expect(published.models?.map((m) => m.service)).toEqual(services.slice(0, 24));
    expect(deps.registryApiCall).toHaveBeenCalledTimes(4);
    expect(published.models?.[0].destinations).toHaveLength(10);
    expect(published.models?.[0].fallbacks).toHaveLength(10);
    expect(published.models?.[4]).toEqual(offer(services[4]));
  });

  it('returns completed routes within a shared deadline and ignores late results', async () => {
    vi.useFakeTimers();
    try {
      const deps = fixture();
      let finish!: (value: unknown) => void;
      deps.registryApiCall
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
        .mockResolvedValueOnce(route(backing));
      const pending = discoverStudioAssets(deps);
      await vi.advanceTimersByTimeAsync(1500);
      const { published } = await pending;
      finish(route(primary));
      await vi.runAllTimersAsync();
      expect(published.models).toEqual([offer(current), { ...offer(astra), destinations: [backing] }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
