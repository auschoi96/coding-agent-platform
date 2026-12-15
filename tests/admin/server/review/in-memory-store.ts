/**
 * TEST-ONLY in-memory `ReviewStore` implementation.
 *
 * B1 Invariant (4c `08:23Z`, owner `09:06Z`):
 * This file MUST NEVER be imported by `server/server.ts` or production `registerReviewRoutes`.
 * Production routes run strictly against `OboSqlReviewStore` (`adapter.ts`).
 */

import crypto from 'node:crypto';
import {
  DEFAULT_QUESTION_ID,
  DEFAULT_QUESTION_PROMPT,
  DEFAULT_REVIEW_QUEUE,
  DEFAULT_WEEKLY_TARGET,
} from '@app/shared/review-types';
import {
  currentUtcWeekStartMs,
  evaluateAnswerWriteRules,
  normalizeHumanIdentity,
  reduceItemHumanState,
  summarizeDistinctItemMetrics,
  type InternalReviewItem,
  type ReviewAnswerWriteInput,
  type ReviewItemMetaEntry,
  type ReviewItemMetaResult,
  type ReviewQueueSnapshot,
  type ReviewSkipWriteInput,
  type ReviewStore,
  type ReviewStoreReadResult,
  type ReviewStoreSaveAnswerResult,
  type ReviewStoreSaveSkipResult,
  type StoredReviewAnswerEvent,
} from '@app/server/review/store-types';

export interface InMemoryQueueSeed {
  queue?: string;
  suiteLabel?: string | null;
  questionId?: string;
  questionPrompt?: string | null;
  reviewers: string[];
  adminContact?: string;
  weeklyDone?: number;
  weeklyTarget?: number;
  needsMoreAnswers?: number;
  nextSampleNote?: string | null;
  measuredSecondsHistory?: number[];
  scrubTerms?: string[];
  /** Test-only hook: sample keys intentionally missing from `faithfulness_item_meta` (to verify fail-closed). */
  missingMetaSampleKeys?: string[];
  /** Test-only hook: simulate SP `faithfulness_item_meta` read failure. */
  itemMetaError?: { reason: 'not_found' | 'unavailable'; message: string } | null;
  items: InternalReviewItem[];
}

export class InMemoryReviewStore implements ReviewStore {
  readonly kind = 'in_memory_test_only' as const;
  private readonly queues = new Map<string, Required<InMemoryQueueSeed>>();
  private currentViewerEmail: string;
  private readonly now: () => number;

  constructor(seeds: ReadonlyArray<InMemoryQueueSeed>, options: { viewerEmail?: string; now?: () => number } = {}) {
    this.currentViewerEmail = options.viewerEmail ?? 'reviewer@example.invalid';
    this.now = options.now ?? (() => Date.now());
    for (const seed of seeds) {
      const q = seed.queue ?? DEFAULT_REVIEW_QUEUE;
      this.queues.set(q, {
        queue: q,
        suiteLabel: seed.suiteLabel ?? null,
        questionId: seed.questionId ?? DEFAULT_QUESTION_ID,
        questionPrompt: seed.questionPrompt ?? DEFAULT_QUESTION_PROMPT,
        reviewers: [...seed.reviewers],
        adminContact: seed.adminContact ?? 'your Command Center admin',
        weeklyDone: seed.weeklyDone ?? 0,
        weeklyTarget: seed.weeklyTarget ?? DEFAULT_WEEKLY_TARGET,
        needsMoreAnswers: seed.needsMoreAnswers ?? seed.items.length,
        nextSampleNote: seed.nextSampleNote ?? null,
        measuredSecondsHistory: [...(seed.measuredSecondsHistory ?? [])],
        scrubTerms: [...(seed.scrubTerms ?? [])],
        missingMetaSampleKeys: [...(seed.missingMetaSampleKeys ?? [])],
        itemMetaError: seed.itemMetaError ?? null,
        items: seed.items.map((item) => ({ ...item, events: [...item.events] })),
      });
    }
  }

  setViewerEmail(email: string): void {
    this.currentViewerEmail = email;
  }

  getItemsForTest(queue: string = DEFAULT_REVIEW_QUEUE): InternalReviewItem[] {
    return this.queues.get(queue)?.items ?? [];
  }

  private isAllowedReviewer(cfg: Required<InMemoryQueueSeed>, email: string): boolean {
    const clean = email.trim().toLowerCase();
    if (!clean) return false;
    return cfg.reviewers.some((r) => r === '*' || r.trim().toLowerCase() === clean);
  }

