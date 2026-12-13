/**
 * Blind human review HTTP routes (`/api/cc/review/*`, spec §5 & §6, Contract v3).
 *
 * B1 Invariant (4c `08:23Z`, owner `09:06Z`):
 * Production `registerReviewRoutes` registers ONLY against `OboSqlReviewStore`
 * writing `<catalog>.cap_evals.faithfulness_answers` through the SQL warehouse as the
 * signed-in user (OBO). If no valid catalog + warehouse (and no explicit test store) is
 * configured, `registerReviewRoutes` registers NOTHING and returns `false` so all three
 * entry points stay hidden. Test-only in-memory stores are never imported here.
 */

import crypto from 'node:crypto';
import type { Application, Request, Response } from 'express';
import {
  DEFAULT_QUESTION_ID,
  DEFAULT_REVIEW_QUEUE,
  DEFAULT_SITTING_SIZE,
  DIFF_FILE_LINE_LIMIT,
  DIFF_TOTAL_CHANGED_LIMIT,
  MAX_NOTE_LENGTH,
  MAX_SECONDS_ON_ITEM,
  REVIEW_ANSWER_ACTION,
  REVIEW_ANSWER_VALUE_SET,
  REVIEW_REASON_TAG_ID_SET,
  REVIEW_SKIP_ACTION,
  answerOpensReasons,
  type BlindReviewItem,
  type ReviewAnswerResponse,
  type ReviewAnswerValue,
  type ReviewChangePayload,
  type ReviewDiffFile,
  type ReviewReasonTagId,
  type ReviewSittingResponse,
  type ReviewSkipReason,
  type ReviewSummaryResponse,
} from '../shared/review-types';
import { requestProblem } from './change-binding';
import { PLAIN_CATALOG_RE, type ApiCall, type AsUser } from './install-record';
import type { KitEnv } from './kit';
import {
  OboSqlReviewStore,
  createSpVolumeMetaFileReader,
  type ReviewItemMetaFileReader,
  type ReviewSqlRunner,
} from './review/adapter';
import {
  lintQuestionPrompt,
  scrubBlindFilePath,
  scrubBlindPatch,
  scrubBlindText,
  type ScrubContext,
} from './review/redact';
import {
  balanceAndShuffleSitting,
  computeReviewEstimate,
  isItemEligibleForViewer,
  reduceItemHumanState,
  type InternalReviewItem,
  type ReviewStore,
} from './review/store-types';

export { computeGraderAgreement, computeReviewEstimate, balanceAndShuffleSitting } from './review/store-types';
export type { InternalReviewItem, ReviewStore } from './review/store-types';
export { OboSqlReviewStore } from './review/adapter';

const VALID_SKIP_REASONS: ReadonlySet<string> = new Set(['too_large', 'unreadable', 'missing']);
const VALID_QUEUE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const ARM_HINT_PREFIX_RE = /^(?:cand|candidate|curr|current|trial|arm|run)[-_]/i;
const MAX_OPAQUE_MAP_ENTRIES = 10_000;

/**
 * Ensures item identifiers sent to the browser never leak arm/setup prefixes like `cand-...` (§5).
 */
export function opaqueReviewItemId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed || ARM_HINT_PREFIX_RE.test(trimmed)) {
    const hash = crypto
      .createHash('sha256')
      .update(trimmed || 'item')
      .digest('hex')
      .slice(0, 12);
    return `rev-${hash}`;
  }
  return trimmed;
}

/**
 * Blind-by-construction allowlist projector (§5 / Contract v3 §2 / S1).
 * Builds a brand-new object from ONLY the allowlisted fields (`itemId`, `repo`, `request`, `change`).
 * Scrubs secrets (`server/redact.ts`), measurement terms, setup IDs, model names in code/strings,
 * agent signatures, and source-verified harness config paths.
 */
