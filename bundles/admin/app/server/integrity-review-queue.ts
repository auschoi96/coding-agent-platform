// Server-side cached lookup of the MLflow review queue ID by display name (`integrity-review`)
// for the eval experiment, powering exact per-item deep links in the integrity flags table.
//
// Important: `mlflow` is not a valid Databricks App OBO user scope (gap 70), so this route
// queries `/api/2.0/managed-evals/experiments/<experimentId>/reviewQueues` using the app's
// service principal client and fails soft (`{ queueId: null }`) whenever the queue is missing
// or the SP lacks permission, letting the UI fall back to the experiment's review-queue page.

export const DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME = 'integrity-review';
const SAFE_EXPERIMENT_ID_RE = /^\d{1,32}$/;
const SAFE_QUEUE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DEFAULT_POSITIVE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_NEGATIVE_TTL_MS = 60 * 1000;

interface CacheEntry {
  queueId: string | null;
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

export interface ReviewQueueResolver {
  resolve(experimentId: string, displayName?: string): Promise<string | null>;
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

  return {
    async resolve(experimentId: string, displayName = DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME): Promise<string | null> {
      const exp = experimentId.trim();
      const name = displayName.trim() || DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME;
      if (!SAFE_EXPERIMENT_ID_RE.test(exp)) return null;

      const key = `${exp}:${name}`;
      const hit = cache.get(key);
      if (hit && hit.expiresAt > now()) {
        return hit.queueId;
      }

      try {
        const raw = await deps.fetchQueues(exp);
        const queueId = extractReviewQueueIdByName(raw, name);
        cache.set(key, {
          queueId,
          expiresAt: now() + (queueId ? positiveTtlMs : negativeTtlMs),
        });
        return queueId;
      } catch {
        cache.set(key, {
          queueId: null,
          expiresAt: now() + negativeTtlMs,
        });
        return null;
      }
    },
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
    const queueId = rawExp ? await resolver.resolve(rawExp, DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME) : null;
    const body: IntegrityReviewQueueResponse = {
      queueId,
      queueName: DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME,
    };
    res.json(body);
  });

  return resolver;
}
