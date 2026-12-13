// Adaptive RUNNING poll intervals shared by client watchers and server keep-alive tests.

export const MEASURE_WATCH_INITIAL_INTERVAL_MS = 20_000;
export const MEASURE_WATCH_BACKOFF_STEP_MS = 30_000;
export const MEASURE_WATCH_STEADY_RUNNING_MS = 60_000;

export const SHORT_RUN_INITIAL_POLL_MS = 5_000;
export const SHORT_RUN_BACKOFF_STEP_MS = 15_000;
export const SHORT_RUN_RUNNING_POLL_MS = 30_000;
export const SHORT_RUN_FAST_WINDOW_MS = 30_000;
export const SHORT_RUN_MID_WINDOW_MS = 45_000;

/**
 * Adaptive polling interval for long-running Harbor measurement jobs (30-90+ min):
 * - 20 s while PENDING / QUEUED (and after the 1st RUNNING poll)
 * - 30 s after the 2nd consecutive RUNNING poll
 * - 60 s after the 3rd+ consecutive RUNNING poll
 */
export function nextMeasureWatchPollDelayMs(runningPollCount: number): number {
  if (runningPollCount >= 3) return MEASURE_WATCH_STEADY_RUNNING_MS;
  if (runningPollCount === 2) return MEASURE_WATCH_BACKOFF_STEP_MS;
  return MEASURE_WATCH_INITIAL_INTERVAL_MS;
}

/**
 * Adaptive polling interval for ChangeSet (`cap-deploy`) and Re-judge (`gate` repair) runs:
 * - 5 s while not RUNNING or during the first 30 s
 * - 15 s once RUNNING between 30 s and 45 s elapsed
 * - 30 s once RUNNING after 45 s elapsed
 */
export function nextShortRunPollDelayMs(lifeCycleState: string | null | undefined, elapsedMs: number): number {
  const normalized = typeof lifeCycleState === 'string' ? lifeCycleState.trim().toUpperCase() : '';
  if (normalized !== 'RUNNING') return SHORT_RUN_INITIAL_POLL_MS;
  if (!Number.isFinite(elapsedMs) || elapsedMs < SHORT_RUN_FAST_WINDOW_MS) {
    return SHORT_RUN_INITIAL_POLL_MS;
  }
  if (elapsedMs < SHORT_RUN_MID_WINDOW_MS) {
    return SHORT_RUN_BACKOFF_STEP_MS;
  }
  return SHORT_RUN_RUNNING_POLL_MS;
}
