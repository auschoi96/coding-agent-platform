// Server-side cached lookup of the MLflow review queue ID by display name
// (`integrity-review-v2`, falling back to legacy `integrity-review`) for the kit's own eval
// experiment, powering fallback per-item deep links when older rows lack a `queue_id` tag.
//
// Security (S1-3): Every request is first gated by `asUser(req, ...)` to authenticate the caller
// and read the kit's `cap-evals` bundle state on behalf of the user (OBO). Requests for any
// `experimentId` not declared by the kit's `cap-evals` bundle are refused with 403 before the
// app's service principal ever touches MLflow.
//
// Why SP for the final reviewQueues lookup: `mlflow` is not a valid Databricks App OBO user
// scope (gap 70), so `/api/2.0/managed-evals/experiments/<experimentId>/reviewQueues` is queried
// using the app's service principal client strictly for allowlisted kit experiments, failing soft
// (`{ queueId: null }`) whenever the queue is missing or the SP lacks permission.

export const DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME = 'integrity-review-v2';
export const LEGACY_INTEGRITY_REVIEW_QUEUE_NAME = 'integrity-review';
export const INTEGRITY_REVIEW_QUEUE_NAMES = [
  DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME,
  LEGACY_INTEGRITY_REVIEW_QUEUE_NAME,
] as const;

const SAFE_EXPERIMENT_ID_RE = /^\d{1,32}$/;
const SAFE_QUEUE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DEFAULT_POSITIVE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_NEGATIVE_TTL_MS = 60 * 1000;
export const DEFAULT_MAX_REVIEW_QUEUE_CACHE_ENTRIES = 64;

interface CacheEntry {
  queueId: string | null;
  queueName: string;
  expiresAt: number;
}

export interface IntegrityReviewQueueResponse {
  queueId: string | null;
  queueName: string;
}

export interface BundleExperimentStateLike {
  deployed?: boolean;
  error?: string | null;
  ids?: Record<string, string>;
}

/**
 * Extracts validated numeric MLflow experiment IDs declared by a kit bundle state
 * (e.g. `cap-evals`'s `ids['experiments.cap_evals']`). Returns an empty list if the
 * bundle is undeployed or errored.
 */
export function extractBundleExperimentIds(bundle: BundleExperimentStateLike | null | undefined): string[] {
  if (!bundle || !bundle.deployed || bundle.error || !bundle.ids) return [];
  const out = new Set<string>();
  for (const [key, raw] of Object.entries(bundle.ids)) {
    if (!key.startsWith('experiments.')) continue;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed && SAFE_EXPERIMENT_ID_RE.test(trimmed)) {
      out.add(trimmed);
    }
  }
  return [...out];
}

/**
 * Extracts the queue ID matching `displayName` from the Databricks managed-evals
 * `GET /api/2.0/managed-evals/experiments/{id}/reviewQueues` response.
 * Supports both `queue_id`/`queueId` fields and the live REST shape where the ID is the
 * trailing segment of `name: "experiments/<id>/reviewQueues/<queue_id>"`.
 */
export function extractReviewQueueIdByName(
  response: unknown,
  displayName: string = DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME
): string | null {
  if (!response || typeof response !== 'object') return null;
  const obj = response as Record<string, unknown>;
  const list = Array.isArray(obj.review_queues)
    ? obj.review_queues
    : Array.isArray(obj.reviewQueues)
      ? obj.reviewQueues
      : [];
  const target = displayName.trim();
  if (!target) return null;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const nameMatch =
      (typeof rec.display_name === 'string' && rec.display_name.trim() === target) ||
      (typeof rec.displayName === 'string' && rec.displayName.trim() === target);
    if (!nameMatch) continue;

    const direct =
      typeof rec.queue_id === 'string'
        ? rec.queue_id.trim()
        : typeof rec.queueId === 'string'
          ? rec.queueId.trim()
          : '';
    if (direct && SAFE_QUEUE_ID_RE.test(direct)) return direct;

    const resourceName = typeof rec.name === 'string' ? rec.name.trim() : '';
    const idx = resourceName.lastIndexOf('/reviewQueues/');
    if (idx >= 0) {
      const suffix = resourceName.slice(idx + '/reviewQueues/'.length).trim();
      if (suffix && SAFE_QUEUE_ID_RE.test(suffix)) return suffix;
    }
  }
  return null;
}

/**
 * Resolves the highest-priority review queue present in the API response.
 * By default prefers `integrity-review-v2` and falls back to legacy `integrity-review`.
 */
export function extractPreferredReviewQueue(
  response: unknown,
  preferredNames: readonly string[] = INTEGRITY_REVIEW_QUEUE_NAMES
): { queueId: string; queueName: string } | null {
  for (const rawName of preferredNames) {
    const name = rawName.trim();
    if (!name) continue;
    const queueId = extractReviewQueueIdByName(response, name);
    if (queueId) {
      return { queueId, queueName: name };
    }
  }
  return null;
}

export interface ReviewQueueResolver {
  resolve(experimentId: string, displayName?: string): Promise<string | null>;
  resolveWithName(experimentId: string, displayName?: string): Promise<IntegrityReviewQueueResponse>;
  clearCache(): void;
}

