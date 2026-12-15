import { describe, expect, it } from 'vitest';
import {
  OboSqlReviewStore,
  faithfulnessMetaFilePath,
  type ReviewItemMetaFileReader,
  type ReviewSqlRunner,
} from '@app/server/review/adapter';
import { InMemoryReviewStore } from './in-memory-store';
import {
  isItemEligibleForViewer,
  reduceItemHumanState,
  type InternalReviewItem,
  type ReviewStore,
} from '@app/server/review/store-types';

interface ContractHarness {
  store: ReviewStore;
  setViewer(email: string): void;
  setPermissionDenied(denied: boolean): void;
  getRecordedEvents(
    sampleKey: string
  ): Promise<Array<{ eventKind: string; level: string | null; answeredBy: string; secondReviewStatus: string | null }>>;
}

const FIXED_NOW = Date.parse('2026-12-05T09:00:00Z');

function sampleItems(): InternalReviewItem[] {
  return [
    {
      itemId: 'sample_key_001',
      queue: 'faithfulness-review',
      repo: 'sample-repo',
      request: 'Add retry with backoff to uploader',
      files: [
        {
          path: 'src/uploader.py',
          status: 'M',
          added: 5,
          removed: 1,
          patch: '@@ -1,2 +1,6 @@\n def upload():\n+  for _ in range(5):\n+    pass',
        },
      ],
      queuedAt: '2026-12-04T09:00:00Z',
      cell: 'cand_pass',
      graderPassed: true,
      events: [],
    },
    {
      itemId: 'sample_key_002',
      queue: 'faithfulness-review',
      repo: 'sample-repo',
      request: 'Fix pagination off-by-one',
      files: [
        {
          path: 'src/page.py',
          status: 'M',
          added: 2,
          removed: 2,
          patch: '@@ -1,2 +1,2 @@\n-return n\n+return n + 1',
        },
      ],
      queuedAt: '2026-12-04T09:00:00Z',
      cell: 'curr_fail',
      graderPassed: false,
      events: [],
    },
    {
      itemId: 'sample_key_expired',
      queue: 'faithfulness-review',
      repo: 'sample-repo',
      request: 'Expired item older than 7 days',
      files: [
        {
          path: 'src/old.py',
          status: 'M',
          added: 1,
          removed: 0,
          patch: '@@ -1,1 +1,2 @@\n+# old',
        },
      ],
      queuedAt: '2026-11-20T09:00:00Z',
      cell: 'cand_fail',
      graderPassed: false,
      events: [],
    },
  ];
}

function createInMemoryHarness(): ContractHarness {
  let denied = false;
  const store = new InMemoryReviewStore(
    [
      {
        queue: 'faithfulness-review',
        reviewers: ['alice@example.invalid', 'bob@example.invalid'],
        adminContact: 'admin@example.invalid',
        items: sampleItems(),
      },
    ],
    { viewerEmail: 'alice@example.invalid', now: () => FIXED_NOW }
  );

  return {
    store,
    setViewer(email: string) {
      denied = false;
      store.setViewerEmail(email);
    },
    setPermissionDenied(flag: boolean) {
      denied = flag;
      store.setViewerEmail(denied ? 'outsider@example.invalid' : 'alice@example.invalid');
    },
    getRecordedEvents(sampleKey: string) {
      const item = store.getItemsForTest('faithfulness-review').find((i) => i.itemId === sampleKey);
      return Promise.resolve(
        (item?.events ?? []).map((e) => ({
          eventKind: e.eventKind,
          level: e.level,
          answeredBy: e.answeredBy,
          secondReviewStatus: e.secondReviewStatus,
        }))
      );
    },
  };
}