  loadQueueSnapshot(queue: string): Promise<ReviewStoreReadResult<ReviewQueueSnapshot>> {
    const cfg = this.queues.get(queue);
    if (!cfg) {
      return Promise.resolve({
        ok: false,
        reason: 'unavailable',
        message: `Queue "${queue}" not found.`,
      });
    }

    const viewerAnsweredBy = normalizeHumanIdentity(this.currentViewerEmail);
    const isReviewer = this.isAllowedReviewer(cfg, this.currentViewerEmail);
    if (!isReviewer) {
      return Promise.resolve({
        ok: false,
        reason: 'not_reviewer',
        ask: cfg.adminContact,
      });
    }

    const weekStartMs = currentUtcWeekStartMs(this.now());
    const eventsBySample = new Map<string, StoredReviewAnswerEvent[]>();
    for (const item of cfg.items) {
      eventsBySample.set(item.itemId, item.events);
    }
    const { weeklyDone: dynamicWeekly, measuredSecondsHistory: dynamicSeconds } = summarizeDistinctItemMetrics(
      eventsBySample,
      weekStartMs
    );

    const openCount = cfg.items.filter((i) => !reduceItemHumanState(i.events).closed).length;
    const unassignedPending = cfg.reviewers.length === 0 ? openCount : 0;

    return Promise.resolve({
      ok: true,
      data: {
        queue: cfg.queue,
        suiteLabel: cfg.suiteLabel,
        questionId: cfg.questionId,
        questionPrompt: cfg.questionPrompt,
        adminContact: cfg.adminContact,
        weeklyDone: cfg.weeklyDone + dynamicWeekly,
        weeklyTarget: cfg.weeklyTarget,
        needsMoreAnswers: Math.min(cfg.needsMoreAnswers, openCount) || openCount,
        nextSampleNote: cfg.nextSampleNote,
        measuredSecondsHistory: [...cfg.measuredSecondsHistory, ...dynamicSeconds],
        viewerAnsweredBy,
        isReviewer: true,
        unassignedPending,
        items: cfg.items.map((item) => ({ ...item, events: [...item.events] })),
        scrubTerms: [...cfg.scrubTerms],
      },
    });
  }

  loadItemMeta(sampleKeys: ReadonlyArray<string>): Promise<ReviewItemMetaResult> {
    const bySampleKey = new Map<string, ReviewItemMetaEntry>();
    const globalTermSet = new Set<string>();
    const requested = new Set(sampleKeys);
    for (const cfg of this.queues.values()) {
      if (cfg.itemMetaError) {
        return Promise.resolve({ ok: false, reason: cfg.itemMetaError.reason, message: cfg.itemMetaError.message });
      }
      const missing = new Set(cfg.missingMetaSampleKeys);
      for (const t of cfg.scrubTerms) globalTermSet.add(t);
      for (const item of cfg.items) {
        if (!requested.has(item.itemId) || missing.has(item.itemId)) continue;
        const terms = [...(item.scrubTerms ?? []), ...cfg.scrubTerms];
        for (const t of terms) globalTermSet.add(t);
        bySampleKey.set(item.itemId, { cell: item.cell, terms });
      }
    }
    return Promise.resolve({ ok: true, bySampleKey, globalTerms: Array.from(globalTermSet) });
  }

  saveAnswer(input: ReviewAnswerWriteInput): Promise<ReviewStoreSaveAnswerResult> {
    const cfg = this.queues.get(input.queue);
    if (!cfg) {
      return Promise.resolve({ ok: false, reason: 'not_found' });
    }
    if (!this.isAllowedReviewer(cfg, this.currentViewerEmail)) {
      return Promise.resolve({ ok: false, reason: 'not_reviewer', ask: cfg.adminContact });
    }
    const item = cfg.items.find((i) => i.itemId === input.itemId);
    if (!item) {
      return Promise.resolve({ ok: false, reason: 'not_found' });
    }

    const viewerAnsweredBy = normalizeHumanIdentity(this.currentViewerEmail);
    const ruleCheck = evaluateAnswerWriteRules(item.events, viewerAnsweredBy, input.sittingId, input.value);
    if (!ruleCheck.ok) {
      return Promise.resolve({ ok: false, reason: 'already_answered' });
    }

    const ev: StoredReviewAnswerEvent = {
      answerId: `ans_${crypto.randomUUID()}`,
      sampleKey: input.itemId,
      queue: input.queue,
      sittingId: input.sittingId,
      eventKind: 'answer',
      level: input.value,
      reasons: [...input.reasons],
      note: input.note,
      secondsOnItem: Math.max(0, Math.trunc(input.secondsOnItem)),
      skipReason: null,
      secondReviewStatus: ruleCheck.nextSecondReviewStatus,
      answeredBy: viewerAnsweredBy,
      answeredAt: new Date(this.now()).toISOString(),
    };
    item.events.push(ev);
    return Promise.resolve({ ok: true, secondReviewStatus: ruleCheck.nextSecondReviewStatus });
  }

  saveSkip(input: ReviewSkipWriteInput): Promise<ReviewStoreSaveSkipResult> {
    const cfg = this.queues.get(input.queue);
    if (!cfg) {
      return Promise.resolve({ ok: false, reason: 'not_found' });
    }
    if (!this.isAllowedReviewer(cfg, this.currentViewerEmail)) {
      return Promise.resolve({ ok: false, reason: 'not_reviewer', ask: cfg.adminContact });
    }
    const item = cfg.items.find((i) => i.itemId === input.itemId);
    if (!item) {
      return Promise.resolve({ ok: false, reason: 'not_found' });
    }

    const ev: StoredReviewAnswerEvent = {
      answerId: `skip_${crypto.randomUUID()}`,
      sampleKey: input.itemId,
      queue: input.queue,
      sittingId: input.sittingId,
      eventKind: 'skip',
      level: null,
      reasons: [],
      note: null,
      secondsOnItem: null,
      skipReason: input.reason,
      secondReviewStatus: null,
      answeredBy: normalizeHumanIdentity(this.currentViewerEmail),
      answeredAt: new Date(this.now()).toISOString(),
    };
    item.events.push(ev);
    return Promise.resolve({ ok: true });
  }
}
