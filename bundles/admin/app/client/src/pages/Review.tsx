import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, Skeleton } from '@databricks/appkit-ui/react';
import { ReviewDiffViewer } from '@/components/ReviewDiffViewer';
import { KitBanner } from '@/components/kit/KitBanner';
import { count, escapeInvisibleChars } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  DEFAULT_QUESTION_PROMPT,
  DEFAULT_REVIEW_QUEUE,
  DEFAULT_SITTING_SIZE,
  DEFAULT_START_HEADING,
  HIDDEN_CONFIG_FILE_LABEL,
  MAX_NOTE_LENGTH,
  REVIEW_ANSWER_ACTION,
  REVIEW_REASON_TAGS,
  REVIEW_SCALE_OPTIONS,
  REVIEW_SKIP_ACTION,
  REVIEW_UNSURE_OPTION,
  answerOpensReasons,
  type BlindReviewItem,
  type ReviewAnswerValue,
  type ReviewNotReviewerResponse,
  type ReviewReasonTagId,
  type ReviewSittingResponse,
  type ReviewSkipReason,
} from '../../../shared/review-types';

const AUTO_ADVANCE_DELAY_MS = 150;
const CONFLICT_ADVANCE_DELAY_MS = 1800; // S3: readable 409 notice, never a 150 ms flash
const SAVE_FAILURE_PAUSE_THRESHOLD = 3;

/**
 * Shared class applied identically to all five answer buttons (4 levels + Unsure) so computed
 * styles, border, fill, text color, padding, and width match strictly (§2.2, §5, §7).
 */
export const REVIEW_ANSWER_BUTTON_CLASS =
  'h-auto min-h-8 sm:min-h-11 w-full justify-between gap-1.5 sm:gap-2 px-2 py-1 sm:px-3 sm:py-2 text-left text-[11px] leading-tight sm:text-xs font-normal whitespace-normal border-border bg-card text-foreground';

type ScreenPhase = 'loading' | 'not_reviewer' | 'load_error' | 'empty' | 'start' | 'reviewing' | 'done';