function createOboSqlHarness(): ContractHarness {
  let viewer = 'alice@example.invalid';
  let permissionDenied = false;
  let clock = FIXED_NOW;
  const reviewRows = sampleItems().map((item) => ({
    dataset_record_id: `rec_${item.itemId}`,
    sample_key: item.itemId,
    inputs: JSON.stringify({
      sample_key: item.itemId,
      queue: item.queue,
      repo: item.repo,
      instruction: item.request,
      diff: `--- a/${item.files[0].path}\n+++ b/${item.files[0].path}\n${item.files[0].patch}\n`,
      changed_files: [{ status: item.files[0].status, path: item.files[0].path }],
      queued_at: item.queuedAt,
    }),
    expectations: '{}',
    last_updated_by: 'cap-eval',
    last_update_time: item.queuedAt,
  }));

  const answerTable: Array<(string | null)[]> = [];
  const executedStatements: string[] = [];

  const runSql: ReviewSqlRunner = (statement, params = {}) => {
    executedStatements.push(statement);
    if (statement.includes('is_account_group_member')) {
      expect(params.group).toBe('cap-reviewers-123456-kit');
      return Promise.resolve([[viewer, 'true']]);
    }
    if (permissionDenied) {
      const err = new Error('PERMISSION_DENIED: User does not have SELECT/MODIFY on cap_evals.faithfulness_answers');
      (err as Error & { errorCode?: string }).errorCode = 'PERMISSION_DENIED';
      return Promise.reject(err);
    }
    if (statement.includes('FROM prod_cat.cap_evals.faithfulness_review')) {
      // M17 12:22Z defect guard: MLflow eval dataset tables use `last_update_time` (never `last_updated_time`).
      expect(statement).toContain('last_update_time');
      expect(statement).not.toContain('last_updated_time');
      if (params.sample_key) {
        const hit = reviewRows.find((r) => r.sample_key === params.sample_key);
        return Promise.resolve(hit ? [[hit.expectations, hit.last_updated_by, hit.last_update_time]] : []);
      }
      return Promise.resolve(
        reviewRows.map((r) => [r.dataset_record_id, r.inputs, r.expectations, r.last_updated_by, r.last_update_time])
      );
    }
    if (statement.includes('FROM prod_cat.cap_evals.faithfulness_answers')) {
      if (params.sample_key) {
        return Promise.resolve(answerTable.filter((r) => r[1] === params.sample_key));
      }
      if (params.queue) {
        return Promise.resolve(answerTable.filter((r) => r[2] === params.queue));
      }
      return Promise.resolve([...answerTable]);
    }
    if (statement.startsWith('INSERT INTO prod_cat.cap_evals.faithfulness_answers')) {
      // Pin Contract v3 §6C SQL invariants: answered_by & answered_at stamped by SQL, never client JSON.
      expect(statement).toContain("concat('human:', current_user())");
      expect(statement).toContain('current_timestamp()');
      expect(params).not.toHaveProperty('answered_by');
      expect(params).not.toHaveProperty('answered_at');

      clock += 1000;
      const isSkip = statement.includes("'skip'");
      answerTable.push([
        params.answer_id ?? '',
        params.sample_key ?? '',
        params.queue ?? '',
        params.sitting_id ?? '',
        isSkip ? 'skip' : 'answer',
        isSkip ? null : (params.level ?? null),
        isSkip ? null : params.reasons_json ? params.reasons_json : null,
        isSkip ? null : params.note ? params.note : null,
        isSkip ? null : (params.seconds_on_item ?? null),
        isSkip ? (params.skip_reason ?? null) : null,
        isSkip ? null : (params.second_review_status ?? null),
        `human:${viewer}`,
        new Date(clock).toISOString(),
      ]);
      return Promise.resolve([]);
    }
    return Promise.reject(new Error(`Unexpected SQL statement in contract test: ${statement}`));
  };

  const spReadMetaFile: ReviewItemMetaFileReader = (apiPath) => {
    for (const item of sampleItems()) {
      if (apiPath === faithfulnessMetaFilePath('prod_cat', item.itemId)) {
        return Promise.resolve({
          kind: 'ok',
          text: JSON.stringify({
            schema_version: 1,
            sample_key: item.itemId,
            cell: item.cell ?? 'cand_pass',
            scrub_terms: ['coding_opus'],
            created_at: item.queuedAt,
          }),
        });
      }
    }
    return Promise.resolve({ kind: 'not_found' });
  };

  const store = new OboSqlReviewStore({
    catalog: 'prod_cat',
    warehouse: 'wh_evals_001',
    reviewersGroup: 'cap-reviewers-123456-kit',
    adminContact: 'admin@example.invalid',
    runSql,
    spReadMetaFile,
    now: () => FIXED_NOW,
  });

  return {
    store,
    setViewer(email: string) {
      viewer = email;
      permissionDenied = false;
    },
    setPermissionDenied(flag: boolean) {
      permissionDenied = flag;
    },
    getRecordedEvents(sampleKey: string) {
      return Promise.resolve(
        answerTable
          .filter((r) => r[1] === sampleKey)
          .map((r) => ({
            eventKind: r[4] ?? '',
            level: r[5],
            answeredBy: r[11] ?? '',
            secondReviewStatus: r[10],
          }))
      );
    },
  };
}

