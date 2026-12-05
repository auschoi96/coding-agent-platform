import type { Application, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import {
  BLIND_CHANGE_ALLOWED_KEYS,
  BLIND_FILE_ALLOWED_KEYS,
  BLIND_ITEM_ALLOWED_KEYS,
  DEFAULT_REVIEW_QUEUE,
  FORBIDDEN_BLIND_KEYS,
  type BlindReviewItem,
  type ReviewSittingResponse,
} from '../shared/review-types';
import {
  InMemoryReviewStore,
  computeGraderAgreement,
  computeSittingEstimate,
  drawBalancedSitting,
  registerReviewRoutes,
  scrubPatch,
  type InternalReviewItem,
  type ReviewQueueConfig,
} from './review';

type RouteHandler = (req: Request, res: Response) => unknown;

function createMockApp(store: InMemoryReviewStore, nowMs?: number) {
  const routes = new Map<string, RouteHandler>();
  const mockApp: Pick<Application, 'get' | 'post'> = {
    get: ((routePath: string, handler: RouteHandler) => {
      routes.set(`GET ${routePath}`, handler);
      return mockApp;
    }) as Application['get'],
    post: ((routePath: string, handler: RouteHandler) => {
      routes.set(`POST ${routePath}`, handler);
      return mockApp;
    }) as Application['post'],
  };

  registerReviewRoutes(mockApp as Application, undefined, {
    store,
    ...(nowMs !== undefined ? { now: () => nowMs } : {}),
    random: () => 0.42,
  });

  async function invoke(
    method: 'GET' | 'POST',
    urlPath: string,
    opts: { email?: string; body?: unknown } = {}
  ): Promise<{ status: number; json: unknown }> {
    const parsed = new URL(urlPath, 'http://localhost');
    const handler = routes.get(`${method} ${parsed.pathname}`);
    if (!handler) throw new Error(`No route registered for ${method} ${parsed.pathname}`);
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const req = {
      query,
      body: opts.body,
      header: (name: string) => (name.toLowerCase() === 'x-forwarded-email' ? opts.email : undefined),
    } as Request;
    let statusCode = 200;
    let payload: unknown = undefined;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: unknown) {
        payload = body;
        return this;
      },
    } as Response;
    await handler(req, res);
    return { status: statusCode, json: payload };
  }

  return { invoke };
}

function makeQueue(overrides: Partial<ReviewQueueConfig> = {}): ReviewQueueConfig {
  return {
    queue: DEFAULT_REVIEW_QUEUE,
    suiteLabel: 'own work',
    questionId: 'faithfulness_verdict',
    questionText: 'Does this change do what was asked, to your standard?',
    reviewers: ['alice@example.com', 'bob@example.com', 'carol@example.com'],
    adminContact: 'platform-admins@example.com',
    weeklyDone: 7,
    weeklyTarget: 30,
    needsMoreAnswers: 14,
    nextSampleNote: 'The next sample arrives after the next measurement.',
    measuredSecondsHistory: [],
    ...overrides,
  };
}

function makeItem(overrides: Partial<InternalReviewItem> = {}): InternalReviewItem {
  return {
    itemId: 'item-clean-1',
    queue: DEFAULT_REVIEW_QUEUE,
    repo: 'sample-repo',
    request: 'Add retry with backoff to the uploader.',
    queuedAt: '2026-12-04T00:00:00Z',
    status: 'PENDING',
    cell: 'cand_pass',
    graderPassed: true,
    expectations: {
      faithfulness_review_meta: {
        unsure_history: [],
        second_review_status: 'none',
        skip_history: [],
      },
    },
    files: [
      {
        path: 'src/uploader.py',
        status: 'M',
        added: 4,
        removed: 1,
        sizeBytes: 512,
        patch: '@@ -1,2 +1,5 @@\n-return send()\n+for i in range(5):\n+    return send()',
      },
    ],
    ...overrides,
  };
}

