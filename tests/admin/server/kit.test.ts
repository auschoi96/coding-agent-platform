import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ANALYTICS_PLUGIN_CONFIG,
  decodeExport,
  isEvalLaunchAllowed,
  kitEnv,
  kitServiceNames,
  servicePrincipalNames,
  summarizeBundle,
  summarizeService,
  trimConfig,
} from '@app/server/kit';

describe('kitEnv', () => {
  it('adds a scheme to the injected host and reads evalAppId and workspaceId', () => {
    const env = kitEnv({
      DATABRICKS_HOST: 'x.cloud.databricks.com',
      CAP_CATALOG: 'c',
      CAP_EVAL_APP_ID: 'eval-sp-1',
      DATABRICKS_WORKSPACE_ID: ' 747465 ',
    });
    expect(env.workspaceUrl).toBe('https://x.cloud.databricks.com');
    expect(env.evalAppId).toBe('eval-sp-1');
    expect(env.workspaceId).toBe('747465');
    expect(kitEnv({ DATABRICKS_HOST: 'https://y' }).workspaceUrl).toBe('https://y');
    expect(kitEnv({ CAP_WORKSPACE_ID: ' 7474655965767547 ', DATABRICKS_WORKSPACE_ID: '999' }).workspaceId).toBe(
      '7474655965767547'
    );
    expect(kitEnv({ DATABRICKS_WORKSPACE_ID: '123' }).workspaceId).toBe('123');
    expect(kitEnv({ CAP_REVIEWERS_GROUP: ' cap-reviewers-123-prod ' }).reviewersGroup).toBe('cap-reviewers-123-prod');
    expect(kitEnv({ CAP_REVIEWERS_GROUP: '   ' }).reviewersGroup).toBeUndefined();
    expect(kitEnv({}).reviewersGroup).toBeUndefined();
    expect(kitEnv({}).target).toBe('dev');
    expect(kitEnv({}).evalAppId).toBe('');
    expect(kitEnv({}).workspaceId).toBeUndefined();
  });
});

describe('trimConfig', () => {
  const response = {
    coding_agent_configs: [
      {
        update_time: '2026-11-10T22:06:36.431Z',
        updated_user_id: 123,
        spec_version: 7,
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['c.cap_gateway.coding_default', 'c.cap_gateway.coding_fast'] },
              default_models: { default_model: 'c.cap_gateway.coding_default' },
            },
          },
          {
            agent: 'CODING_AGENT_CODEX',
            config: { models: { unity_catalog_location: { catalog_name: 'c', schema_name: 's' } } },
          },
        ],
        mcp_servers: { names: ['system.ai.genie_one_mcp'] },
        http_headers: { 'X-Secret-Looking': 'value' },
      },
    ],
  };

  it('keeps the model lists and defaults', () => {
    const c = trimConfig(response);
    expect(c?.specVersion).toBe('7');
    expect(c?.agents[0].models).toEqual(['c.cap_gateway.coding_default', 'c.cap_gateway.coding_fast']);
    expect(c?.agents[0].defaults).toEqual({ default_model: 'c.cap_gateway.coding_default' });
    expect(c?.agents[1]).toMatchObject({ source: 'unity_catalog_location', location: 'c.s', models: [] });
    expect(c?.mcpServers).toEqual(['system.ai.genie_one_mcp']);
  });

  it('names other fields without their values', () => {
    const c = trimConfig(response);
    expect(c?.otherFields).toEqual(['http_headers']);
    expect(JSON.stringify(c)).not.toContain('value');
  });

  it('returns null without a config', () => {
    expect(trimConfig({ coding_agent_configs: [] })).toBeNull();
    expect(trimConfig(null)).toBeNull();
  });
});

describe('summarizeBundle', () => {
  it('reads the commit, deploy number and resource IDs', () => {
    const b = summarizeBundle(
      'cap-evals',
      { seq: 58, timestamp: '2026-11-11T07:06:14Z', cli_version: '1.23.0' },
      { config: { bundle: { git: { commit: 'f28f4d9a', branch: 'main', origin_url: 'https://github.com/o/r' } } } },
      {
        state: {
          'resources.jobs.cap_harbor_regression': { __id__: '245528746290177' },
          'resources.experiments.cap_evals.permissions': { __id__: '/experiments/1' },
          'resources.dashboards.evals': { __id__: '01f1' },
        },
      }
    );
    expect(b).toMatchObject({
      deployed: true,
      seq: 58,
      commit: 'f28f4d9a',
      branch: 'main',
      originUrl: 'https://github.com/o/r',
    });
    expect(b.ids).toEqual({ 'jobs.cap_harbor_regression': '245528746290177', 'dashboards.evals': '01f1' });
  });

  it('decodes a workspace export', () => {
    expect(decodeExport({ content: Buffer.from('{"seq":1}').toString('base64') })).toEqual({ seq: 1 });
    expect(() => decodeExport({})).toThrow();
  });
});

