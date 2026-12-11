// Server-side cached lookup of the MLflow review queue ID by display name
// (`integrity-review-v2`, falling back to legacy `integrity-review`) for the eval
// experiment, powering fallback per-item deep links when older rows lack a `queue_id` tag.
//
// Important: `mlflow` is not a valid Databricks App OBO user scope (gap 70), so this route
// queries `/api/2.0/managed-evals/experiments/<experimentId>/reviewQueues` using the app's
// service principal client and fails soft (`{ queueId: null }`) whenever the queue is missing
// or the SP lacks permission, letting the UI fall back to the experiment's review-queue page.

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

interface CacheEntry {
  queueId: string | null;
  queueName: string;
  expiresAt: number;
}

export interface IntegrityReviewQueueResponse {
  queueId: string | null;
  queueName: string;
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
}): ReviewQueueResolver {
  const cache = new Map<string, CacheEntry>();
  const now = deps.now ?? (() => Date.now());
  const positiveTtlMs = deps.positiveTtlMs ?? DEFAULT_POSITIVE_TTL_MS;
  const negativeTtlMs = deps.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;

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
      return { queueId: hit.queueId, queueName: hit.queueName };
    }

    try {
      const raw = await deps.fetchQueues(exp);
      const matched = extractPreferredReviewQueue(raw, preferredNames);
      const entry: CacheEntry = {
        queueId: matched?.queueId ?? null,
        queueName: matched?.queueName ?? defaultName,
        expiresAt: now() + (matched ? positiveTtlMs : negativeTtlMs),
      };
      cache.set(key, entry);
      return { queueId: entry.queueId, queueName: entry.queueName };
    } catch {
      cache.set(key, {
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

export interface ReviewQueueRouteApp {
  get(
    path: string,
    handler: (
      req: { query: Record<string, unknown> },
      res: { json: (body: IntegrityReviewQueueResponse) => unknown }
    ) => Promise<void> | void
  ): unknown;
}

export function registerIntegrityReviewQueueRoute(
  app: ReviewQueueRouteApp,
  deps: {
    get: (path: string, query?: Record<string, string>) => Promise<unknown>;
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
    const rawExp = typeof req.query.experimentId === 'string' ? req.query.experimentId.trim() : '';
    const body: IntegrityReviewQueueResponse = rawExp
      ? await resolver.resolveWithName(rawExp)
      : { queueId: null, queueName: DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME };
    res.json(body);
  });

  return resolver;
}