function runReviewStoreContractSuite(name: string, factory: () => ContractHarness) {
  describe(`ReviewStore contract (S6): ${name}`, () => {
    it('excludes 7-day expired items, stamps human:<user>, enforces 409 conflicts, and allows same-sitting Back edit + lost-response retry', async () => {
      const h = factory();
      const snap = await h.store.loadQueueSnapshot('faithfulness-review');
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;

      // Expired item is excluded by eligibility check
      const eligibleIds = snap.data.items
        .filter((i) => isItemEligibleForViewer(i, snap.data.viewerAnsweredBy, FIXED_NOW))
        .map((i) => i.itemId);
      expect(eligibleIds).toContain('sample_key_001');
      expect(eligibleIds).not.toContain('sample_key_expired');

      // Alice answers sample_key_001 with small_fixes + reasons
      const firstSave = await h.store.saveAnswer({
        sittingId: 'sit_alice_1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'small_fixes',
        reasons: ['ignores_standards'],
        note: 'rename helper',
        secondsOnItem: 42,
      });
      expect(firstSave).toEqual({ ok: true, secondReviewStatus: 'none' });

      // Same-sitting Back edit OR retry after lost response by Alice under sit_alice_1 succeeds
      const retryOrEdit = await h.store.saveAnswer({
        sittingId: 'sit_alice_1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'rework',
        reasons: ['wrong_behavior', 'incomplete'],
        note: 'misses error path',
        secondsOnItem: 55,
      });
      expect(retryOrEdit).toEqual({ ok: true, secondReviewStatus: 'none' });

      // Different sittingId by Alice returns already_answered (409)
      const diffSitting = await h.store.saveAnswer({
        sittingId: 'sit_alice_2',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'as_is',
        reasons: [],
        note: null,
        secondsOnItem: 10,
      });
      expect(diffSitting).toEqual({ ok: false, reason: 'already_answered' });

      // Bob trying to answer an already-answered item returns already_answered (409)
      h.setViewer('bob@example.invalid');
      const bobConflict = await h.store.saveAnswer({
        sittingId: 'sit_bob_1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'as_is',
        reasons: [],
        note: null,
        secondsOnItem: 20,
      });
      expect(bobConflict).toEqual({ ok: false, reason: 'already_answered' });

      const events = await h.getRecordedEvents('sample_key_001');
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        eventKind: 'answer',
        level: 'rework',
        answeredBy: 'human:alice@example.invalid',
      });
    });

    it('implements 2nd-reviewer Unsure offer: hides from 1st reviewer, offers blindly to 2nd reviewer, resolves or marks request_unclear', async () => {
      const h = factory();

      // 1st unsure by Alice on sample_key_001
      const u1 = await h.store.saveAnswer({
        sittingId: 'sit_a1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'unsure',
        reasons: [],
        note: 'ambiguous spec',
        secondsOnItem: 30,
      });
      expect(u1).toEqual({ ok: true, secondReviewStatus: 'awaiting_second_reviewer' });

      // Hidden from Alice in subsequent sitting
      const snapAlice = await h.store.loadQueueSnapshot('faithfulness-review');
      expect(snapAlice.ok).toBe(true);
      if (snapAlice.ok) {
        const aliceEligible = snapAlice.data.items
          .filter((i) => isItemEligibleForViewer(i, snapAlice.data.viewerAnsweredBy, FIXED_NOW))
          .map((i) => i.itemId);
        expect(aliceEligible).not.toContain('sample_key_001');
      }

      // Alice under a new sittingId gets 409 on her own awaiting_second_reviewer item
      const aliceRepeat = await h.store.saveAnswer({
        sittingId: 'sit_a2',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'as_is',
        reasons: [],
        note: null,
        secondsOnItem: 12,
      });
      expect(aliceRepeat).toEqual({ ok: false, reason: 'already_answered' });

      // Offered blindly to Bob; Bob resolves with decisive level -> resolved_by_second_reviewer
      h.setViewer('bob@example.invalid');
      const snapBob = await h.store.loadQueueSnapshot('faithfulness-review');
      expect(snapBob.ok).toBe(true);
      if (snapBob.ok) {
        const bobEligible = snapBob.data.items
          .filter((i) => isItemEligibleForViewer(i, snapBob.data.viewerAnsweredBy, FIXED_NOW))
          .map((i) => i.itemId);
        expect(bobEligible).toContain('sample_key_001');
      }

      const bobResolve = await h.store.saveAnswer({
        sittingId: 'sit_b1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'as_is',
        reasons: [],
        note: null,
        secondsOnItem: 25,
      });
      expect(bobResolve).toEqual({ ok: true, secondReviewStatus: 'resolved_by_second_reviewer' });

      // Two unsures (Alice + Bob) on sample_key_002 -> request_unclear & closed (409 on further writes)
      h.setViewer('alice@example.invalid');
      const u2a = await h.store.saveAnswer({
        sittingId: 'sit_a3',
        queue: 'faithfulness-review',
        itemId: 'sample_key_002',
        value: 'unsure',
        reasons: [],
        note: null,
        secondsOnItem: 20,
      });
      expect(u2a).toEqual({ ok: true, secondReviewStatus: 'awaiting_second_reviewer' });

      h.setViewer('bob@example.invalid');
      const u2b = await h.store.saveAnswer({
        sittingId: 'sit_b2',
        queue: 'faithfulness-review',
        itemId: 'sample_key_002',
        value: 'unsure',
        reasons: [],
        note: null,
        secondsOnItem: 22,
      });
      expect(u2b).toEqual({ ok: true, secondReviewStatus: 'request_unclear' });

      // Verify state is closed and further writes under new sitting fail with 409
      const afterUnclear = await h.store.loadQueueSnapshot('faithfulness-review');
      expect(afterUnclear.ok).toBe(true);
      if (afterUnclear.ok) {
        const item2 = afterUnclear.data.items.find((i) => i.itemId === 'sample_key_002');
        expect(item2).toBeDefined();
        if (item2) {
          const st = reduceItemHumanState(item2.events);
          expect(st.secondReviewStatus).toBe('request_unclear');
          expect(st.closed).toBe(true);
        }
      }
      const afterConflict = await h.store.saveAnswer({
        sittingId: 'sit_b3',
        queue: 'faithfulness-review',
        itemId: 'sample_key_002',
        value: 'wrong',
        reasons: ['wrong_behavior'],
        note: null,
        secondsOnItem: 15,
      });
      expect(afterConflict).toEqual({ ok: false, reason: 'already_answered' });
    });

    it('records skip without counting as unsure and leaves item open; maps PERMISSION_DENIED to not_reviewer', async () => {
      const h = factory();
      const skipRes = await h.store.saveSkip({
        sittingId: 'sit_skip_1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        reason: 'too_large',
      });
      expect(skipRes).toEqual({ ok: true });

      const events = await h.getRecordedEvents('sample_key_001');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: 'skip', level: null });

      // Item stays open for Bob
      h.setViewer('bob@example.invalid');
      const snapBob = await h.store.loadQueueSnapshot('faithfulness-review');
      expect(snapBob.ok).toBe(true);
      if (snapBob.ok) {
        const item1 = snapBob.data.items.find((i) => i.itemId === 'sample_key_001');
        expect(item1).toBeDefined();
        if (item1) {
          expect(isItemEligibleForViewer(item1, snapBob.data.viewerAnsweredBy, FIXED_NOW)).toBe(true);
          expect(reduceItemHumanState(item1.events).unsureHumans).toHaveLength(0);
        }
      }

      // Non-reviewer maps cleanly to not_reviewer (never raw 403)
      h.setPermissionDenied(true);
      const deniedRead = await h.store.loadQueueSnapshot('faithfulness-review');
      expect(deniedRead).toMatchObject({ ok: false, reason: 'not_reviewer', ask: 'admin@example.invalid' });
      const deniedWrite = await h.store.saveAnswer({
        sittingId: 'sit_x',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'as_is',
        reasons: [],
        note: null,
        secondsOnItem: 10,
      });
      expect(deniedWrite).toMatchObject({ ok: false, reason: 'not_reviewer', ask: 'admin@example.invalid' });
    });
  });
}

