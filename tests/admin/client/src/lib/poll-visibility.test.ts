import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RejudgeStatusResponse } from '@app/shared/action-types';
import {
  applyMeasureWatchPollSuccess,
  createInitialMeasureRunWatch,
  MEASURE_WATCH_POLL_INTERVAL_MS,
  MEASURE_WATCH_RUNNING_BACKOFF_STEP_MS,
  MEASURE_WATCH_RUNNING_POLL_INTERVAL_MS,
  startMeasureRunWatch,
  type WatchedMeasureRunSpec,
} from '@/lib/measure-run-watch';
import {
  nextShortRunPollDelayMs,
  SHORT_RUN_BACKOFF_STEP_MS,
  SHORT_RUN_INITIAL_POLL_MS,
  SHORT_RUN_RUNNING_POLL_MS,
} from '@/lib/poll-visibility';

function makeSpec(runId = 9001001): WatchedMeasureRunSpec {
  return {
    databricksRunId: runId,
    measurementId: `job-${runId}`,
    jobKey: 'cap_harbor_regression',
    harness: 'claude-code',
    suite: 'suites/calibrated.yaml',
    title: 'Measure candidate',
    armSummary: 'current vs candidate',
    runPageUrl: `https://example.databricks.com/jobs/55001/runs/${runId}`,
    launchedAtMs: 1_765_000_000_000,
  };
}

function makeRunningStatus(overrides: Partial<RejudgeStatusResponse> = {}): RejudgeStatusResponse {
  return {
    databricks_run_id: 9001001,
    job_name: 'cap-harbor-regression',
    life_cycle_state: 'RUNNING',
    result_state: null,
    state_message: null,
    run_page_url: 'https://example.databricks.com/jobs/55001/runs/9001001',
    done: false,
    succeeded: false,
    ...overrides,
  };
}

function installFakeDocumentVisibility(initialHidden: boolean) {
  const listeners = new Set<() => void>();
  let hidden = initialHidden;
  const fakeDoc = {
    get hidden() {
      return hidden;
    },
    get visibilityState() {
      return hidden ? 'hidden' : 'visible';
    },
    addEventListener(event: string, fn: () => void) {
      if (event === 'visibilitychange') listeners.add(fn);
    },
    removeEventListener(event: string, fn: () => void) {
      if (event === 'visibilitychange') listeners.delete(fn);
    },
  };
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    value: fakeDoc,
    configurable: true,
    writable: true,
  });

  return {
    setHidden(nextHidden: boolean) {
      hidden = nextHidden;
      for (const fn of [...listeners]) fn();
    },
    listenerCount: () => listeners.size,
    restore() {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
        writable: true,
      });
    },
  };
}

describe('poll-visibility & Measure watch adaptive backoff', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('pauses Measure run watch while document.hidden is true and fires 1 immediate poll when visible again', async () => {
    vi.useFakeTimers();
    const docMock = installFakeDocumentVisibility(true);
    try {
      const receivedTokens: Array<string | null | undefined> = [];
      const getStatus = vi
        .fn<
          (
            id: number,
            repairId?: number | null,
            opts?: { signal?: AbortSignal; watchToken?: string | null }
          ) => Promise<RejudgeStatusResponse>
        >()
        .mockImplementation((_id, _repairId, opts) => {
          receivedTokens.push(opts?.watchToken);
          return Promise.resolve(makeRunningStatus(receivedTokens.length === 1 ? { watch_token: 'wt-signed-1' } : {}));
        });

      const ctrl = startMeasureRunWatch(makeSpec(9001001), {
        onState: () => {},
        getStatus,
        initialDelayMs: 1_000,
      });

      // Hidden for 10 full minutes -> 0 polls fired.
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(getStatus).toHaveBeenCalledTimes(0);

      // Visible -> 1 immediate poll fired (mints watch_token).
      docMock.setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(getStatus).toHaveBeenCalledTimes(1);
      expect(receivedTokens[0]).toBeUndefined();

      // Next poll at +20s sends the watch_token in memory.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(getStatus).toHaveBeenCalledTimes(2);
      expect(receivedTokens[1]).toBe('wt-signed-1');

      // Hide again -> scheduled 30s timer is cancelled and 0 polls fire over another 10 min.
      docMock.setHidden(true);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(getStatus).toHaveBeenCalledTimes(2);

      ctrl.stop();
      expect(docMock.listenerCount()).toBe(0);
    } finally {
      docMock.restore();
    }
  });

  it('steps Measure watch backoff 20s -> 30s -> 60s once RUNNING and short-run backoff 5s -> 15s -> 30s', () => {
    let st = createInitialMeasureRunWatch(makeSpec(9001001));
    st = applyMeasureWatchPollSuccess(st, makeRunningStatus({ life_cycle_state: 'PENDING' }));
    expect(st.nextPollDelayMs).toBe(MEASURE_WATCH_POLL_INTERVAL_MS);

    st = applyMeasureWatchPollSuccess(st, makeRunningStatus({ life_cycle_state: 'RUNNING' }));
    expect(st.nextPollDelayMs).toBe(MEASURE_WATCH_POLL_INTERVAL_MS);

    st = applyMeasureWatchPollSuccess(st, makeRunningStatus({ life_cycle_state: 'RUNNING' }));
    expect(st.nextPollDelayMs).toBe(MEASURE_WATCH_RUNNING_BACKOFF_STEP_MS);

    st = applyMeasureWatchPollSuccess(st, makeRunningStatus({ life_cycle_state: 'RUNNING' }));
    expect(st.nextPollDelayMs).toBe(MEASURE_WATCH_RUNNING_POLL_INTERVAL_MS);

    expect(nextShortRunPollDelayMs('PENDING', 60_000)).toBe(SHORT_RUN_INITIAL_POLL_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 0)).toBe(SHORT_RUN_INITIAL_POLL_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 30_000)).toBe(SHORT_RUN_BACKOFF_STEP_MS);
    expect(nextShortRunPollDelayMs('RUNNING', 45_000)).toBe(SHORT_RUN_RUNNING_POLL_MS);
  });
});
