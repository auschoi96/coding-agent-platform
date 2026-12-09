// Caller-verified App SP helpers for listing v3 Unity Gateway model services in `system.ai`, resolving a v3 service
// to its backing pay-per-token UC destination model (`models/system.ai.databricks-<name>`), and verifying that a
// destination model exists in Unity Catalog before previewing a change set.
//
// Security note: Databricks Apps user OBO tokens cannot request the `unity-catalog` scope (`resources/app.yml`).
// Every caller MUST verify the signed-in user via OBO first, then pass the App SP client (`spApiCall`) here.

import {
  EMBEDDING_MODEL_NAME_RE,
  SYSTEM_AI_MODEL_FQN_RE,
  sortFoundationModelOptions,
  stripDatabricksModelPrefix,
  type FoundationModelOption,
  type FoundationModelsSource,
} from '../shared/parts-types';
import { classifyDatabricksError, type ApiCall } from './install-record';
import { errorMessage } from './kit';

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const strOrNull = (v: unknown): string | null => {
  const s = text(v).trim();
  return s ? s : null;
};
const strArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];

export const SYSTEM_AI_MODEL_SERVICES_PARENT = 'schemas/system.ai';

export interface SystemAiFoundationListResult {
  foundationModels: FoundationModelOption[];
  foundationModelsSource: FoundationModelsSource;
  foundationModelsFallbackReason: string | null;
}

export type ResolveSystemAiModelResult =
  | {
      ok: true;
      service: string;
      destinationModel: string;
      apiTypes: string[];
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export type VerifyDestinationModelResult =
  | {
      ok: true;
      model: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
      nextAction: string;
      suggestedDestinationModel?: string;
    };

export function isNotFoundDatabricksError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes('resource_does_not_exist') ||
    msg.includes('not_found') ||
    msg.includes('does not exist') ||
    msg.includes('not found') ||
    /\b404\b/.test(msg)
  );
}

/**
 * Parse v3 Unity Gateway model services from `GET /api/2.1/unity-catalog/model-services?parent=schemas/system.ai`.
 * Labels are strictly `system.ai.<name>` (no `databricks-` prefix), sorted with Claude models first.
 */