export function projectBlindReviewItem(
  source: InternalReviewItem,
  extraTerms: ReadonlyArray<string> = []
): BlindReviewItem {
  const rawRequest = String(source.request ?? '');
  const terms = [...extraTerms, ...(source.scrubTerms ?? [])];
  const ctx: ScrubContext = { terms, rawRequest };

  let totalChanged = 0;
  let scrubbedLines = 0;

  // S1: scrub request text server-side (same redaction as diff, respecting task-mentioned models).
  const scrubbedRequest = scrubBlindText(rawRequest, ctx, { allowRequestMentionedModels: true });
  scrubbedLines += scrubbedRequest.scrubbedCount;

  // Scrub repo label without task-model exception.
  const scrubbedRepo = scrubBlindText(String(source.repo ?? 'workspace') || 'workspace', ctx, {
    allowRequestMentionedModels: false,
  });
  scrubbedLines += scrubbedRepo.scrubbedCount;

  const projectedFiles: ReviewDiffFile[] = (source.files ?? []).map((f) => {
    const added = Math.max(0, Math.trunc(Number(f.added) || 0));
    const removed = Math.max(0, Math.trunc(Number(f.removed) || 0));
    totalChanged += added + removed;

    const pathRes = scrubBlindFilePath(String(f.path ?? ''), ctx);
    if (pathRes.hidden) {
      // Spec §5: harness config files are listed as "agent configuration file (hidden)"
      // with +N -M and status, but NO path and NO content.
      scrubbedLines += 1;
      return {
        path: pathRes.path,
        status: f.status,
        added,
        removed,
        binary: false,
        sizeBytes: 0,
        patch: '',
        truncated: false,
        totalLines: 0,
      };
    }

    if (pathRes.scrubbed) {
      scrubbedLines += 1;
    }

    const binary = Boolean(f.binary);
    const sizeBytes = Math.max(0, Math.trunc(Number(f.sizeBytes) || 0));

    let patch = '';
    let totalLines = 0;
    let truncated = false;
    if (!binary) {
      const scrubbed = scrubBlindPatch(String(f.patch ?? ''), ctx, { filePath: String(f.path ?? '') });
      scrubbedLines += scrubbed.scrubbedLines;
      patch = scrubbed.patch;
      const splitLines = patch ? patch.split('\n') : [];
      totalLines = splitLines.length;
      truncated = totalLines > DIFF_FILE_LINE_LIMIT;
    }

    const fileOut: ReviewDiffFile = {
      path: pathRes.path,
      status: f.status,
      added,
      removed,
      binary,
      sizeBytes,
      patch,
      truncated,
      totalLines,
    };
    if (typeof f.oldPath === 'string' && f.oldPath.trim()) {
      const oldPathRes = scrubBlindFilePath(f.oldPath.trim(), ctx);
      fileOut.oldPath = oldPathRes.path;
      if (oldPathRes.scrubbed) scrubbedLines += 1;
    }
    if (f.contextAvailable) {
      fileOut.contextAvailable = true;
    }
    return fileOut;
  });

  const change: ReviewChangePayload = {
    files: projectedFiles,
    totalChanged,
    tooLarge: totalChanged > DIFF_TOTAL_CHANGED_LIMIT,
    scrubbedLines,
  };

  return {
    itemId: opaqueReviewItemId(String(source.itemId ?? '')),
    repo: scrubbedRepo.text || 'workspace',
    request: scrubbedRequest.text,
    change,
  };
}

