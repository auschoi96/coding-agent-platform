import { describe, expect, it, vi } from 'vitest';
import {
  createReviewQueueResolver,
  DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME,
  extractBundleExperimentIds,
  extractPreferredReviewQueue,
  extractReviewQueueIdByName,
  LEGACY_INTEGRITY_REVIEW_QUEUE_NAME,
  registerIntegrityReviewQueueRoute,
  type ReviewQueueRouteApp,
} from '@app/server/integrity-review-queue';

describe('integrity-review-queue server lookup', () => {
  it('extracts queue ID by display_name from live Databricks resource name shape and direct queue_id', () => {
    expect(DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME).toBe('integrity-review-v2');
    expect(LEGACY_INTEGRITY_REVIEW_QUEUE_NAME).toBe('integrity-review');

    const liveShape = {
      review_queues: [
        {
          name: 'experiments/9001/reviewQueues/rq-other-queue',
          display_name: 'session-review',
        },
        {
          name: 'experiments/9001/reviewQueues/rq-aaaa1111-bbbb-2222',
          display_name: DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME,
        },
      ],
    };
    expect(extractReviewQueueIdByName(liveShape)).toBe('rq-aaaa1111-bbbb-2222');

    const directShape = {
      reviewQueues: [
        {
          queueId: 'rq-direct-99',
          displayName: DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME,
        },
      ],
    };
    expect(extractReviewQueueIdByName(directShape)).toBe('rq-direct-99');

    expect(extractReviewQueueIdByName({ review_queues: [] })).toBeNull();
    expect(
      extractReviewQueueIdByName({
        review_queues: [
          { display_name: DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME, name: 'experiments/9001/reviewQueues/bad id!' },
        ],
      })
    ).toBeNull();
  });

  it('prefers integrity-review-v2 over legacy integrity-review regardless of API list order, and falls back to legacy', () => {
    const bothLegacyFirst = {
      review_queues: [
        { name: 'experiments/9001/reviewQueues/rq-legacy-1', display_name: LEGACY_INTEGRITY_REVIEW_QUEUE_NAME },
        { name: 'experiments/9001/reviewQueues/rq-v2-2', display_name: DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME },
      ],
    };
    expect(extractPreferredReviewQueue(bothLegacyFirst)).toEqual({
      queueId: 'rq-v2-2',
      queueName: 'integrity-review-v2',
    });

    const legacyOnly = {
      review_queues: [
        { name: 'experiments/9001/reviewQueues/rq-legacy-only', display_name: LEGACY_INTEGRITY_REVIEW_QUEUE_NAME },
      ],
    };
    expect(extractPreferredReviewQueue(legacyOnly)).toEqual({
      queueId: 'rq-legacy-only',
      queueName: 'integrity-review',
    });

    expect(extractPreferredReviewQueue({ review_queues: [] })).toBeNull();
  });

  it('caches positive and negative lookups with TTL and fails soft on API errors', async () => {
    let clock = 1_000_000;
    const fetchQueues = vi
      .fn()
      .mockResolvedValueOnce({
        review_queues: [{ name: 'experiments/9001/reviewQueues/rq-cached-1', display_name: 'integrity-review-v2' }],
      })
      .mockRejectedValueOnce(new Error('403 PERMISSION_DENIED'))
      .mockResolvedValueOnce({
        review_queues: [{ name: 'experiments/9001/reviewQueues/rq-recovered-2', display_name: 'integrity-review' }],
      });

    const resolver = createReviewQueueResolver({
      fetchQueues,
      now: () => clock,
      positiveTtlMs: 300_000,
      negativeTtlMs: 60_000,
    });

    // Rejects invalid experiment IDs without calling the API.
    expect(await resolver.resolve('not-an-id')).toBeNull();
    expect(fetchQueues).toHaveBeenCalledTimes(0);

    // Positive cache hit within TTL (v2 queue).
    expect(await resolver.resolveWithName('9001')).toEqual({
      queueId: 'rq-cached-1',
      queueName: 'integrity-review-v2',
    });
    expect(await resolver.resolve('9001')).toBe('rq-cached-1');
    expect(fetchQueues).toHaveBeenCalledTimes(1);

    // After positive TTL expires, API error fails soft and caches null for negative TTL.
    clock += 300_001;
    expect(await resolver.resolve('9001')).toBeNull();
    expect(await resolver.resolve('9001')).toBeNull();
    expect(fetchQueues).toHaveBeenCalledTimes(2);

    // After negative TTL expires, re-fetches and falls back cleanly to legacy integrity-review.
    clock += 60_001;
    expect(await resolver.resolveWithName('9001')).toEqual({
      queueId: 'rq-recovered-2',
      queueName: 'integrity-review',
    });
    expect(fetchQueues).toHaveBeenCalledTimes(3);
  });

  it('serves GET /api/cc/evals/integrity-review-queue preferring v2, falling back to legacy, and failing soft for kit experiments', async () => {
    type Handler = Parameters<ReviewQueueRouteApp['get']>[1];
    const handlers = new Map<string, Handler>();
    const fakeApp: ReviewQueueRouteApp = {
      get: (path, handler) => {
        handlers.set(path, handler);
      },
    };

    const get = vi.fn().mockImplementation((path: string) => {
      if (path === '/api/2.0/managed-evals/experiments/9001/reviewQueues') {
        return Promise.resolve({
          review_queues: [
            { name: 'experiments/9001/reviewQueues/rq-legacy-1', display_name: 'integrity-review' },
            { name: 'experiments/9001/reviewQueues/rq-v2-42', display_name: 'integrity-review-v2' },
          ],
        });
      }
      if (path === '/api/2.0/managed-evals/experiments/9003/reviewQueues') {
        return Promise.resolve({
          review_queues: [{ name: 'experiments/9003/reviewQueues/rq-legacy-only', display_name: 'integrity-review' }],
        });
      }
      return Promise.reject(new Error('403 forbidden'));
    });

    const asUserSpy = vi.fn();
    const asUser = <T>(req: unknown, fn: () => Promise<T>): Promise<T> => {
      asUserSpy(req);
      return fn();
    };
    registerIntegrityReviewQueueRoute(fakeApp, {
      asUser,
      get,
      resolveAllowedExperimentIds: () => Promise.resolve(['9001', '9002', '9003']),
    });
    const route = handlers.get('/api/cc/evals/integrity-review-queue');
    expect(route).toBeDefined();

    const invoke = async (query: Record<string, string>) => {
      let statusCode = 200;
      let body: unknown = null;
      await route!(
        { query },
        {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(v: unknown) {
            body = v;
            return v;
          },
        }
      );
      return { statusCode, body };
    };

    expect(await invoke({ experimentId: '9001' })).toEqual({
      statusCode: 200,
      body: { queueId: 'rq-v2-42', queueName: 'integrity-review-v2' },
    });
    expect(await invoke({ experimentId: '9003' })).toEqual({
      statusCode: 200,
      body: { queueId: 'rq-legacy-only', queueName: 'integrity-review' },
    });
    expect(await invoke({ experimentId: '9002' })).toEqual({
      statusCode: 200,
      body: { queueId: null, queueName: 'integrity-review-v2' },
    });
    expect(await invoke({})).toEqual({
      statusCode: 200,
      body: { queueId: null, queueName: 'integrity-review-v2' },
    });
    expect(asUserSpy).toHaveBeenCalledTimes(4);
  });

  it('S1-3: refuses foreign experimentId with 403 and never invokes SP get', async () => {
    type Handler = Parameters<ReviewQueueRouteApp['get']>[1];
    const handlers = new Map<string, Handler>();
    const fakeApp: ReviewQueueRouteApp = {
      get: (path, handler) => {
        handlers.set(path, handler);
      },
    };

    const get = vi.fn().mockResolvedValue({
      review_queues: [
        { name: 'experiments/999999/reviewQueues/rq-foreign-secret', display_name: 'integrity-review-v2' },
      ],
    });
    const asUserSpy = vi.fn();
    const asUser = <T>(req: unknown, fn: () => Promise<T>): Promise<T> => {
      asUserSpy(req);
      return fn();
    };
    const resolveAllowedExperimentIds = vi.fn(() => Promise.resolve(['9001']));

    registerIntegrityReviewQueueRoute(fakeApp, { asUser, get, resolveAllowedExperimentIds });

    const route = handlers.get('/api/cc/evals/integrity-review-queue');
    expect(route).toBeDefined();

    let statusCode = 200;
    let body: unknown = null;
    await route!(
      { query: { experimentId: '999999' } },
      {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(v: unknown) {
          body = v;
          return v;
        },
      }
    );

    expect(asUserSpy).toHaveBeenCalledTimes(1);
    expect(resolveAllowedExperimentIds).toHaveBeenCalledTimes(1);
    expect(statusCode).toBe(403);
    expect(get).not.toHaveBeenCalled();
    expect((body as { error?: string }).error).toMatch(/not part of this kit/i);
  });

  it('S1-3: fails closed when asUser OBO gate rejects and never invokes SP get', async () => {
    type Handler = Parameters<ReviewQueueRouteApp['get']>[1];
    const handlers = new Map<string, Handler>();
    const fakeApp: ReviewQueueRouteApp = {
      get: (path, handler) => {
        handlers.set(path, handler);
      },
    };

    const get = vi.fn();
    const asUser = vi.fn(() => Promise.reject(Object.assign(new Error('401 unauthenticated'), { status: 401 })));
    const resolveAllowedExperimentIds = vi.fn(() => Promise.resolve(['9001']));

    registerIntegrityReviewQueueRoute(fakeApp, { asUser, get, resolveAllowedExperimentIds });
    const route = handlers.get('/api/cc/evals/integrity-review-queue');

    let statusCode = 200;
    let body: unknown = null;
    await route!(
      { query: { experimentId: '9001' } },
      {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(v: unknown) {
          body = v;
          return v;
        },
      }
    );

    expect(statusCode).toBe(401);
    expect(resolveAllowedExperimentIds).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect((body as { error?: string }).error).toContain('401');
  });

  it('S1-3: bounds resolver cache size with LRU eviction', async () => {
    let clock = 1_000_000;
    const fetchQueues = vi.fn((expId: string) =>
      Promise.resolve({
        review_queues: [{ name: `experiments/${expId}/reviewQueues/rq-${expId}`, display_name: 'integrity-review-v2' }],
      })
    );

    const resolver = createReviewQueueResolver({
      fetchQueues,
      now: () => clock,
      positiveTtlMs: 300_000,
      maxEntries: 2,
    });

    expect(await resolver.resolve('1001')).toBe('rq-1001');
    expect(await resolver.resolve('1002')).toBe('rq-1002');
    expect(fetchQueues).toHaveBeenCalledTimes(2);

    // Touch 1001 so 1002 becomes least-recently used.
    expect(await resolver.resolve('1001')).toBe('rq-1001');
    expect(fetchQueues).toHaveBeenCalledTimes(2);

    // Insert 1003 -> evicts 1002, retains 1001 and 1003.
    expect(await resolver.resolve('1003')).toBe('rq-1003');
    expect(fetchQueues).toHaveBeenCalledTimes(3);

    expect(await resolver.resolve('1001')).toBe('rq-1001');
    expect(fetchQueues).toHaveBeenCalledTimes(3);

    // 1002 was evicted so it must re-fetch.
    expect(await resolver.resolve('1002')).toBe('rq-1002');
    expect(fetchQueues).toHaveBeenCalledTimes(4);
    clock += 1;
  });

  it('extractBundleExperimentIds extracts only validated experiments.* IDs from deployed, non-errored bundles', () => {
    expect(
      extractBundleExperimentIds({
        deployed: true,
        error: null,
        ids: {
          'experiments.cap_evals': ' 9001 ',
          'experiments.extra': '9002',
          'experiments.bad': 'not-numeric',
          'jobs.cap_evals': '5555',
        },
      })
    ).toEqual(['9001', '9002']);

    expect(
      extractBundleExperimentIds({
        deployed: false,
        error: null,
        ids: { 'experiments.cap_evals': '9001' },
      })
    ).toEqual([]);

    expect(
      extractBundleExperimentIds({
        deployed: true,
        error: 'PERMISSION_DENIED',
        ids: { 'experiments.cap_evals': '9001' },
      })
    ).toEqual([]);

    expect(extractBundleExperimentIds(null)).toEqual([]);
  });
});