export function parseV3SystemAiModelServices(entries: readonly Json[]): FoundationModelOption[] {
  const seen = new Set<string>();
  const out: FoundationModelOption[] = [];
  for (const item of entries) {
    const rawName = strOrNull(item.name) ?? strOrNull(item.full_name);
    if (!rawName) continue;
    const stripped = rawName.replace(/^model-services\//, '');
    if (!stripped.startsWith('system.ai.')) continue;
    const rawShort = stripped.slice('system.ai.'.length);
    if (!rawShort || EMBEDDING_MODEL_NAME_RE.test(rawShort)) continue;
    const shortName = stripDatabricksModelPrefix(rawShort);
    if (!shortName) continue;
    const fqn = `system.ai.${shortName}`;
    if (seen.has(fqn)) continue;
    seen.add(fqn);
    out.push({
      fqn,
      shortName,
      apiTypes: strArray(item.supported_api_types),
      destinationModel: null,
      source: 'v3_model_services',
    });
  }
  return sortFoundationModelOptions(out);
}

/**
 * Parse UC registered models from `GET /api/2.1/unity-catalog/models?catalog_name=system&schema_name=ai`.
 * Exposes clean v3-style labels (`system.ai.<name>`, no `databricks-` prefix) while preserving the verified
 * UC registered model FQN (`system.ai.databricks-<name>`) in `destinationModel`.
 */
export function parseRegisteredSystemAiModels(raw: unknown): FoundationModelOption[] {
  if (!isObj(raw)) return [];
  const items = Array.isArray(raw.registered_models)
    ? raw.registered_models
    : Array.isArray(raw.models)
      ? raw.models
      : [];
  const byFqn = new Map<string, FoundationModelOption>();
  for (const item of items) {
    if (!isObj(item)) continue;
    const fullName = strOrNull(item.full_name) ?? (strOrNull(item.name) ? `system.ai.${strOrNull(item.name)}` : null);
    if (!fullName || !fullName.startsWith('system.ai.')) continue;
    const rawShort = fullName.slice('system.ai.'.length);
    if (!rawShort || EMBEDDING_MODEL_NAME_RE.test(rawShort)) continue;
    const shortName = stripDatabricksModelPrefix(rawShort);
    if (!shortName) continue;
    const fqn = `system.ai.${shortName}`;
    const candidate: FoundationModelOption = {
      fqn,
      shortName,
      apiTypes: strArray(item.supported_api_types),
      destinationModel: fullName,
      source: 'registered_models',
    };
    const existing = byFqn.get(fqn);
    if (
      !existing ||
      (!existing.destinationModel?.startsWith('system.ai.databricks-') && fullName.startsWith('system.ai.databricks-'))
    ) {
      byFqn.set(fqn, candidate);
    }
  }
  return sortFoundationModelOptions(Array.from(byFqn.values()));
}

async function listSystemAiV3ServicesPaginated(apiCall: ApiCall, maxPages = 5): Promise<Json[]> {
  const out: Json[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const query: Record<string, string> = {
      parent: SYSTEM_AI_MODEL_SERVICES_PARENT,
      page_size: '200',
      ...(pageToken ? { page_token: pageToken } : {}),
    };
    const resp = await apiCall('GET', '/api/2.1/unity-catalog/model-services', query);
    if (!isObj(resp)) break;
    const items = Array.isArray(resp.model_services) ? resp.model_services : [];
    for (const entry of items) {
      if (isObj(entry)) out.push(entry);
    }
    const next = strOrNull(resp.next_page_token);
    if (!next) break;
    pageToken = next;
  }
  return out;
}

/**
 * List available `system.ai` foundation models using the caller-verified App SP identity (`spApiCall`):
 * 1. Primary: Unity Gateway v3 model services (`GET /api/2.1/unity-catalog/model-services?parent=schemas/system.ai`)
 * 2. Fallback 1: Unity Catalog registered models (`GET /api/2.1/unity-catalog/models?catalog_name=system&schema_name=ai`)
 * 3. Fallback 2: Manual FQN entry (with visible reason explaining both failures)
 */
export async function listSystemAiFoundationModels(spApiCall: ApiCall): Promise<SystemAiFoundationListResult> {
  let v3Reason: string | null = null;
  try {
    const rawEntries = await listSystemAiV3ServicesPaginated(spApiCall);
    const v3Models = parseV3SystemAiModelServices(rawEntries);
    if (v3Models.length > 0) {
      return {
        foundationModels: v3Models,
        foundationModelsSource: 'v3_model_services',
        foundationModelsFallbackReason: null,
      };
    }
    v3Reason = 'returned 0 entries';
  } catch (e) {
    v3Reason = errorMessage(e) || 'request failed';
  }

  let regReason: string | null = null;
  try {
    const sysAiRaw = await spApiCall('GET', '/api/2.1/unity-catalog/models', {
      catalog_name: 'system',
      schema_name: 'ai',
      max_results: '200',
    });
    const regModels = parseRegisteredSystemAiModels(sysAiRaw);
    if (regModels.length > 0) {
      return {
        foundationModels: regModels,
        foundationModelsSource: 'registered_models',
        foundationModelsFallbackReason: `Live system.ai v3 model services listing failed (${v3Reason}); showing Unity Catalog registered models in system.ai instead.`,
      };
    }
    regReason = 'returned 0 entries';
  } catch (e) {
    regReason = errorMessage(e) || 'request failed';
  }

  return {
    foundationModels: [],
    foundationModelsSource: 'manual',
    foundationModelsFallbackReason: `Live system.ai v3 model services listing failed (${v3Reason}) and Unity Catalog registered models fallback failed (${regReason}); enter a system.ai.<name> model FQN manually.`,
  };
}

/** @deprecated Alias preserved for existing imports; MUST be called with caller-verified `spApiCall` (not OBO). */
export const listSystemAiFoundationModelsObo = listSystemAiFoundationModels;

/**
 * Extract the primary pay-per-token UC destination model FQN (`system.ai.databricks-<name>`) from a
 * Unity Gateway `get-model-service` response. Returns null if no non-deleted pay-per-token destination exists.
 */
export function extractPayPerTokenDestinationModel(serviceRaw: unknown): {
  destinationModel: string | null;
  apiTypes: string[];
} {
  if (!isObj(serviceRaw)) return { destinationModel: null, apiTypes: [] };
  const apiTypes = strArray(serviceRaw.supported_api_types);
  const cfg = isObj(serviceRaw.config) ? serviceRaw.config : null;
  const routing = cfg && isObj(cfg.routing) ? cfg.routing : null;
  const destinations = routing && Array.isArray(routing.destinations) ? routing.destinations : [];
  for (const dst of destinations) {
    if (!isObj(dst) || dst.is_deleted === true) continue;
    const ppt = isObj(dst.pay_per_token_config) ? dst.pay_per_token_config : null;
    const rawModel = ppt ? strOrNull(ppt.model) : null;
    if (!rawModel) continue;
    const normalized = rawModel.replace(/^models\//, '').trim();
    if (SYSTEM_AI_MODEL_FQN_RE.test(normalized)) {
      return { destinationModel: normalized, apiTypes };
    }
  }
  return { destinationModel: null, apiTypes };
}

/**
 * Resolve a v3 Unity Gateway model service name (`system.ai.<name>`) to its backing pay-per-token
 * UC destination model (`system.ai.databricks-<name>`) via one OBO `get-model-service` call.
 * Fails closed if the service cannot be read or does not route to a pay-per-token destination (never guesses).
 */
export async function resolveSystemAiModelDestination(
  apiCall: ApiCall,
  rawService: string
): Promise<ResolveSystemAiModelResult> {
  const service = rawService.trim();
  if (!SYSTEM_AI_MODEL_FQN_RE.test(service)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid model service name ${JSON.stringify(rawService)}: expected system.ai.<name>.`,
    };
  }
  const short = service.slice('system.ai.'.length);
  if (EMBEDDING_MODEL_NAME_RE.test(short)) {
    return {
      ok: false,
      status: 400,
      error: `Model service "${service}" is an embedding/rerank model and is not supported by coding harnesses.`,
    };
  }

  let svcRaw: unknown;
  try {
    svcRaw = await apiCall('GET', `/api/2.1/unity-catalog/model-services/${service}`);
  } catch (e) {
    const kind = classifyDatabricksError(e);
    const status = kind === 'permission_denied' ? 403 : isNotFoundDatabricksError(e) ? 404 : 502;
    return {
      ok: false,
      status,
      error: `Could not look up Unity Gateway model service "${service}": ${errorMessage(e)}`,
    };
  }

  const { destinationModel, apiTypes } = extractPayPerTokenDestinationModel(svcRaw);
  if (!destinationModel) {
    return {
      ok: false,
      status: 422,
      error: `Model service "${service}" has no pay-per-token system.ai destination model; cannot create a kit service pointing to it.`,
    };
  }

  const destShort = destinationModel.slice('system.ai.'.length);
  if (EMBEDDING_MODEL_NAME_RE.test(destShort)) {
    return {
      ok: false,
      status: 422,
      error: `Model service "${service}" routes to embedding/rerank model "${destinationModel}", which is not supported by coding harnesses.`,
    };
  }

  return {
    ok: true,
    service,
    destinationModel,
    apiTypes,
  };
}

/**
 * Verify at preview time (before the confirm card) that a backing destination model EXISTS in `system.ai`
 * using the caller-verified App SP client (`spApiCall`, NEVER OBO user token).
 *
 * 1. Primary check: `GET /api/2.1/unity-catalog/models/<full_name>`.
 * 2. If `/models/<full_name>` returns 404: checks whether the caller entered a v3 Unity Gateway service name
 *    (e.g. `system.ai.claude-opus-5-5`) via `GET /api/2.1/unity-catalog/model-services/<name>` and, if so,
 *    resolves its verified backing destination model and fails closed with `suggestedDestinationModel`.
 * 3. If `/models/<full_name>` returns `permission_denied` (no explicit grant on `system.ai`): falls back to
 *    live Unity Gateway v3 service resolution (`GET /api/2.1/unity-catalog/model-services/system.ai.<short>`)
 *    so zero new grants on `system` / `system.ai` are required, while still failing closed on unknown models
 *    or v3 service names.
 */
export async function verifySystemAiDestinationModelExists(
  spApiCall: ApiCall,
  rawModel: string,
  roleLabel: 'primary' | 'fallback'
): Promise<VerifyDestinationModelResult> {
  const model = rawModel.trim();
  if (!SYSTEM_AI_MODEL_FQN_RE.test(model)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid ${roleLabel} destination model ${JSON.stringify(rawModel)}: expected system.ai.<name>.`,
      nextAction: 'Select a model from the system.ai dropdown or enter a valid system.ai model FQN.',
    };
  }

  let modelsApiErr: unknown = null;
  let modelsApiPermissionDenied = false;
  try {
    await spApiCall('GET', `/api/2.1/unity-catalog/models/${model}`);
    return { ok: true, model };
  } catch (e) {
    modelsApiErr = e;
    if (!isNotFoundDatabricksError(e)) {
      const kind = classifyDatabricksError(e);
      if (kind !== 'permission_denied') {
        return {
          ok: false,
          status: 502,
          error: `Could not verify that ${roleLabel} destination model '${model}' exists in Unity Catalog: ${errorMessage(e)}`,
          nextAction: 'Retry once Unity Catalog is reachable.',
        };
      }
      modelsApiPermissionDenied = true;
    }
  }

  // Check whether the caller typed a v3 Unity Gateway model service name (e.g. system.ai.claude-opus-5-5).
  const resolved = await resolveSystemAiModelDestination(spApiCall, model);
  if (resolved.ok) {
    let destinationVerified = false;
    try {
      await spApiCall('GET', `/api/2.1/unity-catalog/models/${resolved.destinationModel}`);
      destinationVerified = true;
    } catch (destErr) {
      // If `/models` is permission-denied for the app SP (no grants on system.ai), Unity Gateway's live
      // `get-model-service` routing already proved `resolved.destinationModel` is the backing destination.
      if (classifyDatabricksError(destErr) === 'permission_denied') {
        destinationVerified = true;
      }
    }
    if (destinationVerified) {
      return {
        ok: false,
        status: 400,
        error: `\`${model}\` is a Unity Gateway service, not a model; use \`${resolved.destinationModel}\`.`,
        nextAction: `Use \`${resolved.destinationModel}\` as the ${roleLabel} model (or pick \`${model}\` from the dropdown so its destination is resolved automatically).`,
        suggestedDestinationModel: resolved.destinationModel,
      };
    }
    return {
      ok: false,
      status: 400,
      error: `\`${model}\` is a Unity Gateway service whose destination \`${resolved.destinationModel}\` could not be verified in Unity Catalog.`,
      nextAction: 'Select a model from the system.ai dropdown or verify the backing UC model exists in system.ai.',
    };
  }

  // If `/models` returned permission_denied (no grant on system.ai), verify `system.ai.databricks-<short>` via
  // its live Unity Gateway v3 service `system.ai.<short>` (`pay_per_token_config.model === model`).
  if (modelsApiPermissionDenied) {
    const rawShort = model.slice('system.ai.'.length);
    const strippedShort = stripDatabricksModelPrefix(rawShort);
    if (strippedShort && strippedShort !== rawShort) {
      const candidateService = `system.ai.${strippedShort}`;
      const viaV3 = await resolveSystemAiModelDestination(spApiCall, candidateService);
      if (viaV3.ok && viaV3.destinationModel === model) {
        return { ok: true, model };
      }
    }
    return {
      ok: false,
      status: 403,
      error: `Could not verify that ${roleLabel} destination model '${model}' exists in Unity Catalog: ${errorMessage(modelsApiErr)}`,
      nextAction:
        'Select a model from the system.ai dropdown or confirm the app service principal can read Unity Gateway system.ai model services.',
    };
  }

  return {
    ok: false,
    status: 400,
    error: `Destination ${roleLabel} model '${model}' does not exist in Unity Catalog (system.ai).`,
    nextAction: 'Select a model from the system.ai dropdown or enter an existing pay-per-token system.ai model FQN.',
  };
}

/** @deprecated Alias preserved for existing imports; MUST be called with caller-verified `spApiCall` (not OBO). */
export const verifySystemAiDestinationModelExistsObo = verifySystemAiDestinationModelExists;