export interface ReviewRoutesDeps {
  /** Explicit store override (used in tests ONLY; production builds `OboSqlReviewStore`). */
  store?: ReviewStore;
  apiCall?: ApiCall;
  /** Optional OBO SQL runner override for unit/contract tests. */
  runSql?: ReviewSqlRunner;
  /**
   * Server-side SP Files API reader invoked strictly OUTSIDE `asUser(req, ...)` (S1-1 Option 2).
   * In production (`server.ts`), reads `/Volumes/<catalog>/cap_evals/faithfulness_meta/v1/items/<sample_key>.json`
   * using `getExecutionContext().client` as `local.admin_app_sp` with zero SP SQL calls.
   */
  spReadMetaFile?: ReviewItemMetaFileReader;
  /** Configured UC account group whose members may review (S2; defaults to cap-reviewers-<workspaceId>-<target>). */
  reviewersGroup?: string;
  /** Server-side warning logger for fail-closed item-meta failures. */
  logWarn?: (message: string) => void;
  adminContact?: string;
  now?: () => number;
  rng?: () => number;
}

export interface ReviewEnvConfig extends KitEnv {
  warehouse: string;
  reviewersGroup?: string;
}

const TARGET_ENV_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function resolveReviewersGroup(env: ReviewEnvConfig, override?: string): string {
  const explicit = override?.trim() || env.reviewersGroup?.trim() || '';
  if (explicit) return explicit;
  const wsId = env.workspaceId?.trim() ?? '';
  const target = env.target?.trim() ?? '';
  if (/^[0-9]+$/.test(wsId) && TARGET_ENV_RE.test(target)) {
    return `cap-reviewers-${wsId}-${target}`;
  }
  return '';
}

function parseQueueSlug(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_REVIEW_QUEUE;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_REVIEW_QUEUE;
  return VALID_QUEUE_SLUG_RE.test(trimmed) ? trimmed : null;
}

