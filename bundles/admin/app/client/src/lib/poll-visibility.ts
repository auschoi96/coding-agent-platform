// Visibility-aware polling scheduler and adaptive RUNNING backoff re-exports for live Job watches.
//
// Pauses scheduled timers while `document.hidden === true` (or `document.visibilityState === 'hidden'`)
// and fires one immediate refresh poll when the browser tab becomes visible again.

export {
  nextMeasureWatchPollDelayMs,
  nextShortRunPollDelayMs,
  SHORT_RUN_BACKOFF_STEP_MS,
  SHORT_RUN_FAST_WINDOW_MS,
  SHORT_RUN_INITIAL_POLL_MS,
  SHORT_RUN_MID_WINDOW_MS,
  SHORT_RUN_RUNNING_POLL_MS,
} from '../../../shared/poll-backoff';

export function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

export interface VisibilityAwareScheduler {
  /** Schedules `onTick` after `delayMs`, or defers until the tab returns to visible if hidden. */
  schedule: (delayMs: number) => void;
  /** Runs `onTick` immediately if visible, or defers until the tab returns to visible if hidden. */
  runNow: () => void;
  /** Cancels any pending timer and removes the `visibilitychange` listener. */
  stop: () => void;
}

export function createVisibilityAwareScheduler(onTick: () => void): VisibilityAwareScheduler {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pausedForHidden = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const handleVisibilityChange = () => {
    if (stopped) return;
    if (isDocumentHidden()) {
      if (timer !== null) {
        clearTimer();
        pausedForHidden = true;
      }
      return;
    }
    if (pausedForHidden) {
      pausedForHidden = false;
      clearTimer();
      onTick();
    }
  };

  const hasDocEvents =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function' &&
    typeof document.removeEventListener === 'function';

  if (hasDocEvents) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  return {
    schedule(delayMs: number) {
      if (stopped) return;
      clearTimer();
      if (isDocumentHidden()) {
        pausedForHidden = true;
        return;
      }
      pausedForHidden = false;
      timer = setTimeout(() => {
        timer = null;
        if (stopped) return;
        if (isDocumentHidden()) {
          pausedForHidden = true;
          return;
        }
        onTick();
      }, delayMs);
    },
    runNow() {
      if (stopped) return;
      clearTimer();
      if (isDocumentHidden()) {
        pausedForHidden = true;
        return;
      }
      pausedForHidden = false;
      onTick();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      pausedForHidden = false;
      clearTimer();
      if (hasDocEvents) {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    },
  };
}
