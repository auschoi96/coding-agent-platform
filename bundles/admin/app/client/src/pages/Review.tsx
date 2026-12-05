import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, Skeleton } from '@databricks/appkit-ui/react';
import { ReviewDiffViewer } from '@/components/ReviewDiffViewer';
import { KitBanner } from '@/components/kit/KitBanner';
import { count, escapeInvisibleChars } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  DEFAULT_REVIEW_QUEUE,
  DEFAULT_SITTING_SIZE,
  MAX_NOTE_LENGTH,
  type BlindReviewItem,
  type ReviewAnswerValue,
  type ReviewNotReviewerResponse,
  type ReviewSittingResponse,
  type ReviewSkipReason,
} from '../../../shared/review-types';

const AUTO_ADVANCE_DELAY_MS = 150;
const SAVE_FAILURE_PAUSE_THRESHOLD = 3;

type ScreenPhase = 'loading' | 'not_reviewer' | 'load_error' | 'empty' | 'start' | 'reviewing' | 'done';

interface SavedAnswerEntry {
  value: ReviewAnswerValue;
  note: string;
}

interface UnshowableReason {
  skipReason: ReviewSkipReason;
  message: string;
}

export function classifyUnshowableItem(item: BlindReviewItem): UnshowableReason | null {
  if (item.change.tooLarge) {
    return {
      skipReason: 'too_large',
      message: `This change can't be shown here (too large: ${count(item.change.totalChanged)} lines).`,
    };
  }
  if (!item.change.files || item.change.files.length === 0) {
    return {
      skipReason: 'missing',
      message: "This change can't be shown here (diff is missing).",
    };
  }
  const hasAnyRenderableFile = item.change.files.some(
    (f) => f.binary || Boolean(f.patch && f.patch.trim().length > 0) || f.status === 'R' || f.status === 'D'
  );
  if (!hasAnyRenderableFile) {
    return {
      skipReason: 'unreadable',
      message: "This change can't be shown here (diff is unreadable).",
    };
  }
  return null;
}

