// Pure helpers for the command center's API routes: they trim Databricks API responses to what the pages show.
import type { AgentView, BundleView, ConfigView, KitEnv, ServiceView } from '../shared/cc-types';

export type { AgentView, BundleView, ConfigView, KitEnv, ServiceView };

export const KIT_BUNDLES = ['cap-core', 'cap-admin', 'cap-telemetry', 'cap-evals'] as const;

// Cap analytics queries at 115 s (the Databricks Apps proxy ends a request at 120 s) so the app fails in its own words
// first, and bound warehouse startup at 60_000 ms so a slow start fails with the warehouse's own message before the
// 115 s cap. Verified in @databricks/appkit 0.84.0:
// - dist/plugins/analytics/defaults.js (queryDefaults: 1 h cache TTL, 3 retries, 18 s timeout)
// - dist/plugins/analytics/analytics.js:~200-249, dist/plugin/plugin.js:301-317 (streaming path bounds ensureWarehouseRunning),
//   and dist/plugin/plugin.js:393 (_buildExecutionConfig deep-merges this.config).
// Never set cache.cacheKey here (would replace the per-user OBO cache key for every query).
// Note: the ARROW_STREAM path keeps queryDefaults.cache.ttl (1 h), but this app only uses JSON_ARRAY (swr-query.ts:85-94).
export const ANALYTICS_PLUGIN_CONFIG = {
  timeout: 115_000,
  warehouseStartupTimeoutMs: 60_000,
  cache: { ttl: 300 },
  retry: { attempts: 2 },
};

export function isEvalLaunchAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CAP_ALLOW_EVAL_LAUNCH === 'true';
}

export function kitEnv(env: NodeJS.ProcessEnv = process.env): KitEnv {
  const host = env.DATABRICKS_HOST ?? '';
  return {
    catalog: env.CAP_CATALOG ?? '',
    kitFolder: env.CAP_KIT_FOLDER ?? '',
    target: env.CAP_BUNDLE_TARGET ?? 'dev',
    probeAppId: env.CAP_PROBE_APP_ID ?? '',
    evalAppId: env.CAP_EVAL_APP_ID ?? '',
    workspaceId: (env.CAP_WORKSPACE_ID ?? env.DATABRICKS_WORKSPACE_ID ?? '').trim() || undefined,
    reviewersGroup: (env.CAP_REVIEWERS_GROUP ?? '').trim() || undefined,
    workspaceUrl: host && !host.startsWith('http') ? `https://${host}` : host,
  };
}

export interface AppActionsEnv {
  allowEvalLaunchRaw: string | undefined;
  maxLaunchUsdRaw: string | undefined;
  dailyUsdCapRaw: string | undefined;
}

export function appActionsEnv(env: NodeJS.ProcessEnv = process.env): AppActionsEnv {
  return {
    allowEvalLaunchRaw: env.CAP_ALLOW_EVAL_LAUNCH,
    maxLaunchUsdRaw: env.CAP_MAX_LAUNCH_USD,
    dailyUsdCapRaw: env.CAP_EVAL_DAILY_USD_CAP,
  };
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null);

const SHOWN_CONFIG_FIELDS = new Set([
  'name',
  'create_time',
  'created_user_id',
  'update_time',
  'updated_user_id',
  'spec_version',
  'retrieved_time',
  'default_agent',
  'enabled_agents',
  'mcp_servers',
  'skills',
]);

// Other top-level fields (smart_routing, tracing, http_headers, ...) are listed by name only, never by value.
export function trimConfig(response: unknown): ConfigView | null {
  const list = isObj(response) ? response.coding_agent_configs : undefined;
  const c = Array.isArray(list) && isObj(list[0]) ? list[0] : null;
  if (!c) return null;
  const agents = (Array.isArray(c.enabled_agents) ? c.enabled_agents : []).filter(isObj).map((a): AgentView => {
    const config = isObj(a.config) ? a.config : {};
    const models = isObj(config.models) ? config.models : {};
    const source = Object.keys(models)[0] ?? 'none';
    const defaults: Record<string, string> = {};
    if (isObj(config.default_models)) {
      for (const [k, v] of Object.entries(config.default_models)) if (typeof v === 'string') defaults[k] = v;
    }
    const loc = models.unity_catalog_location;
    return {
      agent: str(a.agent) ?? '',
      source,
      models: strings(models.model_services),
      location: isObj(loc) ? [loc.catalog_name, loc.schema_name].filter(Boolean).join('.') : str(loc),
      defaults,
    };
  });
  const names = (v: unknown) => (isObj(v) ? strings(v.names) : strings(v));
  return {
    updateTime: str(c.update_time),
    updatedUserId: str(c.updated_user_id),
    specVersion: str(c.spec_version),
    defaultAgent: str(c.default_agent),
    agents,
    mcpServers: names(c.mcp_servers),
    skills: names(c.skills),
    otherFields: Object.keys(c).filter((k) => !SHOWN_CONFIG_FIELDS.has(k)),
  };
}