interface SavedAnswerEntry {
  value: ReviewAnswerValue;
  reasons: ReviewReasonTagId[];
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
    (f) =>
      f.binary ||
      f.path === HIDDEN_CONFIG_FILE_LABEL ||
      Boolean(f.patch && f.patch.trim().length > 0) ||
      f.status === 'R' ||
      f.status === 'D'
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

function sameReasons(a: readonly ReviewReasonTagId[], b: readonly ReviewReasonTagId[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function mapDigitKeyToScaleValue(e: KeyboardEvent): ReviewAnswerValue | null {
  if (e.key === '1' || e.code === 'Digit1' || e.code === 'Numpad1') return 'as_is';
  if (e.key === '2' || e.code === 'Digit2' || e.code === 'Numpad2') return 'small_fixes';
  if (e.key === '3' || e.code === 'Digit3' || e.code === 'Numpad3') return 'rework';
  if (e.key === '4' || e.code === 'Digit4' || e.code === 'Numpad4') return 'wrong';
  return null;
}

const REASON_BY_KEY: Readonly<Record<string, ReviewReasonTagId>> = {
  a: 'wrong_behavior',
  b: 'incomplete',
  c: 'broke_other',
  d: 'ignores_standards',
  e: 'security_data',
  f: 'other',
};

/**
 * Blind human review flow (`/review`, spec §1–§7, R6–R9, Contract v3):
 * - Calls ONLY `/api/cc/review/*` endpoints so non-admin reviewers can use it directly.
 * - Never displays setup/arm, grader verdict, judge answer, task slug, agent summary,
 *   cutoff (`accept`/`strict`), binary mapping, or reviewer agreement scores.
 * - Five equal outline buttons (4 ordered levels + Unsure after a wider gap), none navy and none preselected.
 * - `1` (`as_is`) and `U` (`unsure`) save in one keystroke; `2`-`4` open the optional reason row (`a`-`f`)
 *   and save on `Enter`, the same number again, or leaving the item.
 * - Auto-advances ~150 ms ONLY after server confirms save; stays on item with Retry focused on failure.
 */
export function ReviewPage() {
  const [searchParams] = useSearchParams();
  const queueParam = searchParams.get('queue')?.trim() || DEFAULT_REVIEW_QUEUE;

  const [phase, setPhase] = useState<ScreenPhase>('loading');
  const [sitting, setSitting] = useState<ReviewSittingResponse | null>(null);
  const [notReviewerAsk, setNotReviewerAsk] = useState<string>('your Command Center admin');
  const [notReviewerGroup, setNotReviewerGroup] = useState<string | null>(null);
  const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null);
  const [metaUnavailable, setMetaUnavailable] = useState(false);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [answersByItemId, setAnswersByItemId] = useState<Record<string, SavedAnswerEntry>>({});
  const [skippedItemIds, setSkippedItemIds] = useState<Record<string, boolean>>({});
  const [conflictedItemIds, setConflictedItemIds] = useState<Record<string, boolean>>({});
  const [selectedLevel, setSelectedLevel] = useState<ReviewAnswerValue | null>(null);
  const [selectedReasons, setSelectedReasons] = useState<ReviewReasonTagId[]>([]);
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
  const startButtonRef = useRef<HTMLButtonElement | null>(null);
  const requestHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const doneHeadlineRef = useRef<HTMLHeadingElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advancingRef = useRef<boolean>(false);

  const clearAdvanceTimer = useCallback(() => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    advancingRef.current = false;
  }, []);

  useEffect(() => clearAdvanceTimer, [clearAdvanceTimer]);

  const loadSitting = useCallback(
    async (autoStartAfterLoad = false) => {
      clearAdvanceTimer();
      setPhase('loading');
      setLoadErrorDetail(null);
      setMetaUnavailable(false);
      setSaveError(null);
      setSaveFailures(0);
      setInlineNotice(null);
      setSelectedLevel(null);
      setSelectedReasons([]);
      setNoteDraft('');
      setAnswersByItemId({});
      setSkippedItemIds({});
      setConflictedItemIds({});
      setCurrentIndex(0);

      try {
        const res = await fetch(
          `/api/cc/review/sitting?queue=${encodeURIComponent(queueParam)}&size=${DEFAULT_SITTING_SIZE}`,
          { headers: { Accept: 'application/json' } }
        );
        if (res.status === 403) {
          let ask = 'your Command Center admin';
          let group: string | null = null;
          try {
            const body = (await res.json()) as Partial<ReviewNotReviewerResponse>;
            if (typeof body.ask === 'string' && body.ask.trim()) ask = body.ask.trim();
            if (typeof body.reviewersGroup === 'string' && body.reviewersGroup.trim()) {
              group = body.reviewersGroup.trim();
            }
          } catch {
            // Keep default contact text
          }
          setNotReviewerAsk(ask);
          setNotReviewerGroup(group);
          setSitting(null);
          setPhase('not_reviewer');
          return;
        }
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          let isMetaUnavailable = false;
          try {
            const body = (await res.json()) as { error?: unknown; reason?: unknown };
            if (typeof body.error === 'string' && body.error.trim()) detail = body.error.trim();
            if (body.reason === 'meta_unavailable') isMetaUnavailable = true;
          } catch {
            // Keep HTTP status detail
          }
          setMetaUnavailable(isMetaUnavailable);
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
  const skippedCount = useMemo(() => Object.keys(skippedItemIds).length, [skippedItemIds]);
  const conflictedCount = useMemo(() => Object.keys(conflictedItemIds).length, [conflictedItemIds]);
  const allConflicted = reviewedCount === 0 && conflictedCount > 0 && skippedCount === 0;

  const remainingPendingAfterSitting =
    typeof sitting?.pendingCount === 'number'
      ? Math.max(0, sitting.pendingCount - reviewedCount - skippedCount - conflictedCount)
      : totalInSitting >= DEFAULT_SITTING_SIZE
        ? DEFAULT_SITTING_SIZE
        : 0;

  const doneHeadlineText = useMemo(() => {
    if (allConflicted) {
      return 'Others answered these first. Nothing from this sitting was needed.';
    }
    if (reviewedCount === 0) {
      return 'Sitting ended. No answers were recorded in this sitting.';
    }
    return `Done: ${count(reviewedCount)} reviewed in ${formatSittingDuration(sittingDoneElapsedMs)}. Thank you.`;
  }, [allConflicted, reviewedCount, sittingDoneElapsedMs]);

  // K1: Focus Start on load; S4: focus request heading on item advance & Done headline on finish.
  useEffect(() => {
    if (phase === 'start') {
      startButtonRef.current?.focus();
    } else if (phase === 'reviewing') {
      requestHeadingRef.current?.focus();
    } else if (phase === 'done') {
      doneHeadlineRef.current?.focus();
    }
  }, [phase, currentIndex]);

  // S4: Focus Retry button when save fails so focus never drops to <body>.
  useEffect(() => {
    if (phase === 'reviewing' && saveError) {
      retryButtonRef.current?.focus();
    }
  }, [phase, saveError, saveFailures]);

  const finishSitting = useCallback(() => {
    clearAdvanceTimer();
    const elapsed = sittingStartedAtMs !== null ? Math.max(60_000, Date.now() - sittingStartedAtMs) : 60_000;
    setSittingDoneElapsedMs(elapsed);
    setPhase('done');
  }, [clearAdvanceTimer, sittingStartedAtMs]);

  const moveToIndex = useCallback(
    (nextIdx: number) => {
      clearAdvanceTimer();
      if (!sitting) return;
      if (nextIdx >= sitting.items.length) {
        finishSitting();
        return;
      }
      const clamped = Math.max(0, nextIdx);
      const nextItem = sitting.items[clamped];
      const prior = nextItem ? answersByItemId[nextItem.itemId] : undefined;
      setCurrentIndex(clamped);
      setSelectedLevel(prior?.value ?? null);
      setSelectedReasons(prior?.reasons ? [...prior.reasons] : []);
      setNoteDraft(prior?.note ?? '');
      setSaveError(null);
      setSaveFailures(0);
      setInlineNotice(null);
      itemStartedAtRef.current = Date.now();
      setLiveAnnouncement(`Item ${clamped + 1} of ${sitting.items.length}`);
      requestHeadingRef.current?.focus();
    },
    [answersByItemId, clearAdvanceTimer, finishSitting, sitting]
  );

  const handleStart = useCallback(() => {
    if (!sitting || sitting.items.length === 0) return;
    const now = Date.now();
    setSittingStartedAtMs(now);
    itemStartedAtRef.current = now;
    setCurrentIndex(0);
    setSelectedLevel(null);
    setSelectedReasons([]);
    setNoteDraft('');
    setSaveError(null);
    setSaveFailures(0);
    setInlineNotice(null);
    setPhase('reviewing');
    setLiveAnnouncement(`Item 1 of ${sitting.items.length}`);
  }, [sitting]);

  const isDirtyDraft = useMemo(() => {
    if (!currentItem || !selectedLevel || !answerOpensReasons(selectedLevel)) return false;
    const prior = answersByItemId[currentItem.itemId];
    const trimmedNote = noteDraft.trim().slice(0, MAX_NOTE_LENGTH);
    if (!prior) return true;
    return prior.value !== selectedLevel || !sameReasons(prior.reasons, selectedReasons) || prior.note !== trimmedNote;
  }, [answersByItemId, currentItem, noteDraft, selectedLevel, selectedReasons]);

  const submitAnswer = useCallback(
    async (
      value: ReviewAnswerValue,
      reasonsToSave: ReviewReasonTagId[],
      options: { afterSave?: 'advance' | 'none' } = {}
    ): Promise<'saved' | 'conflict' | 'failed'> => {
      if (!sitting || !currentItem || saving || advancingRef.current) return 'failed';
      const afterSave = options.afterSave ?? 'advance';
      clearAdvanceTimer();
      setSelectedLevel(value);
      const effectiveReasons = answerOpensReasons(value) ? reasonsToSave : [];
      if (!answerOpensReasons(value)) {
        setSelectedReasons([]);
      }
      setSaving(true);
      setSaveError(null);
      setInlineNotice(null);

      const secondsOnItem = Math.max(1, Math.round((Date.now() - itemStartedAtRef.current) / 1000));
      const trimmedNote = noteDraft.trim().slice(0, MAX_NOTE_LENGTH);

      try {
        const res = await fetch('/api/cc/review/answer', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-CC-Action': REVIEW_ANSWER_ACTION,
          },
          body: JSON.stringify({
            sittingId: sitting.sittingId,
            queue: sitting.queue,
            itemId: currentItem.itemId,
            value,
            ...(effectiveReasons.length > 0 ? { reasons: effectiveReasons } : {}),
            ...(trimmedNote ? { note: trimmedNote } : {}),
            secondsOnItem,
          }),
        });

        if (res.status === 409) {
          setSaving(false);
          setSaveFailures(0);
          setConflictedItemIds((prev) => ({ ...prev, [currentItem.itemId]: true }));
          const notice = 'Someone else just answered this one';
          setInlineNotice(notice);
          setLiveAnnouncement(notice);
          if (afterSave === 'advance') {
            advancingRef.current = true;
            advanceTimerRef.current = setTimeout(() => {
              moveToIndex(currentIndex + 1);
            }, CONFLICT_ADVANCE_DELAY_MS);
          }
          return 'conflict';
        }

        if (!res.ok) {
          setSaving(false);
          const msg = "Not saved: the review service didn't answer";
          setSaveError(msg);
          setSaveFailures((prev) => prev + 1);
          setLiveAnnouncement(msg);
          return 'failed';
        }

        setSaving(false);
        setSaveFailures(0);
        setSaveError(null);
        setAnswersByItemId((prev) => ({
          ...prev,
          [currentItem.itemId]: { value, reasons: [...effectiveReasons], note: trimmedNote },
        }));

        // §2.3: Auto-advance ONLY after the server confirms the save (~150 ms)
        if (afterSave === 'advance') {
          advancingRef.current = true;
          advanceTimerRef.current = setTimeout(() => {
            moveToIndex(currentIndex + 1);
          }, AUTO_ADVANCE_DELAY_MS);
        }
        return 'saved';
      } catch {
        setSaving(false);
        const msg = "Not saved: the review service didn't answer";
        setSaveError(msg);
        setSaveFailures((prev) => prev + 1);
        setLiveAnnouncement(msg);
        return 'failed';
      }
    },
    [clearAdvanceTimer, currentIndex, currentItem, moveToIndex, noteDraft, saving, sitting]
  );

  /**
   * §2.3: Choosing `1` (`as_is`) or `U` (`unsure`) saves immediately (drops any open reasons).
   * Choosing `2`-`4` opens the reason row on the same item; pressing/clicking the SAME level
   * a second time saves it with its reasons and note.
   */
  const handleChooseOption = useCallback(
    (value: ReviewAnswerValue) => {
      if (saving || advancingRef.current || unshowable) return;
      if (!answerOpensReasons(value)) {
        setSelectedReasons([]);
        void submitAnswer(value, [], { afterSave: 'advance' });
        return;
      }
      if (selectedLevel === value && !saveError) {
        void submitAnswer(value, selectedReasons, { afterSave: 'advance' });
        return;
      }
      setSelectedLevel(value);
      setSaveError(null);
      setInlineNotice(null);
    },
    [saveError, saving, selectedLevel, selectedReasons, submitAnswer, unshowable]
  );

  const toggleReason = useCallback(
    (tagId: ReviewReasonTagId) => {
      if (saving || advancingRef.current) return;
      setSelectedReasons((prev) => (prev.includes(tagId) ? prev.filter((id) => id !== tagId) : [...prev, tagId]));
    },
    [saving]
  );

  /**
   * §2.3: Leaving an item with a chosen but unsaved 2-4 answer (`←`, `→`, or `Pause`)
   * saves it first with its reasons. Only navigates/pauses if save succeeds (or 409).
   */
  const leaveCurrentItem = useCallback(
    async (action: 'back' | 'forward' | 'pause') => {
      if (saving || advancingRef.current) return;
      if (isDirtyDraft && selectedLevel) {
        const outcome = await submitAnswer(selectedLevel, selectedReasons, { afterSave: 'none' });
        if (outcome === 'failed') return;
      }
      if (action === 'back') {
        if (currentIndex > 0) moveToIndex(currentIndex - 1);
      } else if (action === 'forward') {
        if (currentIndex + 1 < totalInSitting) moveToIndex(currentIndex + 1);
      } else {
        finishSitting();
      }
    },
    [
      currentIndex,
      finishSitting,
      isDirtyDraft,
      moveToIndex,
      saving,
      selectedLevel,
      selectedReasons,
      submitAnswer,
      totalInSitting,
    ]
  );

  const submitSkip = useCallback(async () => {
    if (!sitting || !currentItem || !unshowable || saving || advancingRef.current) return;
    clearAdvanceTimer();
    setSaving(true);
    setSaveError(null);
    setInlineNotice(null);

    try {
      const res = await fetch('/api/cc/review/skip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-CC-Action': REVIEW_SKIP_ACTION,
        },
        body: JSON.stringify({
          sittingId: sitting.sittingId,
          queue: sitting.queue,
          itemId: currentItem.itemId,
          reason: unshowable.skipReason,
        }),
      });
      if (!res.ok) {
        setSaving(false);
        const msg = "Not saved: the review service didn't answer";
        setSaveError(msg);
        setSaveFailures((prev) => prev + 1);
        setLiveAnnouncement(msg);
        return;
      }
      setSaving(false);
      setSaveFailures(0);
      setSkippedItemIds((prev) => ({ ...prev, [currentItem.itemId]: true }));
      advancingRef.current = true;
      advanceTimerRef.current = setTimeout(() => {
        moveToIndex(currentIndex + 1);
      }, AUTO_ADVANCE_DELAY_MS);
    } catch {
      setSaving(false);
      const msg = "Not saved: the review service didn't answer";
      setSaveError(msg);
      setSaveFailures((prev) => prev + 1);
      setLiveAnnouncement(msg);
    }
  }, [clearAdvanceTimer, currentIndex, currentItem, moveToIndex, saving, sitting, unshowable]);