function parseSittingSize(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SITTING_SIZE;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SITTING_SIZE;
  return Math.max(1, Math.min(10, Math.trunc(n)));
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Registers `/api/cc/review/*` routes ONLY when an OBO SQL store can be constructed
 * (valid `catalog` + non-empty `warehouse`) or when an explicit test `deps.store` is supplied.
 * Returns `true` if routes were registered, `false` if skipped (B1).
 */
export function registerReviewRoutes(
  app: Application,
  asUser: AsUser,
  env: ReviewEnvConfig,
  deps: ReviewRoutesDeps = {}
): boolean {
  let store: ReviewStore;
  const logWarn = deps.logWarn ?? ((msg: string) => console.warn(msg));
  if (deps.store) {
    store = deps.store;
  } else {
    const hasValidCatalog = PLAIN_CATALOG_RE.test(env.catalog ?? '');
    const hasWarehouse = typeof env.warehouse === 'string' && env.warehouse.trim().length > 0;
    if (!hasValidCatalog || !hasWarehouse) {
      return false;
    }
    const warehouse = env.warehouse.trim();
    // S1-1 Option 2: SP Files API reader runs strictly OUTSIDE `asUser(req, ...)` via `getExecutionContext().client`.
    const spReadMetaFile: ReviewItemMetaFileReader =
      deps.spReadMetaFile ??
      createSpVolumeMetaFileReader({
        workspaceUrl: env.workspaceUrl,
        orgId: env.workspaceId,
      });
    store = new OboSqlReviewStore({
      catalog: env.catalog,
      warehouse,
      reviewersGroup: resolveReviewersGroup(env, deps.reviewersGroup),
      adminContact: deps.adminContact,
      apiCall: deps.apiCall,
      runSql: deps.runSql,
      spReadMetaFile,
      logWarn,
      now: deps.now,
    });
  }

  const now = deps.now ?? (() => Date.now());
  const rng = deps.rng ?? Math.random;

  // Maps opaque `rev-<hash>` IDs back to the underlying `sample_key` when an item's raw ID
  // carried an arm/setup prefix (so the raw arm-prefixed ID never crosses the HTTP boundary).
  const opaqueToRawItemId = new Map<string, string>();
  const rememberOpaqueId = (opaqueId: string, rawId: string) => {
    if (opaqueId === rawId) return;
    if (opaqueToRawItemId.size >= MAX_OPAQUE_MAP_ENTRIES) {
      const oldest = opaqueToRawItemId.keys().next().value;
      if (oldest !== undefined) opaqueToRawItemId.delete(oldest);
    }
    opaqueToRawItemId.set(opaqueId, rawId);
  };
  const resolveRawItemId = (clientItemId: string): string => opaqueToRawItemId.get(clientItemId) ?? clientItemId;

  // Read-only summary endpoint for Home (`Value.tsx`) and Evals (`MeasurementDetailView.tsx`) entry points.
  // Never exposes forbidden blind fields (`cutoff`, `accept`, `strict`, `counts_as`, setups, verdicts).
  app.get('/api/cc/review/summary', async (req: Request, res: Response) => {
    const queue = parseQueueSlug(req.query?.queue);
    if (!queue) {
      res.status(400).json({ error: 'Invalid queue slug', nextAction: 'Use an allowlisted queue slug.' });
      return;
    }
    try {
      const result = await asUser(req, () => store.loadQueueSnapshot(queue));
      if (!result.ok) {
        if (result.reason === 'not_reviewer') {
          const nonReviewerPayload: ReviewSummaryResponse = {
            queue,
            isReviewer: false,
            pendingForViewer: 0,
            unassignedPending: 0,
            estimateMinutes: null,
            estimateBasis: 'seeded',
            needsMoreAnswers: 0,
            unsureRate: null,
            week: { done: 0, target: 30 },
          };
          res.json(nonReviewerPayload);
          return;
        }
        // Review tables unavailable -> 404 so all 3 entry points stay hidden cleanly (B1).
        res.status(404).json({ error: result.message });
        return;
      }

      const snap = result.data;
      const nowMs = now();
      const rawEligible = snap.items.filter((item) => isItemEligibleForViewer(item, snap.viewerAnsweredBy, nowMs));
      let eligible = rawEligible;
      if (rawEligible.length > 0) {
        // S1-1 Option 2: read `faithfulness_meta` sidecar JSON strictly OUTSIDE `asUser(req, ...)` as app SP (fail closed).
        const metaRes = await store.loadItemMeta(rawEligible.map((item) => item.itemId));
        if (!metaRes.ok) {
          if (metaRes.reason === 'not_found') {
            res.status(404).json({ error: metaRes.message });
            return;
          }
          logWarn(`[review] /summary failing closed: ${metaRes.message}`);
          res.status(503).json({
            reason: 'meta_unavailable',
            error: "Reviews aren't available right now",
            nextAction: 'Retry in a moment.',
          });
          return;
        }
        eligible = rawEligible.filter((item) => metaRes.bySampleKey.has(item.itemId));
        if (eligible.length === 0) {
          logWarn(`[review] /summary failing closed: 0 of ${rawEligible.length} eligible items have faithfulness_meta`);
          res.status(503).json({
            reason: 'meta_unavailable',
            error: "Reviews aren't available right now",
            nextAction: 'Retry in a moment.',
          });
          return;
        }
      }
      const batchCount = Math.min(DEFAULT_SITTING_SIZE, eligible.length);
      const { estimateMinutes, estimateBasis } = computeReviewEstimate(batchCount, snap.measuredSecondsHistory);

      let decisiveCount = 0;
      let unsureCount = 0;
      let requestUnclearCount = 0;
      for (const item of snap.items) {
        const st = reduceItemHumanState(item.events);
        if (st.secondReviewStatus === 'request_unclear') {
          requestUnclearCount += 1;
          unsureCount += 1;
        } else if (st.decisiveEvent) {
          decisiveCount += 1;
        } else if (st.unsureHumans.length > 0) {
          unsureCount += 1;
        }
      }
      const totalAnswered = decisiveCount + unsureCount;

      const payload: ReviewSummaryResponse = {
        queue: snap.queue,
        isReviewer: snap.isReviewer,
        pendingForViewer: eligible.length,
        unassignedPending: snap.unassignedPending,
        estimateMinutes,
        estimateBasis,
        needsMoreAnswers: eligible.length,
        unsureRate: totalAnswered > 0 ? { unsure: unsureCount, total: totalAnswered, requestUnclearCount } : null,
        week: { done: snap.weeklyDone, target: snap.weeklyTarget },
      };
      res.json(payload);
    } catch {
      res.status(503).json({ error: 'Review service unavailable', nextAction: 'Retry in a moment.' });
    }
  });

  // Contract v4 §2: GET /api/cc/review/sitting?queue=<queue>&size=5
  app.get('/api/cc/review/sitting', async (req: Request, res: Response) => {
    const queue = parseQueueSlug(req.query?.queue);
    if (!queue) {
      res.status(400).json({ error: 'Invalid queue slug', nextAction: 'Use an allowlisted queue slug.' });
      return;
    }
    const size = parseSittingSize(req.query?.size);

    try {
      const result = await asUser(req, () => store.loadQueueSnapshot(queue));
      if (!result.ok) {
        if (result.reason === 'not_reviewer') {
          res.status(403).json({
            reason: 'not_reviewer',
            ask: result.ask,
            ...(result.reviewersGroup ? { reviewersGroup: result.reviewersGroup } : {}),
          });
          return;
        }
        res.status(503).json({ error: result.message, nextAction: 'Retry in a moment.' });
        return;
      }

      const snap = result.data;
      const nowMs = now();
      const rawEligible = snap.items.filter((item) => isItemEligibleForViewer(item, snap.viewerAnsweredBy, nowMs));
      const metaEligible: InternalReviewItem[] = [];
      let allGlobalTerms: string[] = [...snap.scrubTerms];

      if (rawEligible.length > 0) {
        // S1-1 Option 2: read `faithfulness_meta` sidecar JSON strictly OUTSIDE `asUser(req, ...)` as app SP.
        // Fail CLOSED: never serve items whose scrub_terms / cell metadata could not be read.
        const metaRes = await store.loadItemMeta(rawEligible.map((item) => item.itemId));
        if (!metaRes.ok) {
          logWarn(`[review] /sitting failing closed: ${metaRes.message}`);
          res.status(503).json({
            reason: 'meta_unavailable',
            error: "Reviews aren't available right now",
            nextAction: 'Retry in a moment.',
          });
          return;
        }
        allGlobalTerms = [...snap.scrubTerms, ...metaRes.globalTerms];
        for (const item of rawEligible) {
          const meta = metaRes.bySampleKey.get(item.itemId);
          if (!meta) {
            logWarn(
              `[review] withholding item ${item.itemId.slice(0, 12)}…: missing faithfulness_meta sidecar (fail closed)`
            );
            continue;
          }
          metaEligible.push({
            ...item,
            cell: meta.cell ?? item.cell,
            scrubTerms: [...(item.scrubTerms ?? []), ...meta.terms],
          });
        }
        if (metaEligible.length === 0) {
          logWarn(`[review] /sitting failing closed: 0 of ${rawEligible.length} eligible items have faithfulness_meta`);
          res.status(503).json({
            reason: 'meta_unavailable',
            error: "Reviews aren't available right now",
            nextAction: 'Retry in a moment.',
          });
          return;
        }
      }

      const selected = balanceAndShuffleSitting(metaEligible, size, rng);
      const projectedItems = selected.map((item) => {
        const projected = projectBlindReviewItem(item, allGlobalTerms);
        rememberOpaqueId(projected.itemId, item.itemId);
        return projected;
      });

      const { estimateMinutes, estimateBasis } = computeReviewEstimate(
        projectedItems.length,
        snap.measuredSecondsHistory
      );
      const lintedPrompt = lintQuestionPrompt(snap.questionPrompt, { terms: allGlobalTerms });

      const sittingId = `sit_${crypto.randomUUID()}`;
      const payload: ReviewSittingResponse = {
        sittingId,
        queue: snap.queue,
        ...(snap.suiteLabel ? { suiteLabel: snap.suiteLabel } : {}),
        question: {
          id: snap.questionId || DEFAULT_QUESTION_ID,
          text: lintedPrompt.text,
        },
        items: projectedItems,
        estimateMinutes,
        estimateBasis,
        week: {
          done: snap.weeklyDone,
          target: snap.weeklyTarget,
        },
        pendingCount: metaEligible.length,
        ...(snap.nextSampleNote ? { nextSampleNote: snap.nextSampleNote } : {}),
      };
      res.json(payload);
    } catch {
      res.status(503).json({ error: 'Review service unavailable', nextAction: 'Retry in a moment.' });
    }
  });

  // Contract v4 §3: POST /api/cc/review/answer
  app.post('/api/cc/review/answer', async (req: Request, res: Response) => {
    const reqErr = requestProblem(req.header('x-cc-action'), REVIEW_ANSWER_ACTION, Boolean(req.is('application/json')));
    if (reqErr) {
      res.status(400).json({ error: reqErr, nextAction: 'Submit review answers from the Command Center UI.' });
      return;
    }
    const body = isPlainRecord(req.body) ? req.body : {};
    const sittingId = typeof body.sittingId === 'string' ? body.sittingId.trim() : '';
    const clientItemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
    const rawValue = typeof body.value === 'string' ? body.value.trim() : '';
    const queue = parseQueueSlug(body.queue);

    if (!sittingId || !clientItemId || !queue) {
      res.status(400).json({
        error: 'sittingId, itemId, and a valid queue are required.',
        nextAction: 'Reload the sitting and try again.',
      });
      return;
    }

    if (!REVIEW_ANSWER_VALUE_SET.has(rawValue)) {
      res.status(400).json({
        error: 'value must be one of as_is, small_fixes, rework, wrong, or unsure.',
        nextAction: 'Choose one of the five answer options.',
      });
      return;
    }
    const value = rawValue as ReviewAnswerValue;

    // Validate `reasons`: HTTP 400 if non-empty reasons are sent with `as_is` or `unsure` (Contract v3 §3 / Spec §6).
    const cleanReasons: ReviewReasonTagId[] = [];
    if (body.reasons !== undefined && body.reasons !== null) {
      if (!Array.isArray(body.reasons)) {
        res.status(400).json({
          error: 'reasons must be an array of reason tag IDs.',
          nextAction: 'Submit reasons as an array or omit them.',
        });
        return;
      }
      if (!answerOpensReasons(value) && body.reasons.length > 0) {
        res.status(400).json({
          error: 'Reason tags cannot be sent with "as_is" or "unsure".',
          nextAction: 'Omit reasons for this answer.',
        });
        return;
      }
      // Drop unknown reason tag IDs per spec §6 & Contract v3 §3, preserving unique allowlisted order.
      const seen = new Set<ReviewReasonTagId>();
      for (const rawTag of body.reasons) {
        if (typeof rawTag === 'string' && REVIEW_REASON_TAG_ID_SET.has(rawTag)) {
          const tag = rawTag as ReviewReasonTagId;
          if (!seen.has(tag)) {
            seen.add(tag);
            cleanReasons.push(tag);
          }
        }
      }
    }

    let note: string | null = null;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== 'string') {
        res.status(400).json({
          error: 'note must be a string.',
          nextAction: 'Enter plain text for the optional note.',
        });
        return;
      }
      const trimmedNote = body.note.trim();
      if (trimmedNote.length > MAX_NOTE_LENGTH) {
        res.status(400).json({
          error: `note must be at most ${MAX_NOTE_LENGTH} characters.`,
          nextAction: 'Shorten the note and try again.',
        });
        return;
      }
      note = trimmedNote || null;
    }

    const rawSeconds = Number(body.secondsOnItem);
    if (!Number.isFinite(rawSeconds) || rawSeconds < 0) {
      res.status(400).json({
        error: 'secondsOnItem must be a non-negative finite number.',
        nextAction: 'Retry saving this answer.',
      });
      return;
    }
    const secondsOnItem = Math.min(MAX_SECONDS_ON_ITEM, Math.max(0, Math.round(rawSeconds)));

    const rawItemId = resolveRawItemId(clientItemId);
    try {
      const saveResult = await asUser(req, () =>
        store.saveAnswer({
          sittingId,
          queue,
          itemId: rawItemId,
          value,
          reasons: cleanReasons,
          note,
          secondsOnItem,
        })
      );
      if (!saveResult.ok) {
        if (saveResult.reason === 'not_reviewer') {
          res.status(403).json({
            reason: 'not_reviewer',
            ask: saveResult.ask,
            ...(saveResult.reviewersGroup ? { reviewersGroup: saveResult.reviewersGroup } : {}),
          });
          return;
        }
        if (saveResult.reason === 'already_answered') {
          res.status(409).json({ reason: 'already_answered' });
          return;
        }
        if (saveResult.reason === 'not_found') {
          res.status(404).json({ error: 'Review item not found.', nextAction: 'Reload the sitting.' });
          return;
        }
        res.status(503).json({
          error: saveResult.reason === 'unavailable' ? saveResult.message : 'Failed to save review answer.',
          nextAction: 'Retry saving this answer.',
        });
        return;
      }

      // Contract v3 §3: response is `{ saved: true }` ONLY (never echoes cutoff or binary mapping).
      const payload: ReviewAnswerResponse = { saved: true };
      res.json(payload);
    } catch {
      res.status(503).json({
        error: "Not saved: the review service didn't answer",
        nextAction: 'Retry saving this answer.',
      });
    }
  });

  // Contract v4 §4: POST /api/cc/review/skip
  app.post('/api/cc/review/skip', async (req: Request, res: Response) => {
    const reqErr = requestProblem(req.header('x-cc-action'), REVIEW_SKIP_ACTION, Boolean(req.is('application/json')));
    if (reqErr) {
      res.status(400).json({ error: reqErr, nextAction: 'Skip review items from the Command Center UI.' });
      return;
    }
    const body = isPlainRecord(req.body) ? req.body : {};
    const sittingId = typeof body.sittingId === 'string' ? body.sittingId.trim() : '';
    const clientItemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
    const rawReason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const queue = parseQueueSlug(body.queue);

    if (!sittingId || !clientItemId || !queue) {
      res.status(400).json({
        error: 'sittingId, itemId, and a valid queue are required.',
        nextAction: 'Reload the sitting and try again.',
      });
      return;
    }
    if (!VALID_SKIP_REASONS.has(rawReason)) {
      res.status(400).json({
        error: 'reason must be too_large, unreadable, or missing.',
        nextAction: 'Select a valid skip reason.',
      });
      return;
    }
    const reason = rawReason as ReviewSkipReason;
    const rawItemId = resolveRawItemId(clientItemId);

    try {
      const skipResult = await asUser(req, () =>
        store.saveSkip({
          sittingId,
          queue,
          itemId: rawItemId,
          reason,
        })
      );
      if (!skipResult.ok) {
        if (skipResult.reason === 'not_reviewer') {
          res.status(403).json({
            reason: 'not_reviewer',
            ask: skipResult.ask,
            ...(skipResult.reviewersGroup ? { reviewersGroup: skipResult.reviewersGroup } : {}),
          });
          return;
        }
        if (skipResult.reason === 'not_found') {
          res.status(404).json({ error: 'Review item not found.', nextAction: 'Reload the sitting.' });
          return;
        }
        res.status(503).json({ error: skipResult.message, nextAction: 'Retry skipping this item.' });
        return;
      }

      res.json({ skipped: true });
    } catch {
      res.status(503).json({
        error: "Not saved: the review service didn't answer",
        nextAction: 'Retry skipping this item.',
      });
    }
  });

  return true;
}
