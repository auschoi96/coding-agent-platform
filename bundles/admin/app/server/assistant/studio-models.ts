import type { StudioInventory } from '../../shared/studio-readiness';
import { ADMIN_ONLY_MODEL_SERVICES, EVAL_ONLY_MODEL_SERVICES, SERVICE_SHORT_NAME_RE } from '../input-edits';
import { PLAIN_CATALOG_RE, type ApiCall } from '../install-record';

type Models = NonNullable<StudioInventory['published']['models']>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const MAX_OFFERS = 24;
const MAX_LOOKUPS = 4;
const LOOKUP_TIMEOUT_MS = 1500;
const MAX_DESTINATIONS = 10;

// Only the pay-per-token resource identifies a backing model. A destination's name is a label.
function destinations(group: unknown, safe: (name: string) => boolean): string[] {
  if (!object(group) || !Array.isArray(group.destinations)) return [];
  const names = new Set<string>();
  for (const row of group.destinations.slice(0, MAX_DESTINATIONS)) {
    if (
      !object(row) ||
      ('is_deleted' in row && row.is_deleted !== false) ||
      ('destination_type' in row && row.destination_type !== 'DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL') ||
      !object(row.pay_per_token_config)
    )
      continue;
    const model = row.pay_per_token_config.model;
    if (typeof model !== 'string' || !/^models\/system\.ai\.[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(model)) continue;
    const name = model.slice('models/'.length);
    if (safe(name)) names.add(name);
  }
  return [...names];
}

// Called only with the published Codex model_services array. Never resolve a path from
// the conversation, files, returned routing metadata or the configured default.
export async function discoverCodexModels(
  registryApiCall: ApiCall | undefined,
  catalog: string,
  offered: unknown,
  safe: (name: string) => boolean
): Promise<Models> {
  if (!Array.isArray(offered) || !PLAIN_CATALOG_RE.test(catalog)) return [];
  const prefix = `${catalog}.cap_gateway.`;
  const services = new Set<string>();
  for (const value of offered.slice(0, MAX_OFFERS)) {
    if (typeof value !== 'string' || value.length > 192 || !value.startsWith(prefix)) continue;
    const leaf = value.slice(prefix.length);
    if (
      leaf.length <= 63 &&
      SERVICE_SHORT_NAME_RE.test(leaf) &&
      !ADMIN_ONLY_MODEL_SERVICES.has(leaf) &&
      !EVAL_ONLY_MODEL_SERVICES.has(leaf) &&
      safe(value)
    )
      services.add(prefix + leaf);
  }
  const models: Models = [...services].map((service) => ({
    harness: 'codex',
    service,
    destinations: [],
    fallbacks: [],
  }));
  if (!registryApiCall || !models.length) return models;

  // One deadline for all reads. Keep the offers even if metadata is unavailable.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS);
  });
  try {
    await Promise.all(
      models.slice(0, MAX_LOOKUPS).map(async (model) => {
        try {
          const resource = `model-services/${model.service}`;
          const response = await Promise.race([registryApiCall('GET', `/api/2.1/unity-catalog/${resource}`), deadline]);
          if (
            !object(response) ||
            'error_code' in response ||
            ('name' in response && response.name !== resource) ||
            ('is_deleted' in response && response.is_deleted !== false) ||
            !object(response.config) ||
            !object(response.config.routing)
          )
            return;
          const { routing } = response.config;
          model.destinations = destinations(routing, safe);
          model.fallbacks = destinations(routing.fallback, safe);
        } catch {
          // Keep routing unknown for this service. Never return access details or raw errors.
        }
      })
    );
  } finally {
    clearTimeout(timer);
  }
  return models;
}