function collectKeysAndStrings(value: unknown, keys: string[], strings: string[]): void {
  if (typeof value === 'string') {
    strings.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const el of value) collectKeysAndStrings(el, keys, strings);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      keys.push(k);
      collectKeysAndStrings(v, keys, strings);
    }
  }
}

describe('server/review (§5 blindness, §6 contract, Unsure/Skip/Expiry)', () => {
  it('§5 MUST: enforces server-side blindness by allowlist — zero forbidden keys or leaked setup/grader/judge/slug/agent values', async () => {
    const poisonedItem: InternalReviewItem = makeItem({
      itemId: 'cand-trial-secret-42',
      repo: 'sample-repo',
      request: 'Fix pagination off-by-one bug.',
      setup: 'candidate-opus-4',
      arm: 'candidate',
      candidate: 'claude-opus-4-6',
      current: 'claude-sonnet-4-5',
      model: 'system.ai.claude-opus-4-6',
      harness: 'claude-code',
      runId: 'job-999888777',
      run_id: 'job-999888777',
      trialId: 'trial-abc-123',
      trial_id: 'trial-abc-123',
      taskName: 'fix-failing-pagination',
      task_name: 'fix-failing-pagination',
      taskSlug: 'fix-failing-pagination-slug',
      task_slug: 'fix-failing-pagination-slug',
      reward: 1,
      grader: 'deterministic-pytest',
      verdict: 'improved',
      cell: 'cand_pass',
      judgeAnswer: 'yes',
      judge_verdict: 'disagreed',
      previousAnswers: [{ by: 'human:other@example.com', value: 'unsure' }],
      agentMessage: 'All tests pass! I fixed pagination completely.',
      commitMessage: 'Fix pagination via candidate arm',
      files: [
        {
          path: 'src/page.py',
          status: 'M',
          added: 4,
          removed: 1,
          sizeBytes: 420,
          patch: [
            '@@ -1,2 +1,5 @@',
            '-return items[start:end - 1]',
            '+return items[start:end]',
            '+Co-authored-by: Claude <noreply@anthropic.com>',
            '+# Generated with Codex CLI',
            '+TOKEN = "dapi1234567890abcdef1234"',
          ].join('\n'),
        },
      ],
    });

    const store = new InMemoryReviewStore({
      queues: [makeQueue()],
      items: [poisonedItem],
    });
    const srv = createMockApp(store, Date.parse('2026-12-05T06:00:00Z'));

    const res = await srv.invoke('GET', `/api/cc/review/sitting?queue=${DEFAULT_REVIEW_QUEUE}&size=5`, {
      email: 'alice@example.com',
    });
    expect(res.status).toBe(200);
    const body = res.json as ReviewSittingResponse;

    expect(body.sittingId).toMatch(/^sit_/);
    expect(body.items).toHaveLength(1);
    const item: BlindReviewItem = body.items[0];

    expect(Object.keys(item).every((k) => (BLIND_ITEM_ALLOWED_KEYS as readonly string[]).includes(k))).toBe(true);
    expect(Object.keys(item.change).every((k) => (BLIND_CHANGE_ALLOWED_KEYS as readonly string[]).includes(k))).toBe(
      true
    );
    expect(
      Object.keys(item.change.files[0]).every((k) => (BLIND_FILE_ALLOWED_KEYS as readonly string[]).includes(k))
    ).toBe(true);

    const keys: string[] = [];
    const strings: string[] = [];
    collectKeysAndStrings(body, keys, strings);

    for (const k of keys) {
      expect(FORBIDDEN_BLIND_KEYS.has(k), `Forbidden key leaked: ${k}`).toBe(false);
    }

    const joined = strings.join('\n');
    expect(item.itemId).not.toContain('cand-');
    expect(joined).not.toContain('cand-trial-secret-42');
    expect(joined).not.toContain('candidate-opus-4');
    expect(joined).not.toContain('claude-opus-4-6');
    expect(joined).not.toContain('job-999888777');
    expect(joined).not.toContain('fix-failing-pagination');
    expect(joined).not.toContain('All tests pass!');
    expect(joined).not.toContain('Co-authored-by:');
    expect(joined).not.toContain('Generated with Codex');
    expect(joined).not.toContain('dapi1234567890abcdef1234');
    expect(joined).toContain('[agent signature removed]');
    expect(joined).toContain('[redacted]');
    expect(item.change.scrubbedLines).toBe(2);
  });

  it('scrubPatch replaces self-identifying agent lines and secrets cleanly', () => {
    const res = scrubPatch(
      '+// Written by Claude Sonnet\n+const key = "ghp_1234567890abcdef123456";\n+const ok = true;'
    );
    expect(res.scrubbedLines).toBe(1);
    expect(res.patch).toContain('+[agent signature removed]');
    expect(res.patch).toContain('[redacted]');
    expect(res.patch).not.toContain('ghp_1234567890abcdef123456');
    expect(res.patch).toContain('+const ok = true;');
  });

  it('§4.1 & contract §3: Unsure offers once to a second reviewer, marks request_unclear on 2nd Unsure, resolves on 2nd Yes/No, and enforces 409 conflicts', async () => {
    const store = new InMemoryReviewStore({
      queues: [makeQueue()],
      items: [makeItem({ itemId: 'item-u1' }), makeItem({ itemId: 'item-u2' })],
    });
    const srv = createMockApp(store, Date.parse('2026-12-05T06:00:00Z'));

    // 1. Alice answers Unsure on item-u1 (stamps human:alice@example.com server-side)
    const r1 = await srv.invoke('POST', '/api/cc/review/answer', {
      email: 'alice@example.com',
      body: {
        sittingId: 'sit_alice_1',
        itemId: 'item-u1',
        value: 'unsure',
        note: 'Ambiguous retry limit',
        secondsOnItem: 95,
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.json).toEqual({ saved: true });

    const u1AfterAlice = await store.getItem(DEFAULT_REVIEW_QUEUE, 'item-u1');
    expect(u1AfterAlice?.status).toBe('PENDING');
    expect(u1AfterAlice?.expectations.faithfulness_verdict?.answered_by).toBe('human:alice@example.com');
    expect(u1AfterAlice?.expectations.faithfulness_review_meta.second_review_status).toBe('awaiting_second_reviewer');
    expect(u1AfterAlice?.expectations.faithfulness_review_meta.unsure_history).toHaveLength(1);

    // Alice should NOT get item-u1 again; Bob SHOULD get it blindly
    const aliceSit = (await srv.invoke('GET', '/api/cc/review/sitting', { email: 'alice@example.com' }))
      .json as ReviewSittingResponse;
    expect(aliceSit.items.map((i) => i.itemId)).toEqual(['item-u2']);

    const bobSit = (await srv.invoke('GET', '/api/cc/review/sitting', { email: 'bob@example.com' }))
      .json as ReviewSittingResponse;
    expect(bobSit.items.map((i) => i.itemId).sort()).toEqual(['item-u1', 'item-u2']);
    expect(JSON.stringify(bobSit)).not.toContain('Ambiguous retry limit');

    // Alice answering item-u1 again from a DIFFERENT sittingId -> 409 already_answered
    const aliceDup = await srv.invoke('POST', '/api/cc/review/answer', {
      email: 'alice@example.com',
      body: { sittingId: 'sit_alice_2', itemId: 'item-u1', value: 'yes', secondsOnItem: 10 },
    });
    expect(aliceDup.status).toBe(409);
    expect(aliceDup.json).toEqual({ reason: 'already_answered' });

    // 2. Bob also answers Unsure on item-u1 -> request_unclear & COMPLETE
    const r2 = await srv.invoke('POST', '/api/cc/review/answer', {
      email: 'bob@example.com',
      body: { sittingId: 'sit_bob_1', itemId: 'item-u1', value: 'unsure', secondsOnItem: 110 },
    });
    expect(r2.status).toBe(200);
    const u1AfterBob = await store.getItem(DEFAULT_REVIEW_QUEUE, 'item-u1');
    expect(u1AfterBob?.status).toBe('COMPLETE');
    expect(u1AfterBob?.expectations.faithfulness_verdict?.value).toBe('unsure');
    expect(u1AfterBob?.expectations.faithfulness_review_meta.second_review_status).toBe('request_unclear');
    expect(u1AfterBob?.expectations.faithfulness_review_meta.unsure_history).toHaveLength(2);

    const carolSit = (await srv.invoke('GET', '/api/cc/review/sitting', { email: 'carol@example.com' }))
      .json as ReviewSittingResponse;
    expect(carolSit.items.map((i) => i.itemId)).toEqual(['item-u2']);

    // 3. On item-u2: Alice answers unsure, then Bob answers yes -> resolved_by_second_reviewer & COMPLETE
    await srv.invoke('POST', '/api/cc/review/answer', {
      email: 'alice@example.com',
      body: { sittingId: 'sit_alice_1', itemId: 'item-u2', value: 'unsure', secondsOnItem: 60 },
    });
    const rBobYes = await srv.invoke('POST', '/api/cc/review/answer', {
      email: 'bob@example.com',
      body: { sittingId: 'sit_bob_1', itemId: 'item-u2', value: 'yes', secondsOnItem: 75 },
    });
    expect(rBobYes.status).toBe(200);
    const u2AfterBob = await store.getItem(DEFAULT_REVIEW_QUEUE, 'item-u2');
    expect(u2AfterBob?.status).toBe('COMPLETE');
    expect(u2AfterBob?.expectations.faithfulness_verdict?.value).toBe('yes');
    expect(u2AfterBob?.expectations.faithfulness_verdict?.answered_by).toBe('human:bob@example.com');
    expect(u2AfterBob?.expectations.faithfulness_review_meta.second_review_status).toBe('resolved_by_second_reviewer');
    expect(u2AfterBob?.expectations.faithfulness_review_meta.unsure_history).toHaveLength(1);

    // Same-sitting edit by Bob (← Back) succeeds; Carol gets 409
    const rBobEdit = await srv.invoke('POST', '/api/cc/review/answer', {
      email: 'bob@example.com',
      body: { sittingId: 'sit_bob_1', itemId: 'item-u2', value: 'no', secondsOnItem: 80 },
    });
    expect(rBobEdit.status).toBe(200);
    expect((await store.getItem(DEFAULT_REVIEW_QUEUE, 'item-u2'))?.expectations.faithfulness_verdict?.value).toBe('no');

    const rCarolConflict = await srv.invoke('POST', '/api/cc/review/answer', {
      email: 'carol@example.com',
      body: { sittingId: 'sit_carol_1', itemId: 'item-u2', value: 'yes', secondsOnItem: 40 },
    });
    expect(rCarolConflict.status).toBe(409);
    expect(rCarolConflict.json).toEqual({ reason: 'already_answered' });
  });

  it('§4.2 & contract §4: skip keeps item PENDING without counting as Unsure; expired items (>7d) are omitted; non-reviewers get structured 403', async () => {
    const nowMs = Date.parse('2026-12-05T06:00:00Z');
    const store = new InMemoryReviewStore({
      queues: [makeQueue()],
      items: [
        makeItem({ itemId: 'item-fresh', queuedAt: '2026-12-03T00:00:00Z' }),
        makeItem({ itemId: 'item-expired', queuedAt: '2026-11-20T00:00:00Z' }),
      ],
    });
    const srv = createMockApp(store, nowMs);

    const unauth = await srv.invoke('GET', '/api/cc/review/sitting', { email: 'outsider@example.com' });
    expect(unauth.status).toBe(403);
    expect(unauth.json).toEqual({ reason: 'not_reviewer', ask: 'platform-admins@example.com' });

    const sit = (await srv.invoke('GET', '/api/cc/review/sitting', { email: 'alice@example.com' }))
      .json as ReviewSittingResponse;
    expect(sit.items.map((i) => i.itemId)).toEqual(['item-fresh']);

    const skipRes = await srv.invoke('POST', '/api/cc/review/skip', {
      email: 'alice@example.com',
      body: { sittingId: sit.sittingId, itemId: 'item-fresh', reason: 'too_large' },
    });
    expect(skipRes.status).toBe(200);
    expect(skipRes.json).toEqual({ skipped: true });
    const afterSkip = await store.getItem(DEFAULT_REVIEW_QUEUE, 'item-fresh');
    expect(afterSkip?.status).toBe('PENDING');
    expect(afterSkip?.expectations.faithfulness_verdict).toBeUndefined();
    expect(afterSkip?.expectations.faithfulness_review_meta.skip_history).toHaveLength(1);
    expect(afterSkip?.expectations.faithfulness_review_meta.skip_history[0]?.reason).toBe('too_large');
  });

  it('R5/R6 time estimates, balanced 4-cell sitting draw, and §4.1 grader agreement math (Unsure excluded + >20% caution)', () => {
    expect(computeSittingEstimate(5, [60, 70, 80])).toEqual({ estimateMinutes: 15, estimateBasis: 'seeded' });
    expect(
      computeSittingEstimate(
        5,
        Array.from({ length: 20 }, () => 90)
      )
    ).toEqual({
      estimateMinutes: 10,
      estimateBasis: 'measured',
    });
    expect(computeSittingEstimate(0, [])).toEqual({ estimateMinutes: null, estimateBasis: 'seeded' });

    const pool = [
      makeItem({ itemId: 'c1', cell: 'cand_pass' }),
      makeItem({ itemId: 'c2', cell: 'cand_pass' }),
      makeItem({ itemId: 'c3', cell: 'cand_fail' }),
      makeItem({ itemId: 'c4', cell: 'curr_pass' }),
      makeItem({ itemId: 'c5', cell: 'curr_fail' }),
    ];
    const drawn = drawBalancedSitting(pool, 4, () => 0.1);
    expect(new Set(drawn.map((i) => i.cell)).size).toBe(4);

    const agreeItems = [
      ...Array.from({ length: 21 }, () => ({
        graderPassed: true,
        expectations: {
          faithfulness_verdict: {
            value: 'yes' as const,
            answered_by: 'human:a@example.com',
            answered_at: '2026-12-05T00:00:00Z',
            seconds_on_item: 60,
            sitting_id: 'sit_1',
          },
          faithfulness_review_meta: {
            unsure_history: [],
            second_review_status: 'none' as const,
            skip_history: [],
          },
        },
      })),
      ...Array.from({ length: 9 }, () => ({
        graderPassed: true,
        expectations: {
          faithfulness_verdict: {
            value: 'unsure' as const,
            answered_by: 'human:a@example.com',
            answered_at: '2026-12-05T00:00:00Z',
            seconds_on_item: 60,
            sitting_id: 'sit_1',
          },
          faithfulness_review_meta: {
            unsure_history: [
              {
                answered_by: 'human:a@example.com',
                answered_at: '2026-12-05T00:00:00Z',
                seconds_on_item: 60,
                sitting_id: 'sit_1',
              },
            ],
            second_review_status: 'awaiting_second_reviewer' as const,
            skip_history: [],
          },
        },
      })),
    ];
    const summary = computeGraderAgreement(agreeItems);
    expect(summary.agreed).toBe(21);
    expect(summary.judged).toBe(21);
    expect(summary.unsure).toBe(9);
    expect(summary.displayLine).toBe('21 of 21 agreed; 9 unsure');
    expect(summary.unsureCaution).toBe('Reviewers were unsure on 9 of 30: the requests may be too vague to judge');
  });
});