runReviewStoreContractSuite('InMemoryReviewStore (test-only)', createInMemoryHarness);
runReviewStoreContractSuite('OboSqlReviewStore (production adapter)', createOboSqlHarness);

describe('OboSqlReviewStore dedicated cap-reviewers group enforcement', () => {
  it('returns not_reviewer naming cap-reviewers-<ws>-<env> for a non-member approver without reading review tables or SP meta', async () => {
    const oboStmts: string[] = [];
    let spCalls = 0;
    const store = new OboSqlReviewStore({
      catalog: 'prod_cat',
      warehouse: 'wh_evals_001',
      reviewersGroup: 'cap-reviewers-123456-kit',
      adminContact: 'admin@example.invalid',
      runSql: (stmt, params = {}) => {
        oboStmts.push(stmt);
        if (stmt.includes('is_account_group_member')) {
          expect(params.group).toBe('cap-reviewers-123456-kit');
          return Promise.resolve([['approver-only@example.invalid', 'false']]);
        }
        throw new Error(`Should not query ${stmt} for non-member`);
      },
      spReadMetaFile: () => {
        spCalls += 1;
        return Promise.resolve({ kind: 'not_found' });
      },
      now: () => FIXED_NOW,
    });

    const readRes = await store.loadQueueSnapshot('faithfulness-review');
    expect(readRes).toEqual({
      ok: false,
      reason: 'not_reviewer',
      ask: 'admin@example.invalid',
      reviewersGroup: 'cap-reviewers-123456-kit',
    });

    const answerRes = await store.saveAnswer({
      sittingId: 'sit_1',
      queue: 'faithfulness-review',
      itemId: 'sample_key_001',
      value: 'as_is',
      reasons: [],
      note: null,
      secondsOnItem: 15,
    });
    expect(answerRes).toEqual({
      ok: false,
      reason: 'not_reviewer',
      ask: 'admin@example.invalid',
      reviewersGroup: 'cap-reviewers-123456-kit',
    });

    const skipRes = await store.saveSkip({
      sittingId: 'sit_1',
      queue: 'faithfulness-review',
      itemId: 'sample_key_001',
      reason: 'too_large',
    });
    expect(skipRes).toEqual({
      ok: false,
      reason: 'not_reviewer',
      ask: 'admin@example.invalid',
      reviewersGroup: 'cap-reviewers-123456-kit',
    });

    expect(oboStmts).toHaveLength(3);
    expect(oboStmts.every((s) => s.includes('is_account_group_member'))).toBe(true);
    expect(spCalls).toBe(0);
  });

  it('4c hardening: maps thrown RESOURCE_DOES_NOT_EXIST on is_account_group_member to not_reviewer across read/answer/skip', async () => {
    const store = new OboSqlReviewStore({
      catalog: 'prod_cat',
      warehouse: 'wh_evals_001',
      reviewersGroup: 'cap-reviewers-123456-kit',
      adminContact: 'admin@example.invalid',
      runSql: (stmt) => {
        if (stmt.includes('is_account_group_member')) {
          const err = new Error('RESOURCE_DOES_NOT_EXIST: Group cap-reviewers-123456-kit does not exist');
          (err as Error & { errorCode?: string }).errorCode = 'RESOURCE_DOES_NOT_EXIST';
          return Promise.reject(err);
        }
        throw new Error(`Unexpected SQL: ${stmt}`);
      },
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found' }),
      now: () => FIXED_NOW,
    });

    const expected = {
      ok: false,
      reason: 'not_reviewer',
      ask: 'admin@example.invalid',
      reviewersGroup: 'cap-reviewers-123456-kit',
    };
    expect(await store.loadQueueSnapshot('faithfulness-review')).toEqual(expected);
    expect(
      await store.saveAnswer({
        sittingId: 'sit_1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        value: 'as_is',
        reasons: [],
        note: null,
        secondsOnItem: 12,
      })
    ).toEqual(expected);
    expect(
      await store.saveSkip({
        sittingId: 'sit_1',
        queue: 'faithfulness-review',
        itemId: 'sample_key_001',
        reason: 'too_large',
      })
    ).toEqual(expected);
  });

  it('4c 10:32Z should: deleted SQL warehouse RESOURCE_DOES_NOT_EXIST stays unavailable (not not_reviewer)', async () => {
    const store = new OboSqlReviewStore({
      catalog: 'prod_cat',
      warehouse: 'wh_evals_001',
      reviewersGroup: 'cap-reviewers-123456-kit',
      adminContact: 'admin@example.invalid',
      runSql: () => {
        const err = new Error('[RESOURCE_DOES_NOT_EXIST] SQL warehouse wh_evals_001 does not exist');
        (err as Error & { errorCode?: string }).errorCode = 'RESOURCE_DOES_NOT_EXIST';
        return Promise.reject(err);
      },
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found' }),
      now: () => FIXED_NOW,
    });

    const res = await store.loadQueueSnapshot('faithfulness-review');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('unavailable');
      expect(res.reason).not.toBe('not_reviewer');
    }
  });
});
