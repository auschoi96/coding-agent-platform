import { afterEach, describe, expect, it, vi } from 'vitest';
import { WATCH_TOKEN_REJECTED_CODE, type RejudgeStatusResponse } from '@app/shared/action-types';
import { AppActionError } from '@/lib/actions';
import { startMeasureRunWatch, type MeasureRunWatchState, type WatchedMeasureRunSpec } from '@/lib/measure-run-watch';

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

function makeWatchTokenRejectedError(reason: string): AppActionError {
  return new AppActionError(
    `Watch token rejected (${reason}).`,
    403,
    'Reload the page to resume live status updates.',
    null,
    WATCH_TOKEN_REJECTED_CODE
  );
}

describe('watch_token recovery on app restart, OAuth rotation, and revocation', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('(a) recovers from an app restart (new ephemeral HMAC key) in exactly 1 re-mint with 0 loops of 403s', async () => {
    vi.useFakeTimers();

    let serverGeneration = 1;
    let rejectedCount = 0;
    let mintedCount = 0;
    const states: MeasureRunWatchState[] = [];

    const getStatus = vi.fn<
      (
        id: number,
        repairId?: number | null,
        opts?: { signal?: AbortSignal; watchToken?: string | null }
      ) => Promise<RejudgeStatusResponse>
    >((_id, _repairId, opts) => {
      const tok = opts?.watchToken ?? null;
      if (tok) {
        if (tok !== `gen-${serverGeneration}-tok`) {
          rejectedCount += 1;
          return Promise.reject(makeWatchTokenRejectedError('invalid watch token signature'));
        }
        return Promise.resolve(makeRunningStatus());
      }
      mintedCount += 1;
      return Promise.resolve(makeRunningStatus({ watch_token: `gen-${serverGeneration}-tok` }));
    });

    const ctrl = startMeasureRunWatch(makeSpec(9001001), {
      onState: (s) => states.push(s),
      getStatus,
      initialDelayMs: 1_000,
    });

    // Poll 1: mints gen-1 token
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mintedCount).toBe(1);
    expect(rejectedCount).toBe(0);
    expect(states.at(-1)?.phase).toBe('running');

    // App restarts (ephemeral HMAC key changes -> gen 2)
    serverGeneration = 2;

    // Poll 2 (+20s): sends stale gen-1 token -> 403 watch_token_rejected -> clears token & performs 1 re-mint -> 200 OK
    await vi.advanceTimersByTimeAsync(20_000);
    expect(rejectedCount).toBe(1);
    expect(mintedCount).toBe(2);
    expect(states.at(-1)?.phase).toBe('running');

    // Poll 3 (+30s): uses newly minted gen-2 token cleanly -> 0 extra 403s, 0 extra re-mints!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rejectedCount).toBe(1);
    expect(mintedCount).toBe(2);
    expect(states.at(-1)?.phase).toBe('running');

    ctrl.stop();
  });

  it('(b) recovers from mid-watch OAuth access-token rotation in exactly 1 re-mint', async () => {
    vi.useFakeTimers();

    let activeOauthToken = 'oauth-v1';
    let rejectedCount = 0;
    let mintedCount = 0;
    const states: MeasureRunWatchState[] = [];

    const getStatus = vi.fn<
      (
        id: number,
        repairId?: number | null,
        opts?: { signal?: AbortSignal; watchToken?: string | null }
      ) => Promise<RejudgeStatusResponse>
    >((_id, _repairId, opts) => {
      const tok = opts?.watchToken ?? null;
      if (tok) {
        if (tok !== `bound-to:${activeOauthToken}`) {
          rejectedCount += 1;
          return Promise.reject(makeWatchTokenRejectedError('watch token belongs to a different caller'));
        }
        return Promise.resolve(makeRunningStatus());
      }
      mintedCount += 1;
      return Promise.resolve(makeRunningStatus({ watch_token: `bound-to:${activeOauthToken}` }));
    });

    const ctrl = startMeasureRunWatch(makeSpec(9001001), {
      onState: (s) => states.push(s),
      getStatus,
      initialDelayMs: 1_000,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mintedCount).toBe(1);

    // OAuth token rotates mid-watch
    activeOauthToken = 'oauth-v2';

    await vi.advanceTimersByTimeAsync(20_000);
    expect(rejectedCount).toBe(1);
    expect(mintedCount).toBe(2);
    expect(states.at(-1)?.phase).toBe('running');

    // Subsequent poll stays healthy on rotated token
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rejectedCount).toBe(1);
    expect(mintedCount).toBe(2);

    ctrl.stop();
  });

  it('(c) fails closed immediately when a revoked user triggers re-mint (at most 1 re-mint, 0 retry loops)', async () => {
    vi.useFakeTimers();

    let serverGeneration = 1;
    let userAuthorized = true;
    let callCount = 0;
    const states: MeasureRunWatchState[] = [];

    const getStatus = vi.fn<
      (
        id: number,
        repairId?: number | null,
        opts?: { signal?: AbortSignal; watchToken?: string | null }
      ) => Promise<RejudgeStatusResponse>
    >((_id, _repairId, opts) => {
      callCount += 1;
      const tok = opts?.watchToken ?? null;
      if (tok) {
        if (tok !== `gen-${serverGeneration}-tok`) {
          return Promise.reject(makeWatchTokenRejectedError('invalid watch token signature'));
        }
        return Promise.resolve(makeRunningStatus());
      }
      if (!userAuthorized) {
        return Promise.reject(new AppActionError('Approver membership required.', 403, 'Ask an admin.'));
      }
      return Promise.resolve(makeRunningStatus({ watch_token: `gen-${serverGeneration}-tok` }));
    });

    const ctrl = startMeasureRunWatch(makeSpec(9001001), {
      onState: (s) => states.push(s),
      getStatus,
      initialDelayMs: 1_000,
    });

    // Poll 1: authorized, mints gen-1 token
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callCount).toBe(1);

    // Server restarts AND user is revoked
    serverGeneration = 2;
    userAuthorized = false;

    // Poll 2 (+20s): 403 watch_token_rejected -> 1 re-mint -> 403 Approver required -> FAILED immediately!
    await vi.advanceTimersByTimeAsync(20_000);
    expect(callCount).toBe(3); // 1 initial + 1 rejected + 1 re-mint attempt
    expect(states.at(-1)?.phase).toBe('failed');
    expect(states.at(-1)?.error).toContain('Approver membership required');

    // Advance 5 more minutes -> ZERO further polls (0 retry loops!)
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(callCount).toBe(3);

    ctrl.stop();
  });
});