export function createReviewQueueResolver(deps: {
  fetchQueues: (experimentId: string) => Promise<unknown>;
  now?: () => number;
  positiveTtlMs?: number;
  negativeTtlMs?: number;
  maxEntries?: number;
}): ReviewQueueResolver {
  const cache = new Map<string, CacheEntry>();
  const now = deps.now ?? (() => Date.now());
  const positiveTtlMs = deps.positiveTtlMs ?? DEFAULT_POSITIVE_TTL_MS;
  const negativeTtlMs = deps.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
  const maxEntries = Math.max(1, Math.floor(deps.maxEntries ?? DEFAULT_MAX_REVIEW_QUEUE_CACHE_ENTRIES));

  const setBounded = (key: string, entry: CacheEntry) => {
    const currentTime = now();
    cache.delete(key);
    if (cache.size >= maxEntries) {
      for (const [k, v] of cache.entries()) {
        if (v.expiresAt <= currentTime) cache.delete(k);
      }
    }
    while (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, entry);
  };

  const resolveWithName = async (experimentId: string, displayName?: string): Promise<IntegrityReviewQueueResponse> => {
    const exp = experimentId.trim();
    const explicit = typeof displayName === 'string' ? displayName.trim() : '';
    const preferredNames = explicit ? [explicit] : INTEGRITY_REVIEW_QUEUE_NAMES;
    const defaultName = explicit || DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME;
    if (!SAFE_EXPERIMENT_ID_RE.test(exp)) {
      return { queueId: null, queueName: defaultName };
    }

    const key = `${exp}:${preferredNames.join(',')}`;
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) {
      // Refresh LRU position on hit.
      cache.delete(key);
      cache.set(key, hit);
      return { queueId: hit.queueId, queueName: hit.queueName };
    }
    if (hit) {
      cache.delete(key);
    }

    try {
      const raw = await deps.fetchQueues(exp);
      const matched = extractPreferredReviewQueue(raw, preferredNames);
      const entry: CacheEntry = {
        queueId: matched?.queueId ?? null,
        queueName: matched?.queueName ?? defaultName,
        expiresAt: now() + (matched ? positiveTtlMs : negativeTtlMs),
      };
      setBounded(key, entry);
      return { queueId: entry.queueId, queueName: entry.queueName };
    } catch {
      setBounded(key, {
        queueId: null,
        queueName: defaultName,
        expiresAt: now() + negativeTtlMs,
      });
      return { queueId: null, queueName: defaultName };
    }
  };

  return {
    async resolve(experimentId: string, displayName?: string): Promise<string | null> {
      const res = await resolveWithName(experimentId, displayName);
      return res.queueId;
    },
    resolveWithName,
    clearCache() {
      cache.clear();
    },
  };
}

export interface ReviewQueueRouteRequest {
  query: Record<string, unknown>;
}

export interface ReviewQueueRouteResponse {
  status(code: number): { json: (body: unknown) => unknown };
  json(body: unknown): unknown;
}

export interface ReviewQueueRouteApp<Req extends ReviewQueueRouteRequest = ReviewQueueRouteRequest> {
  get(path: string, handler: (req: Req, res: ReviewQueueRouteResponse) => Promise<void> | void): unknown;
}

function authFailureStatus(err: unknown): number {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const raw = rec.status ?? rec.statusCode;
    if (raw === 401 || raw === 403) return raw;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/401|unauthenticated|unauthorized|no user token|missing.*token/i.test(msg)) return 401;
  return 403;
}

export function registerIntegrityReviewQueueRoute<Req extends ReviewQueueRouteRequest = ReviewQueueRouteRequest>(
  app: ReviewQueueRouteApp<Req>,
  deps: {
    asUser: <T>(req: Req, fn: () => Promise<T>) => Promise<T>;
    get: (path: string, query?: Record<string, string>) => Promise<unknown>;
    resolveAllowedExperimentIds: () => Promise<readonly string[]>;
    resolver?: ReviewQueueResolver;
  }
): ReviewQueueResolver {
  const resolver =
    deps.resolver ??
    createReviewQueueResolver({
      fetchQueues: (experimentId) =>
        deps.get(`/api/2.0/managed-evals/experiments/${encodeURIComponent(experimentId)}/reviewQueues`),
    });

  app.get('/api/cc/evals/integrity-review-queue', async (req, res) => {
    let allowedIds: readonly string[];
    try {
      allowedIds = await deps.asUser(req, () => deps.resolveAllowedExperimentIds());
    } catch (err) {
      const status = authFailureStatus(err);
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to verify caller access to kit eval experiments.',
      });
      return;
    }

    const rawExp = typeof req.query.experimentId === 'string' ? req.query.experimentId.trim() : '';
    if (!rawExp) {
      res.json({
        queueId: null,
        queueName: DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME,
      } satisfies IntegrityReviewQueueResponse);
      return;
    }

    const allowedSet = new Set(
      allowedIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter((id) => SAFE_EXPERIMENT_ID_RE.test(id))
    );
    if (!SAFE_EXPERIMENT_ID_RE.test(rawExp) || !allowedSet.has(rawExp)) {
      res.status(403).json({
        error: 'Experiment ID is not part of this kit installation.',
      });
      return;
    }

    const body: IntegrityReviewQueueResponse = await resolver.resolveWithName(rawExp);
    res.json(body);
  });

  return resolver;
}