export function formatSittingDuration(elapsedMs: number): string {
  const minutes = Math.max(1, Math.round(elapsedMs / 60_000));
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

export function formatEstimateBasisNote(basis: 'measured' | 'seeded'): string {
  return basis === 'measured'
    ? 'Based on measured median review time for this queue.'
    : 'Seeded at about 3 minutes per review until 20 answers are recorded.';
}

/**
 * Blind human review flow (`/review`, spec §1–§7, R6 sitting of 5 / ~15 min):
 * - Calls ONLY `/api/cc/review/*` endpoints so non-admin reviewers can use it directly.
 * - Never displays setup/arm, grader verdict, judge answer, task slug, agent summary,
 *   or reviewer agreement scores.
 * - Three equal outline buttons (Yes / No / Unsure), none navy and none preselected.
 * - Auto-advances ~150 ms ONLY after server confirms save; stays on item with Retry on failure.
 */
export function ReviewPage() {
  const [searchParams] = useSearchParams();
  const queueParam = searchParams.get('queue')?.trim() || DEFAULT_REVIEW_QUEUE;

  const [phase, setPhase] = useState<ScreenPhase>('loading');
  const [sitting, setSitting] = useState<ReviewSittingResponse | null>(null);
  const [notReviewerAsk, setNotReviewerAsk] = useState<string>('your Command Center admin');
  const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [answersByItemId, setAnswersByItemId] = useState<Record<string, SavedAnswerEntry>>({});
  const [skippedItemIds, setSkippedItemIds] = useState<Record<string, boolean>>({});
  const [pendingSelection, setPendingSelection] = useState<ReviewAnswerValue | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveFailures, setSaveFailures] = useState(0);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [sittingStartedAtMs, setSittingStartedAtMs] = useState<number | null>(null);
  const [sittingDoneElapsedMs, setSittingDoneElapsedMs] = useState<number>(60_000);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>('');

  const itemStartedAtRef = useRef<number>(0);
  const requestHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAdvanceTimer = useCallback(() => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearAdvanceTimer, [clearAdvanceTimer]);

  const loadSitting = useCallback(
    async (autoStartAfterLoad = false) => {
      clearAdvanceTimer();
      setPhase('loading');
      setLoadErrorDetail(null);
      setSaveError(null);
      setSaveFailures(0);
      setInlineNotice(null);
      setPendingSelection(null);
      setNoteDraft('');
      setAnswersByItemId({});
      setSkippedItemIds({});
      setCurrentIndex(0);

      try {
        const res = await fetch(
          `/api/cc/review/sitting?queue=${encodeURIComponent(queueParam)}&size=${DEFAULT_SITTING_SIZE}`,
          { headers: { Accept: 'application/json' } }
        );
        if (res.status === 403) {
          let ask = 'your Command Center admin';
          try {
            const body = (await res.json()) as Partial<ReviewNotReviewerResponse>;
            if (typeof body.ask === 'string' && body.ask.trim()) ask = body.ask.trim();
          } catch {
            // Keep default contact text
          }
          setNotReviewerAsk(ask);
          setSitting(null);
          setPhase('not_reviewer');
          return;
        }
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const body = (await res.json()) as { error?: unknown };
            if (typeof body.error === 'string' && body.error.trim()) detail = body.error.trim();
          } catch {
            // Keep HTTP status detail
          }
          setLoadErrorDetail(detail);
          setSitting(null);
          setPhase('load_error');
          return;
        }
        const data = (await res.json()) as ReviewSittingResponse;
        setSitting(data);
        if (!data.items || data.items.length === 0) {
          setPhase('empty');
          return;
        }
        if (autoStartAfterLoad) {
          const now = Date.now();
          setSittingStartedAtMs(now);
          itemStartedAtRef.current = now;
          setPhase('reviewing');
          setLiveAnnouncement(`Item 1 of ${data.items.length}`);
        } else {
          setPhase('start');
        }
      } catch (err) {
        setLoadErrorDetail(err instanceof Error ? err.message : 'Network error');
        setSitting(null);
        setPhase('load_error');
      }
    },
    [clearAdvanceTimer, queueParam]
  );

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void loadSitting(false);
    });
    return () => {
      cancelled = true;
    };
  }, [loadSitting]);

  const items = useMemo(() => sitting?.items ?? [], [sitting]);
  const totalInSitting = items.length;
  const currentItem: BlindReviewItem | null = phase === 'reviewing' ? (items[currentIndex] ?? null) : null;
  const unshowable = currentItem ? classifyUnshowableItem(currentItem) : null;

  const reviewedCount = useMemo(() => Object.keys(answersByItemId).length, [answersByItemId]);
  const remainingPendingAfterSitting =
    typeof sitting?.pendingCount === 'number'
      ? Math.max(0, sitting.pendingCount - reviewedCount - Object.keys(skippedItemIds).length)
      : totalInSitting >= DEFAULT_SITTING_SIZE
        ? DEFAULT_SITTING_SIZE
        : 0;

  const finishSitting = useCallback(() => {
    clearAdvanceTimer();
    const elapsed = sittingStartedAtMs !== null ? Math.max(60_000, Date.now() - sittingStartedAtMs) : 60_000;
    setSittingDoneElapsedMs(elapsed);
    setPhase('done');
  }, [clearAdvanceTimer, sittingStartedAtMs]);

  const moveToIndex = useCallback(
    (nextIdx: number) => {
      if (!sitting) return;
      if (nextIdx >= sitting.items.length) {
        finishSitting();
        return;
      }
      const clamped = Math.max(0, nextIdx);
      const nextItem = sitting.items[clamped];
      const prior = nextItem ? answersByItemId[nextItem.itemId] : undefined;
      setCurrentIndex(clamped);
      setPendingSelection(prior?.value ?? null);
      setNoteDraft(prior?.note ?? '');
      setSaveError(null);
      setSaveFailures(0);
      setInlineNotice(null);
      itemStartedAtRef.current = Date.now();
      setLiveAnnouncement(`Item ${clamped + 1} of ${sitting.items.length}`);
      requestHeadingRef.current?.focus();
    },
    [answersByItemId, finishSitting, sitting]
  );

  const handleStart = useCallback(() => {
    if (!sitting || sitting.items.length === 0) return;
    const now = Date.now();
    setSittingStartedAtMs(now);
    itemStartedAtRef.current = now;
    setCurrentIndex(0);
    setPendingSelection(null);
    setNoteDraft('');
    setSaveError(null);
    setSaveFailures(0);
    setInlineNotice(null);
    setPhase('reviewing');
    setLiveAnnouncement(`Item 1 of ${sitting.items.length}`);
  }, [sitting]);

  useEffect(() => {
    if (phase === 'reviewing') {
      requestHeadingRef.current?.focus();
    }
  }, [phase, currentIndex]);

  const submitAnswer = useCallback(
    async (value: ReviewAnswerValue) => {
      if (!sitting || !currentItem || saving) return;
      clearAdvanceTimer();
      setPendingSelection(value);
      setSaving(true);
      setSaveError(null);
      setInlineNotice(null);

      const secondsOnItem = Math.max(1, Math.round((Date.now() - itemStartedAtRef.current) / 1000));
      const trimmedNote = noteDraft.trim().slice(0, MAX_NOTE_LENGTH);

      try {
        const res = await fetch('/api/cc/review/answer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            sittingId: sitting.sittingId,
            queue: sitting.queue,
            itemId: currentItem.itemId,
            value,
            ...(trimmedNote ? { note: trimmedNote } : {}),
            secondsOnItem,
          }),
        });

        if (res.status === 409) {
          setSaving(false);
          setSaveFailures(0);
          setInlineNotice('Someone else just answered this one');
          advanceTimerRef.current = setTimeout(() => {
            moveToIndex(currentIndex + 1);
          }, AUTO_ADVANCE_DELAY_MS);
          return;
        }

        if (!res.ok) {
          setSaving(false);
          setSaveError("Not saved: the review service didn't answer");
          setSaveFailures((prev) => prev + 1);
          return;
        }

        setSaving(false);
        setSaveFailures(0);
        setSaveError(null);
        setAnswersByItemId((prev) => ({
          ...prev,
          [currentItem.itemId]: { value, note: trimmedNote },
        }));

        // §2.3: Auto-advance ONLY after the server confirms the save (~150 ms)
        advanceTimerRef.current = setTimeout(() => {
          moveToIndex(currentIndex + 1);
        }, AUTO_ADVANCE_DELAY_MS);
      } catch {
        setSaving(false);
        setSaveError("Not saved: the review service didn't answer");
        setSaveFailures((prev) => prev + 1);
      }
    },
    [clearAdvanceTimer, currentIndex, currentItem, moveToIndex, noteDraft, saving, sitting]
  );

  const submitSkip = useCallback(async () => {
    if (!sitting || !currentItem || !unshowable || saving) return;
    clearAdvanceTimer();
    setSaving(true);
    setSaveError(null);
    setInlineNotice(null);

    try {
      const res = await fetch('/api/cc/review/skip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sittingId: sitting.sittingId,
          queue: sitting.queue,
          itemId: currentItem.itemId,
          reason: unshowable.skipReason,
        }),
      });
      if (!res.ok) {
        setSaving(false);
        setSaveError("Not saved: the review service didn't answer");
        setSaveFailures((prev) => prev + 1);
        return;
      }
      setSaving(false);
      setSaveFailures(0);
      setSkippedItemIds((prev) => ({ ...prev, [currentItem.itemId]: true }));
      advanceTimerRef.current = setTimeout(() => {
        moveToIndex(currentIndex + 1);
      }, AUTO_ADVANCE_DELAY_MS);
    } catch {
      setSaving(false);
      setSaveError("Not saved: the review service didn't answer");
      setSaveFailures((prev) => prev + 1);
    }
  }, [clearAdvanceTimer, currentIndex, currentItem, moveToIndex, saving, sitting, unshowable]);

  const canGoForward = useMemo(() => {
    if (!currentItem) return false;
    return Boolean(answersByItemId[currentItem.itemId] || skippedItemIds[currentItem.itemId]);
  }, [answersByItemId, currentItem, skippedItemIds]);

  // §2.3 Keyboard shortcuts: Y/N/U answer, . focus note, Esc leave note, ← back, → forward (answered only), ? shortcuts, Enter retry on error
  useEffect(() => {
    if (phase !== 'reviewing') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as { tagName?: string; isContentEditable?: boolean } | null;
      const inTextInput =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || Boolean(target?.isContentEditable);

      if (inTextInput) {
        if (e.key === 'Escape') {
          e.preventDefault();
          noteInputRef.current?.blur();
        }
        return;
      }

      if (e.key === '?') {
        e.preventDefault();
        setShowShortcuts((prev) => !prev);
        return;
      }
      if (e.key === '.') {
        e.preventDefault();
        noteInputRef.current?.focus();
        return;
      }
      if (e.key === 'ArrowLeft') {
        if (currentIndex > 0 && !saving) {
          e.preventDefault();
          moveToIndex(currentIndex - 1);
        }
        return;
      }
      if (e.key === 'ArrowRight') {
        if (canGoForward && currentIndex + 1 < totalInSitting && !saving) {
          e.preventDefault();
          moveToIndex(currentIndex + 1);
        }
        return;
      }
      if (e.key === 'Enter' && saveError && pendingSelection && !saving) {
        e.preventDefault();
        void submitAnswer(pendingSelection);
        return;
      }

      if (unshowable || saving) return;
      const lower = e.key.toLowerCase();
      if (lower === 'y') {
        e.preventDefault();
        void submitAnswer('yes');
      } else if (lower === 'n') {
        e.preventDefault();
        void submitAnswer('no');
      } else if (lower === 'u') {
        e.preventDefault();
        void submitAnswer('unsure');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    canGoForward,
    currentIndex,
    moveToIndex,
    pendingSelection,
    phase,
    saveError,
    saving,
    submitAnswer,
    totalInSitting,
    unshowable,
  ]);

  // §4.2 Loading: request-card and diff-card shaped skeletons with titles kept (never a spinner page, never "0 of 5")
  if (phase === 'loading') {
    return (
      <div className="mx-auto max-w-4xl space-y-5" data-testid="review-loading">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-xl font-semibold text-foreground">Review</h1>
          <span className="text-xs text-muted-foreground">Loading sitting…</span>
        </div>
        <section className="rounded-xl border border-border bg-card p-5 space-y-3">
          <h2 className="text-sm font-semibold text-foreground">Request</h2>
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </section>
        <section className="rounded-xl border border-border bg-card p-5 space-y-3">
          <h2 className="text-sm font-semibold text-foreground">The change</h2>
          <Skeleton className="h-5 w-64" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </section>
      </div>
    );
  }

  // §1 & §4.2 Not a reviewer: one calm line, never a raw 403
  if (phase === 'not_reviewer') {
    return (
      <div className="mx-auto max-w-2xl py-8 space-y-4" data-testid="review-not-reviewer">
        <h1 className="text-xl font-semibold text-foreground">Review</h1>
        <section className="rounded-xl border border-border bg-card p-6 space-y-3">
          <p className="text-sm text-foreground">
            You aren&apos;t a reviewer for this kit. Ask {escapeInvisibleChars(notReviewerAsk)} to add you.
          </p>
          <div>
            <Link to="/" className="text-xs font-medium text-link underline-offset-4 hover:underline">
              Back to Home
            </Link>
          </div>
        </section>
      </div>
    );
  }

  // §4.3 Load error: "Couldn't load reviews" + Retry + real reason behind "Show details", nothing renders as 0
  if (phase === 'load_error') {
    return (
      <div className="mx-auto max-w-2xl py-8 space-y-4" data-testid="review-load-error">
        <h1 className="text-xl font-semibold text-foreground">Review</h1>
        <KitBanner
          variant="risk"
          title="Couldn't load reviews"
          action={
            <Button type="button" variant="outline" size="sm" onClick={() => void loadSitting(false)}>
              Retry
            </Button>
          }
        >
          <p className="text-xs">The review queue couldn&apos;t be read right now.</p>
          {loadErrorDetail && (
            <details className="mt-2 text-xs">
              <summary className="cursor-pointer font-medium text-foreground">Show details</summary>
              <p className="mt-1 font-mono break-words text-muted-foreground">
                {escapeInvisibleChars(loadErrorDetail)}
              </p>
            </details>
          )}
        </KitBanner>
      </div>
    );
  }

  // §4.2 Empty: "Nothing to review right now." + optional next sample note, never an empty table
  if (phase === 'empty' || !sitting) {
    return (
      <div className="mx-auto max-w-2xl py-8 space-y-4" data-testid="review-empty">
        <h1 className="text-xl font-semibold text-foreground">Review</h1>
        <section className="rounded-xl border border-border bg-card p-6 space-y-2.5">
          <p className="text-sm font-medium text-foreground">Nothing to review right now.</p>
          {sitting?.nextSampleNote && (
            <p className="text-xs text-muted-foreground">{escapeInvisibleChars(sitting.nextSampleNote)}</p>
          )}
          <div className="pt-2">
            <Link to="/" className="text-xs font-medium text-link underline-offset-4 hover:underline">
              Back to Home
            </Link>
          </div>
        </section>
      </div>
    );
  }

  // §2.1 Start screen (before a sitting): one heading, count + "about N minutes" + basis, honesty line, team week goal, ONE navy "Start" button
  if (phase === 'start') {
    const estimateText = sitting.estimateMinutes !== null ? `, about ${count(sitting.estimateMinutes)} minutes` : '';
    return (
      <div className="mx-auto max-w-2xl py-8 space-y-5" data-testid="review-start">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Review</h1>
          <p className="text-sm text-muted-foreground">Does each change do what was asked?</p>
        </div>

        <section className="rounded-xl border border-border bg-card p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="text-base font-semibold text-foreground" data-testid="review-start-count">
                {count(totalInSitting)} {totalInSitting === 1 ? 'review' : 'reviews'}
                {estimateText}
              </p>
              <p className="text-xs text-muted-foreground" data-testid="review-estimate-basis">
                {formatEstimateBasisNote(sitting.estimateBasis)}
              </p>
            </div>
            <Button type="button" variant="default" data-testid="review-start-btn" onClick={handleStart}>
              Start
            </Button>
          </div>

          <p className="text-xs leading-relaxed text-foreground border-t border-rule pt-4">
            You&apos;ll see the request and the change. You won&apos;t see which setup made it or how it was graded.
          </p>

          <p className="text-xs text-muted-foreground" data-testid="review-week-progress">
            This week: {count(sitting.week.done)} of {count(sitting.week.target)} done (team)
          </p>
        </section>
      </div>
    );
  }

  // §2.5 Done screen: no navy button, never shows agreement score, "Start another 5" outline button only if more pending
  if (phase === 'done') {
    const suiteText = sitting.suiteLabel ? `"${escapeInvisibleChars(sitting.suiteLabel)}"` : 'this suite';
    const nextBatchSize = Math.min(DEFAULT_SITTING_SIZE, remainingPendingAfterSitting);
    return (
      <div className="mx-auto max-w-2xl py-8 space-y-5" data-testid="review-done">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Review</h1>
        <section className="rounded-xl border border-border bg-card p-6 space-y-4">
          <div className="space-y-1.5">
            <p className="text-base font-semibold text-foreground" data-testid="review-done-headline">
              Done: {count(reviewedCount)} reviewed in {formatSittingDuration(sittingDoneElapsedMs)}. Thank you.
            </p>
            <p className="text-xs text-muted-foreground">
              Your answers go into the next grader-agreement figure for {suiteText}.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 pt-1">
            {nextBatchSize > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="review-start-another"
                onClick={() => void loadSitting(true)}
              >
                Start another {count(nextBatchSize)}
              </Button>
            )}
            <Link to="/" className="text-xs font-medium text-link underline-offset-4 hover:underline">
              Back to Home
            </Link>
          </div>
        </section>
      </div>
    );
  }

  // §2.2 One item per screen: progress for this sitting only + Request card + Change card + sticky bottom answer bar
  const itemPosition = currentIndex + 1;
  const progressPct = totalInSitting > 0 ? Math.min(100, Math.round((itemPosition / totalInSitting) * 100)) : 0;
  const existingAnswer = currentItem ? (answersByItemId[currentItem.itemId]?.value ?? null) : null;
  const activeChoice = pendingSelection ?? existingAnswer;

  return (
    <div className="mx-auto max-w-4xl space-y-4 pb-32" data-testid="review-item-screen">
      {/* Polite screen-reader live region announcing sitting progress (§2.3) */}
      <div role="status" aria-live="polite" className="sr-only" data-testid="review-live-region">
        {liveAnnouncement}
      </div>

      {/* Progress bar for THIS sitting only, never the backlog (§2.2) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-foreground">Review</h1>
        <div className="flex items-center gap-3">
          <span className="text-xs font-medium tabular-nums text-foreground" data-testid="review-progress-text">
            {count(itemPosition)} of {count(totalInSitting)}
          </span>
          <div
            className="h-1.5 w-24 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={1}
            aria-valuemax={totalInSitting}
            aria-valuenow={itemPosition}
            aria-label={`Item ${itemPosition} of ${totalInSitting}`}
          >
            <div className="h-full rounded-full bg-foreground transition-all" style={{ width: `${progressPct}%` }} />
          </div>
          <Button type="button" variant="outline" size="sm" data-testid="review-pause-btn" onClick={finishSitting}>
            Pause
          </Button>
        </div>
      </div>

      {/* Card 1: Request (plain text with line breaks kept, repo name only — NO task slug or name, §2.2 & §5) */}
      {currentItem && (
        <section className="rounded-xl border border-border bg-card p-5 space-y-2" data-testid="review-request-card">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2
              ref={requestHeadingRef}
              tabIndex={-1}
              className="text-sm font-semibold text-foreground focus:outline-none focus-visible:outline-2 focus-visible:outline-ring rounded"
              data-testid="review-request-heading"
            >
              Request
            </h2>
            <span className="font-mono text-xs text-muted-foreground" data-testid="review-repo-name">
              repo: {escapeInvisibleChars(currentItem.repo)}
            </span>
          </div>
          <p
            className="whitespace-pre-wrap text-sm leading-relaxed text-foreground break-words"
            data-testid="review-request-text"
          >
            {escapeInvisibleChars(currentItem.request)}
          </p>
        </section>
      )}

      {/* Card 2: The change (readable neutral diff OR unshowable message + Skip, §2.4 & §4.2) */}
      {currentItem && unshowable ? (
        <section className="rounded-xl border border-border bg-card p-5 space-y-3" data-testid="review-unshowable-card">
          <p className="text-sm text-foreground">{unshowable.message}</p>
          <p className="text-xs text-muted-foreground">
            Skipping returns this item to the pool with the reason recorded; it is not counted as an answer.
          </p>
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              data-testid="review-skip-btn"
              onClick={() => void submitSkip()}
            >
              Skip
            </Button>
          </div>
        </section>
      ) : currentItem ? (
        <ReviewDiffViewer files={currentItem.change.files} totalChanged={currentItem.change.totalChanged} />
      ) : null}

      {/* Sticky bottom answer bar (§2.2, §2.3, §4.3): three equal outline buttons, NONE navy, NONE preselected */}
      <div
        className="sticky bottom-0 z-10 rounded-xl border border-border bg-card/95 backdrop-blur-xs px-4 py-3.5 shadow-sm space-y-2.5"
        data-testid="review-answer-bar"
      >
        {inlineNotice && (
          <div
            role="status"
            data-testid="review-inline-notice"
            className="rounded-md border border-border bg-muted/50 px-3 py-1.5 text-xs text-foreground"
          >
            {inlineNotice}
          </div>
        )}

        {saveError && (
          <div
            role="alert"
            data-testid="review-save-error"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive-line bg-destructive-subtle px-3 py-2 text-xs text-foreground"
          >
            <div className="space-y-0.5">
              <p className="font-medium">{saveError}</p>
              {saveFailures >= SAVE_FAILURE_PAUSE_THRESHOLD && (
                <p data-testid="review-save-pause-hint" className="text-muted-foreground">
                  Pause and come back later. Your earlier answers are saved.
                </p>
              )}
            </div>
            {pendingSelection && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                data-testid="review-retry-save-btn"
                onClick={() => void submitAnswer(pendingSelection)}
              >
                Retry
              </Button>
            )}
          </div>
        )}

        <p className="text-xs font-medium text-foreground">{escapeInvisibleChars(sitting.question.text)}</p>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Review answer choices">
            {(
              [
                { value: 'yes', label: 'Yes', keyHint: 'Y' },
                { value: 'no', label: 'No', keyHint: 'N' },
                { value: 'unsure', label: 'Unsure', keyHint: 'U' },
              ] as const
            ).map((opt) => {
              const selected = activeChoice === opt.value;
              return (
                <Button
                  key={opt.value}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={saving || Boolean(unshowable)}
                  aria-pressed={selected}
                  data-testid={`review-answer-${opt.value}`}
                  onClick={() => void submitAnswer(opt.value)}
                  className={cn(
                    'min-w-[84px] justify-between gap-2',
                    selected && 'border-foreground bg-muted font-semibold'
                  )}
                >
                  <span>{opt.label}</span>
                  <kbd className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {opt.keyHint}
                  </kbd>
                </Button>
              );
            })}
          </div>

          <div className="flex flex-1 min-w-[200px] items-center gap-2">
            <input
              ref={noteInputRef}
              type="text"
              maxLength={MAX_NOTE_LENGTH}
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              placeholder="Add a note (optional)"
              aria-label="Add a note (optional)"
              data-testid="review-note-input"
              className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
            <span
              className="hidden sm:inline-flex shrink-0 items-center rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
              title="Press . to focus note"
            >
              .
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-2">
            {currentIndex > 0 && (
              <button
                type="button"
                data-testid="review-prev-btn"
                disabled={saving}
                onClick={() => moveToIndex(currentIndex - 1)}
                className="text-link underline-offset-4 hover:underline cursor-pointer"
              >
                ← Previous
              </button>
            )}
            {canGoForward && currentIndex + 1 < totalInSitting && (
              <button
                type="button"
                data-testid="review-next-btn"
                disabled={saving}
                onClick={() => moveToIndex(currentIndex + 1)}
                className="text-link underline-offset-4 hover:underline cursor-pointer"
              >
                Next →
              </button>
            )}
          </div>
          <button
            type="button"
            data-testid="review-shortcuts-toggle"
            onClick={() => setShowShortcuts((prev) => !prev)}
            className="text-muted-foreground hover:text-foreground cursor-pointer"
          >
            {showShortcuts ? 'Hide shortcuts (?)' : 'Shortcuts (?)'}
          </button>
        </div>

        {showShortcuts && (
          <p
            data-testid="review-shortcuts-legend"
            className="border-t border-rule pt-2 font-mono text-[11px] text-muted-foreground"
          >
            Y Yes · N No · U Unsure · . Note · Esc Leave note · ← Previous · → Next · ? Shortcuts
          </p>
        )}
      </div>
    </div>
  );
}
