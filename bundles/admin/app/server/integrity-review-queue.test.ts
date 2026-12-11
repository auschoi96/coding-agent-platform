import { describe, expect, it, vi } from 'vitest';
import {
  createReviewQueueResolver,
  DEFAULT_INTEGRITY_REVIEW_QUEUE_NAME,
  extractPreferredReviewQueue,
  extractReviewQueueIdByName,
  LEGACY_INTEGRITY_REVIEW_QUEUE_NAME,
  registerIntegrityReviewQueueRoute,
  type IntegrityReviewQueueResponse,
  type ReviewQueueRouteApp,
} from './integrity-review-queue';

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

  it('serves GET /api/cc/evals/integrity-review-queue preferring v2, falling back to legacy, and failing soft', async () => {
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

    registerIntegrityReviewQueueRoute(fakeApp, { get });
    const route = handlers.get('/api/cc/evals/integrity-review-queue');
    expect(route).toBeDefined();

    const invoke = async (query: Record<string, string>) => {
      let body: IntegrityReviewQueueResponse | null = null;
      await route!(
        { query },
        {
          json: (v) => {
            body = v;
            return v;
          },
        }
      );
      return body;
    };

    expect(await invoke({ experimentId: '9001' })).toEqual({
      queueId: 'rq-v2-42',
      queueName: 'integrity-review-v2',
    });
    expect(await invoke({ experimentId: '9003' })).toEqual({
      queueId: 'rq-legacy-only',
      queueName: 'integrity-review',
    });
    expect(await invoke({ experimentId: '9002' })).toEqual({
      queueId: null,
      queueName: 'integrity-review-v2',
    });
    expect(await invoke({})).toEqual({
      queueId: null,
      queueName: 'integrity-review-v2',
    });
  });
});