describe('model services', () => {
  it('keeps only the catalog cap_gateway services', () => {
    const list = {
      model_services: [
        { name: 'model-services/c.cap_gateway.coding_fast' },
        { name: 'model-services/system.ai.gpt-5-2' },
        { name: 'model-services/other.cap_gateway.x' },
        { name: 'model-services/c.cap_gateway.coding_default' },
      ],
    };
    expect(kitServiceNames(list, 'c')).toEqual(['c.cap_gateway.coding_default', 'c.cap_gateway.coding_fast']);
  });

  it('summarizes routing, limits, API types and who can call it', () => {
    const s = summarizeService(
      'c.cap_gateway.coding_default',
      {
        effective_owner: 'admin@example.com',
        config: {
          rate_limits: [
            { key: 'RATE_LIMIT_KEY_USER_DEFAULT', renewal_period: 'RATE_LIMIT_RENEWAL_PERIOD_MINUTE', requests: '120' },
            {
              key: 'RATE_LIMIT_KEY_SERVICE_PRINCIPAL',
              renewal_period: 'RATE_LIMIT_RENEWAL_PERIOD_MINUTE',
              principal: 'p1',
              requests: '30',
            },
          ],
          routing: {
            destinations: [
              { name: 'a', pay_per_token_config: { model: 'models/system.ai.databricks-claude-sonnet-5-5' } },
            ],
            fallback: { destinations: [{ name: 'b', is_deleted: true }, { name: 'claude-sonnet-5' }] },
          },
        },
        supported_api_types: ['anthropic/v1/messages'],
        capabilities: { function_calling: true, reasoning: false },
      },
      {
        privilege_assignments: [
          { principal: 'p1', privileges: [{ privilege: 'EXECUTE' }] },
          {
            principal: 'g1',
            privileges: [
              { privilege: 'ALL_PRIVILEGES', inherited_from_type: 'SCHEMA', inherited_from_name: 'c.cap_gateway' },
            ],
          },
          {
            principal: 'u1',
            privileges: [{ privilege: 'READ_METADATA', inherited_from_type: 'METASTORE', inherited_from_name: 'm' }],
          },
        ],
      }
    );
    expect(s.destinations).toEqual(['system.ai.databricks-claude-sonnet-5-5']);
    expect(s.fallbacks).toEqual(['claude-sonnet-5']);
    expect(s.rateLimits[1]).toEqual({ key: 'SERVICE_PRINCIPAL', principal: 'p1', requests: '30', period: 'MINUTE' });
    expect(s.capabilities).toEqual(['function_calling']);
    expect(s.callers).toEqual([
      { principal: 'p1', privilege: 'EXECUTE', inheritedFrom: null },
      { principal: 'g1', privilege: 'ALL_PRIVILEGES', inheritedFrom: 'schema c.cap_gateway' },
    ]);
  });

  it('maps SP application IDs to names', () => {
    expect(
      servicePrincipalNames({ Resources: [{ applicationId: 'a1', displayName: 'cap-probe' }, { displayName: 'x' }] })
    ).toEqual({
      a1: 'cap-probe',
    });
  });

  it('isEvalLaunchAllowed requires exact literal "true"', () => {
    expect(isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: 'true' })).toBe(true);
    expect(isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: 'false' })).toBe(false);
    expect(isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: 'TRUE' })).toBe(false);
    expect(isEvalLaunchAllowed({ CAP_ALLOW_EVAL_LAUNCH: ' true ' })).toBe(false);
    expect(isEvalLaunchAllowed({})).toBe(false);
  });
});

describe('analytics plugin config', () => {
  it('pins ANALYTICS_PLUGIN_CONFIG fields, omits cacheKey, and passes it to analytics() in server.ts', () => {
    expect(ANALYTICS_PLUGIN_CONFIG.timeout).toBe(115_000);
    expect(ANALYTICS_PLUGIN_CONFIG.timeout).toBeLessThan(120_000);
    expect(ANALYTICS_PLUGIN_CONFIG.warehouseStartupTimeoutMs).toBe(60_000);
    expect(ANALYTICS_PLUGIN_CONFIG.warehouseStartupTimeoutMs).toBeLessThan(ANALYTICS_PLUGIN_CONFIG.timeout);
    expect(ANALYTICS_PLUGIN_CONFIG.cache).toEqual({ ttl: 300 });
    expect(ANALYTICS_PLUGIN_CONFIG.cache).not.toHaveProperty('cacheKey');
    expect(ANALYTICS_PLUGIN_CONFIG.retry).toEqual({ attempts: 2 });
    const serverSrc = readFileSync(new URL('../../../bundles/admin/app/server/server.ts', import.meta.url), 'utf8');
    expect(serverSrc).toMatch(/analytics\(\s*ANALYTICS_PLUGIN_CONFIG\s*\)/);
  });
});