  const canGoForward = useMemo(() => {
    if (!currentItem) return false;
    return Boolean(
      answersByItemId[currentItem.itemId] ||
        skippedItemIds[currentItem.itemId] ||
        conflictedItemIds[currentItem.itemId] ||
        isDirtyDraft
    );
  }, [answersByItemId, conflictedItemIds, currentItem, isDirtyDraft, skippedItemIds]);

  const showReasonRow = Boolean(selectedLevel && answerOpensReasons(selectedLevel) && !unshowable);

  // §2.3 & S2 Keyboard shortcuts: 1-4 levels, a-f reasons, Enter save/retry, U unsure, . note, Esc leave note, ←/→ navigate, ? shortcuts
  useEffect(() => {
    if (phase !== 'reviewing') return;
    const onKeyDown = (e: KeyboardEvent) => {
      // S2: ignore auto-repeat, modifier chords, and any key while saving or advancing between items.
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;

      const target = e.target as { tagName?: string; isContentEditable?: boolean } | null;
      const inTextInput =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || Boolean(target?.isContentEditable);

      if (inTextInput) {
        if (e.key === 'Escape') {
          e.preventDefault();
          noteInputRef.current?.blur();
          requestHeadingRef.current?.focus();
        }
        return;
      }

      if (e.key === '?') {
        e.preventDefault();
        setShowShortcuts((prev) => !prev);
        return;
      }

      if (saving || advancingRef.current) return;

      if (e.key === '.') {
        e.preventDefault();
        noteInputRef.current?.focus();
        return;
      }
      if (e.key === 'ArrowLeft') {
        if (currentIndex > 0) {
          e.preventDefault();
          void leaveCurrentItem('back');
        }
        return;
      }
      if (e.key === 'ArrowRight') {
        if (canGoForward && currentIndex + 1 < totalInSitting) {
          e.preventDefault();
          void leaveCurrentItem('forward');
        }
        return;
      }

      if (e.key === 'Enter') {
        if (saveError && selectedLevel) {
          e.preventDefault();
          void submitAnswer(selectedLevel, selectedReasons, { afterSave: 'advance' });
          return;
        }
        if (showReasonRow && selectedLevel) {
          e.preventDefault();
          void submitAnswer(selectedLevel, selectedReasons, { afterSave: 'advance' });
          return;
        }
        return;
      }

      if (unshowable) return;

      const digitLevel = mapDigitKeyToScaleValue(e);
      if (digitLevel) {
        e.preventDefault();
        handleChooseOption(digitLevel);
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === 'u') {
        e.preventDefault();
        handleChooseOption('unsure');
        return;
      }

      if (showReasonRow && lower in REASON_BY_KEY) {
        e.preventDefault();
        toggleReason(REASON_BY_KEY[lower]);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    canGoForward,
    currentIndex,
    handleChooseOption,
    leaveCurrentItem,
    phase,
    saveError,
    saving,
    selectedLevel,
    selectedReasons,
    showReasonRow,
    submitAnswer,
    toggleReason,
    totalInSitting,
    unshowable,
  ]);

  const effectiveLiveAnnouncement = phase === 'done' ? doneHeadlineText : liveAnnouncement;
  const liveRegion = (
    <div role="status" aria-live="polite" className="sr-only" data-testid="review-live-region">
      {effectiveLiveAnnouncement}
    </div>
  );

  // §4.2 Loading: request-card and diff-card shaped skeletons with titles kept (never a spinner page, never "0 of 5")
  if (phase === 'loading') {
    return (
      <div className="mx-auto max-w-4xl space-y-5" data-testid="review-loading">
        {liveRegion}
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
        {liveRegion}
        <h1 className="text-xl font-semibold text-foreground">Review</h1>
        <section className="rounded-xl border border-border bg-card p-6 space-y-3">
          <p className="text-sm text-foreground">
            You aren&apos;t a reviewer for this kit. Ask {escapeInvisibleChars(notReviewerAsk)} to add you
            {notReviewerGroup ? (
              <>
                {' '}
                to <code className="font-mono text-xs">{escapeInvisibleChars(notReviewerGroup)}</code>
              </>
            ) : null}
            .
          </p>
          <p className="text-xs text-muted-foreground" data-testid="review-blinding-note">
            Blind review uses the dedicated reviewers group (
            <code className="font-mono">
              {escapeInvisibleChars(notReviewerGroup ?? 'cap-reviewers-<workspace_id>-<env>')}
            </code>
            ). Strict blinding needs a reviewers group with no workspace admins, eval readers, or review-key secret
            owner.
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

  // §4.3 Load error / v4.1 fail-closed meta unavailable
  if (phase === 'load_error') {
    return (
      <div className="mx-auto max-w-2xl py-8 space-y-4" data-testid="review-load-error">
        {liveRegion}
        <h1 className="text-xl font-semibold text-foreground">Review</h1>
        <KitBanner
          variant="risk"
          title={metaUnavailable ? "Reviews aren't available right now" : "Couldn't load reviews"}
          action={
            <Button type="button" variant="outline" size="sm" onClick={() => void loadSitting(false)}>
              Retry
            </Button>
          }
        >
          <p className="text-xs">
            {metaUnavailable
              ? 'Review metadata could not be verified right now. Try again in a moment.'
              : "The review queue couldn't be read right now."}
          </p>
          {loadErrorDetail && !metaUnavailable && (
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
        {liveRegion}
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

  // §2.1 Start screen: one heading, count + "about N minutes" (only if known), honesty line, team week goal, ONE navy "Start" button (focused on load per K1)
  if (phase === 'start') {
    const isDefaultPrompt = sitting.question.text.trim() === DEFAULT_QUESTION_PROMPT;
    const startTitle = isDefaultPrompt
      ? 'Review'
      : sitting.suiteLabel
        ? `Review: ${escapeInvisibleChars(sitting.suiteLabel)}`
        : 'Review';
    const estimateText =
      typeof sitting.estimateMinutes === 'number' && sitting.estimateMinutes > 0
        ? `, about ${count(sitting.estimateMinutes)} minutes`
        : '';

    return (
      <div className="mx-auto max-w-2xl py-8 space-y-5" data-testid="review-start">
        {liveRegion}
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">{startTitle}</h1>
          {isDefaultPrompt && <p className="text-sm text-muted-foreground">{DEFAULT_START_HEADING}</p>}
        </div>

        <section className="rounded-xl border border-border bg-card p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="text-base font-semibold text-foreground" data-testid="review-start-count">
                {count(totalInSitting)} {totalInSitting === 1 ? 'review' : 'reviews'}
                {estimateText}
              </p>
              {estimateText && (
                <p className="text-xs text-muted-foreground" data-testid="review-estimate-basis">
                  {formatEstimateBasisNote(sitting.estimateBasis)}
                </p>
              )}
            </div>
            <Button
              ref={startButtonRef}
              type="button"
              variant="default"
              data-testid="review-start-btn"
              onClick={handleStart}
            >
              Start
            </Button>
          </div>

          <p className="text-xs leading-relaxed text-foreground border-t border-rule pt-4">
            You&apos;ll see the request and the change. You won&apos;t see which setup made it or how it was graded.
          </p>

          <p className="text-xs text-muted-foreground" data-testid="review-week-progress">
            This week: {count(sitting.week.done)} of {count(sitting.week.target)} done (team)
          </p>

          <p className="text-xs text-muted-foreground" data-testid="review-start-blinding-help">
            Strict blinding needs a dedicated reviewers group (
            <code className="font-mono">cap-reviewers-&lt;workspace_id&gt;-&lt;env&gt;</code>) with no workspace admins,
            eval readers, or review-key secret owner.
          </p>
        </section>
      </div>
    );
  }

  // §2.5 Done screen: no navy button, never shows agreement score, S3 honest all-409 copy, S4 focus + live region
  if (phase === 'done') {
    const suiteText = sitting.suiteLabel ? `"${escapeInvisibleChars(sitting.suiteLabel)}"` : 'this suite';
    const nextBatchSize = Math.min(DEFAULT_SITTING_SIZE, remainingPendingAfterSitting);
    return (
      <div className="mx-auto max-w-2xl py-8 space-y-5" data-testid="review-done">
        {liveRegion}
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Review</h1>
        <section className="rounded-xl border border-border bg-card p-6 space-y-4">
          <div className="space-y-1.5">
            <h2
              ref={doneHeadlineRef}
              tabIndex={-1}
              className="text-base font-semibold text-foreground outline-none focus-visible:underline"
              data-testid="review-done-headline"
            >
              {doneHeadlineText}
            </h2>
            {reviewedCount > 0 && (
              <p className="text-xs text-muted-foreground" data-testid="review-done-subline">
                Your answers go into the next grader-agreement figure for {suiteText}.
              </p>
            )}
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

  // §2.2 One item per screen: progress bar for THIS sitting only, Request card, Change card, sticky 4-level answer bar
  const progressPct = totalInSitting > 0 ? Math.round(((currentIndex + 1) / totalInSitting) * 100) : 0;

  return (
    <div className="mx-auto max-w-5xl space-y-4 pb-6" data-testid="review-item-screen">
      {liveRegion}

      {/* Top progress strip for THIS sitting only (§2.2) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold text-foreground">Review</h1>
        <div className="flex items-center gap-3">
          <span className="text-xs font-medium tabular-nums text-foreground" data-testid="review-progress-text">
            {count(currentIndex + 1)} of {count(totalInSitting)}
          </span>
          <div
            className="h-1.5 w-24 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label="Sitting progress"
            aria-valuenow={currentIndex + 1}
            aria-valuemin={1}
            aria-valuemax={totalInSitting}
          >
            <div className="h-full bg-foreground/70 transition-all" style={{ width: `${progressPct}%` }} />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="review-pause-btn"
            disabled={saving}
            onClick={() => void leaveCurrentItem('pause')}
          >
            Pause
          </Button>
        </div>
      </div>

      {currentItem && (
        <>
          {/* Card 1: Request (§2.2, S6: sentence case "Request", never uppercase) */}
          <section className="rounded-xl border border-border bg-card p-5 space-y-2" data-testid="review-request-card">
            <h2
              ref={requestHeadingRef}
              tabIndex={-1}
              className="text-sm font-semibold text-foreground outline-none focus-visible:underline"
              data-testid="review-request-heading"
            >
              Request
            </h2>
            <p className="font-mono text-xs text-muted-foreground" data-testid="review-repo-line">
              repo: {escapeInvisibleChars(currentItem.repo)}
            </p>
            <p
              className="whitespace-pre-wrap text-sm leading-relaxed text-foreground"
              data-testid="review-request-text"
            >
              {escapeInvisibleChars(currentItem.request)}
            </p>
          </section>

          {/* Card 2: The change (§2.2 & §2.4) */}
          {unshowable ? (
            <section
              className="rounded-xl border border-border bg-card p-5 space-y-3"
              data-testid="review-unshowable-card"
            >
              <h2 className="text-sm font-semibold text-foreground">The change</h2>
              <p className="text-sm text-foreground">{unshowable.message}</p>
              <p className="text-xs text-muted-foreground">
                Skipping returns this item to the pool with the reason recorded; it is not counted as an answer.
              </p>
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="review-skip-btn"
                  disabled={saving}
                  onClick={() => void submitSkip()}
                >
                  {saving ? 'Skipping…' : 'Skip'}
                </Button>
              </div>
            </section>
          ) : (
            <ReviewDiffViewer
              key={currentItem.itemId}
              files={currentItem.change.files}
              totalChanged={currentItem.change.totalChanged}
            />
          )}

          {/* Sticky 4-level answer bar (§2.2, §2.3, §4.3, §5, S5 compact at 390 px) */}
          <div
            className="sticky bottom-0 z-10 rounded-xl border border-border bg-card/95 backdrop-blur px-3 py-1.5 sm:px-5 sm:py-4 space-y-1 sm:space-y-3 shadow-sm"
            data-testid="review-answer-bar"
          >
            {inlineNotice && (
              <div
                role="status"
                data-testid="review-inline-notice"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/60 px-3 py-2 text-xs text-foreground"
              >
                <span>{inlineNotice}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="review-conflict-next-btn"
                  onClick={() => moveToIndex(currentIndex + 1)}
                >
                  Next
                </Button>
              </div>
            )}

            {saveError && (
              <div
                role="alert"
                data-testid="review-save-error"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-foreground"
              >
                <div className="space-y-0.5">
                  <p className="font-medium">{saveError}</p>
                  {saveFailures >= SAVE_FAILURE_PAUSE_THRESHOLD && (
                    <p className="text-muted-foreground" data-testid="review-save-pause-hint">
                      Pause and come back later. Your earlier answers are saved.
                    </p>
                  )}
                </div>
                {selectedLevel && (
                  <Button
                    ref={retryButtonRef}
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="review-retry-save"
                    disabled={saving}
                    onClick={() => void submitAnswer(selectedLevel, selectedReasons, { afterSave: 'advance' })}
                  >
                    Retry
                  </Button>
                )}
              </div>
            )}

            {!unshowable && (
              <>
                <p
                  className="text-xs sm:text-sm font-medium leading-tight text-foreground"
                  data-testid="review-question-text"
                >
                  {escapeInvisibleChars(sitting.question.text)}
                </p>

                {/*
                  5 equal outline buttons (4 levels in fixed best-to-worst order + Unsure after a wider gap).
                  On sm+ a 6-track CSS Grid (`repeat(4, minmax(0,1fr)) 1.25rem minmax(0,1fr)`) guarantees
                  all five buttons have identical pixel width, identical border/fill/text styles, equal gaps
                  between 1-4, and a wider gap before Unsure with NO divider line or cutoff hint (§2.2, §5, §7).
                  On narrow (<sm, 390px) a compact 2-row 3-column grid with Unsure in col 3 keeps all 5 buttons
                  equal width while keeping the sticky bar <= 20% height closed (S5).
                */}
                <div
                  className="grid grid-cols-3 gap-1.5 sm:grid-cols-[repeat(4,minmax(0,1fr))_1.25rem_minmax(0,1fr)] sm:gap-2"
                  data-testid="review-answer-buttons"
                >
                  {REVIEW_SCALE_OPTIONS.map((opt) => {
                    const isSelected = selectedLevel === opt.value;
                    return (
                      <Button
                        key={opt.value}
                        type="button"
                        variant="outline"
                        aria-pressed={isSelected}
                        data-testid={`review-answer-${opt.value}`}
                        data-review-option="true"
                        disabled={saving}
                        onClick={() => handleChooseOption(opt.value)}
                        className={cn(
                          REVIEW_ANSWER_BUTTON_CLASS,
                          isSelected && 'border-foreground bg-muted font-medium'
                        )}
                      >
                        <span>{opt.label}</span>
                        <kbd className="hidden sm:inline-block shrink-0 rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {opt.keyHint}
                        </kbd>
                      </Button>
                    );
                  })}

                  <Button
                    type="button"
                    variant="outline"
                    aria-pressed={selectedLevel === REVIEW_UNSURE_OPTION.value}
                    data-testid="review-answer-unsure"
                    data-review-option="true"
                    disabled={saving}
                    onClick={() => handleChooseOption(REVIEW_UNSURE_OPTION.value)}
                    className={cn(
                      REVIEW_ANSWER_BUTTON_CLASS,
                      'col-start-3 sm:col-start-6',
                      selectedLevel === REVIEW_UNSURE_OPTION.value && 'border-foreground bg-muted font-medium'
                    )}
                  >
                    <span>{REVIEW_UNSURE_OPTION.label}</span>
                    <kbd className="hidden sm:inline-block shrink-0 rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {REVIEW_UNSURE_OPTION.keyHint}
                    </kbd>
                  </Button>
                </div>

                {/* Optional reason row: shown ONLY after 2 (small_fixes), 3 (rework), or 4 (wrong); never after 1 or U (§2.2, R8, S5 <=35% at 390px) */}
                {showReasonRow && selectedLevel && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 border-t border-rule pt-1.5 sm:pt-3"
                    data-testid="review-reason-row"
                  >
                    <div className="flex flex-wrap items-center gap-1 sm:gap-1.5">
                      <span className="mr-0.5 sm:mr-1 text-[11px] sm:text-xs font-medium text-muted-foreground">
                        Reasons (optional)
                      </span>
                      {REVIEW_REASON_TAGS.map((tag) => {
                        const active = selectedReasons.includes(tag.id);
                        return (
                          <button
                            key={tag.id}
                            type="button"
                            aria-pressed={active}
                            data-testid={`review-reason-${tag.id}`}
                            disabled={saving}
                            onClick={() => toggleReason(tag.id)}
                            className={cn(
                              'inline-flex items-center gap-1 sm:gap-1.5 rounded-md border px-1.5 py-0.5 sm:px-2.5 sm:py-1 text-[11px] sm:text-xs leading-tight transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-ring',
                              active
                                ? 'border-foreground bg-muted font-medium text-foreground'
                                : 'border-border bg-card text-foreground hover:bg-muted/40'
                            )}
                          >
                            <span>{tag.label}</span>
                            <kbd className="hidden sm:inline rounded border border-border px-1 py-0.25 font-mono text-[10px] text-muted-foreground">
                              {tag.keyHint}
                            </kbd>
                          </button>
                        );
                      })}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="review-reason-next"
                      disabled={saving}
                      onClick={() => void submitAnswer(selectedLevel, selectedReasons, { afterSave: 'advance' })}
                      className="h-7 sm:h-8 px-2 sm:px-3 text-[11px] sm:text-xs shrink-0 gap-1.5"
                    >
                      <span>Next</span>
                      <kbd className="hidden sm:inline rounded border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        Enter
                      </kbd>
                    </Button>
                  </div>
                )}

                {/* Optional note + keyboard navigation controls (single compact row on 390 px, S5) */}
                <div className="flex flex-nowrap sm:flex-wrap items-center justify-between gap-1.5 sm:gap-3 pt-0.5">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
                    <input
                      ref={noteInputRef}
                      type="text"
                      value={noteDraft}
                      maxLength={MAX_NOTE_LENGTH}
                      onChange={(e) => setNoteDraft(e.target.value)}
                      placeholder="Add a note (optional)"
                      aria-label="Add a note (optional)"
                      data-testid="review-note-input"
                      className="h-7 sm:h-8 w-full max-w-md rounded-md border border-border bg-background px-2 sm:px-2.5 text-[11px] sm:text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    />
                    <kbd
                      aria-hidden="true"
                      className="hidden sm:inline-block rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                    >
                      .
                    </kbd>
                  </div>

                  <div className="flex shrink-0 items-center gap-1 sm:gap-2 text-[11px] sm:text-xs text-muted-foreground">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={currentIndex === 0 || saving}
                      data-testid="review-prev-btn"
                      onClick={() => void leaveCurrentItem('back')}
                      className="h-7 sm:h-8 px-1.5 sm:px-2.5 text-[11px] sm:text-xs"
                    >
                      ← Back
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={!canGoForward || currentIndex + 1 >= totalInSitting || saving}
                      data-testid="review-next-btn"
                      onClick={() => void leaveCurrentItem('forward')}
                      className="h-7 sm:h-8 px-1.5 sm:px-2.5 text-[11px] sm:text-xs"
                    >
                      Next →
                    </Button>
                    <button
                      type="button"
                      data-testid="review-shortcuts-toggle"
                      onClick={() => setShowShortcuts((prev) => !prev)}
                      className="hidden sm:inline-block rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-muted cursor-pointer"
                      title="Keyboard shortcuts"
                      aria-expanded={showShortcuts}
                    >
                      ?
                    </button>
                  </div>
                </div>

                {showShortcuts && (
                  <p
                    className="text-xs text-muted-foreground border-t border-rule pt-2"
                    data-testid="review-shortcuts-bar"
                  >
                    1 Yes as is, 2 to 4 choose and open reasons, a to f toggle reasons, Enter save, U Unsure, . note,
                    Esc leave note, ← back, → forward, ? shortcuts
                  </p>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