export function decodeExport(response: unknown): unknown {
  const content = isObj(response) ? response.content : undefined;
  if (typeof content !== 'string') throw new Error('workspace export returned no content');
  return JSON.parse(Buffer.from(content, 'base64').toString('utf8'));
}

// deployment.json: seq, timestamp, CLI version. metadata.json: the git commit. resources.json (direct engine): each resource's ID.
export function summarizeBundle(
  bundle: string,
  deployment: unknown,
  metadata: unknown,
  resources: unknown
): BundleView {
  const config = isObj(metadata) && isObj(metadata.config) ? metadata.config : {};
  const git = isObj(config.bundle) && isObj(config.bundle.git) ? config.bundle.git : {};
  const ids: Record<string, string> = {};
  const state = isObj(resources) && isObj(resources.state) ? resources.state : {};
  for (const [key, entry] of Object.entries(state)) {
    const m = /^resources\.([a-z_]+)\.([^.]+)$/.exec(key);
    const id = isObj(entry) ? str(entry.__id__) : null;
    if (m && id) ids[`${m[1]}.${m[2]}`] = id;
  }
  const d = isObj(deployment) ? deployment : {};
  return {
    bundle,
    deployed: true,
    error: null,
    seq: typeof d.seq === 'number' ? d.seq : null,
    timestamp: str(d.timestamp),
    cliVersion: str(d.cli_version),
    commit: str(git.commit),
    branch: str(git.branch),
    originUrl: str(git.origin_url),
    ids,
  };
}

const destinationModels = (v: unknown): string[] =>
  (isObj(v) && Array.isArray(v.destinations) ? v.destinations : [])
    .filter(isObj)
    .filter((dst) => dst.is_deleted !== true)
    .map((dst) => {
      const ppt = isObj(dst.pay_per_token_config) ? str(dst.pay_per_token_config.model) : null;
      return (ppt ?? str(dst.name) ?? '').replace(/^models\//, '');
    });

const CALL_PRIVILEGES = new Set(['EXECUTE', 'ALL_PRIVILEGES']);

// permissions: the effective-permissions response, whose privileges carry inherited_from_type/name when they come from above.
export function summarizeService(name: string, service: unknown, permissions: unknown): ServiceView {
  const s = isObj(service) ? service : {};
  const config = isObj(s.config) ? s.config : {};
  const routing = isObj(config.routing) ? config.routing : {};
  const caps = isObj(s.capabilities) ? s.capabilities : {};
  const assignments =
    isObj(permissions) && Array.isArray(permissions.privilege_assignments) ? permissions.privilege_assignments : [];
  return {
    name,
    owner: str(s.effective_owner),
    comment: str(s.comment),
    destinations: destinationModels(routing),
    fallbacks: destinationModels(routing.fallback),
    rateLimits: (Array.isArray(config.rate_limits) ? config.rate_limits : []).filter(isObj).map((r) => ({
      key: (str(r.key) ?? '').replace(/^RATE_LIMIT_KEY_/, ''),
      principal: str(r.principal),
      requests: str(r.requests),
      period: str(r.renewal_period)?.replace(/^RATE_LIMIT_RENEWAL_PERIOD_/, '') ?? null,
    })),
    apiTypes: strings(s.supported_api_types),
    capabilities: Object.entries(caps)
      .filter(([, v]) => v === true)
      .map(([k]) => k),
    callers: assignments.filter(isObj).flatMap((a) =>
      (Array.isArray(a.privileges) ? a.privileges : [])
        .filter(isObj)
        .filter((p) => CALL_PRIVILEGES.has(str(p.privilege) ?? ''))
        .map((p) => ({
          principal: str(a.principal) ?? '',
          privilege: str(p.privilege) ?? '',
          inheritedFrom: p.inherited_from_type
            ? `${(str(p.inherited_from_type) ?? '').toLowerCase()} ${str(p.inherited_from_name) ?? ''}`.trim()
            : null,
        }))
    ),
    error: null,
  };
}

// The model-services list returns "model-services/<catalog>.<schema>.<name>"; the kit's own services live in <catalog>.cap_gateway.
export function kitServiceNames(list: unknown, catalog: string): string[] {
  const services = isObj(list) && Array.isArray(list.model_services) ? list.model_services : [];
  const prefix = `${catalog}.cap_gateway.`;
  return services
    .filter(isObj)
    .map((s) => (str(s.name) ?? '').replace(/^model-services\//, ''))
    .filter((n) => n.startsWith(prefix))
    .sort();
}

export function servicePrincipalNames(scim: unknown): Record<string, string> {
  const resources = isObj(scim) && Array.isArray(scim.Resources) ? scim.Resources : [];
  const out: Record<string, string> = {};
  for (const r of resources.filter(isObj)) {
    const id = str(r.applicationId);
    const name = str(r.displayName);
    if (id && name) out[id] = name;
  }
  return out;
}

export function errorMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.split('\n')[0].slice(0, 300);
}
