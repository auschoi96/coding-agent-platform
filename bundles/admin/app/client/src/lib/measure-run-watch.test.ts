import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppActionError } from '@/lib/actions';
import { coerceAnalyticsRows } from '@/lib/query-coercion';
import { MemoryStorage } from '@/lib/test-dom';
import {
  applyMeasureWatchFreshOutcome,
  applyMeasureWatchPollError,
  applyMeasureWatchPollSuccess,
  buildWatchedSpecsFromConfirm,
  buildWatchedStorageKey,
  clearWatchedMeasureRuns,
  createInitialMeasureRunWatch,
  fetchFreshRowsForMeasureWatch,
  formatElapsedDuration,
  formatWatchLifeCycleLabel,
  gateRowsToMeasurementListItem,
  MEASURE_WATCH_ACTIVE_USER_KEY,
  MEASURE_WATCH_DEFAULT_RATE_LIMIT_MS,
  MEASURE_WATCH_FALLBACK_MESSAGE,
  MEASURE_WATCH_MAX_RATE_LIMIT_RETRIES,
  MEASURE_WATCH_MAX_RETRY_AFTER_MS,
  MEASURE_WATCH_MAX_TRANSIENT_RETRIES,
  MEASURE_WATCH_MIN_RETRY_AFTER_MS,
  MEASURE_WATCH_POLL_INTERVAL_MS,
  MEASURE_WATCH_STORAGE_KEY_PREFIX,
  MEASURE_WATCH_TTL_MS,
  readWatchedMeasureRuns,
  removeWatchedMeasureRun,
  startMeasureRunWatch,
  syncWatchedMeasureUser,
  upsertWatchedMeasureRuns,
  type MeasureRunWatchState,
  type WatchedMeasureRunScope,
  type WatchedMeasureRunSpec,
} from './measure-run-watch';
import type {
  ConfirmActionResponse,
  FreshGateResultsResponse,
  RejudgeStatusResponse,
} from '../../../shared/action-types';

function makeSpec(overrides: Partial<WatchedMeasureRunSpec> = {}): WatchedMeasureRunSpec {
  return {
    databricksRunId: 1001,
    measurementId: 'job-1001',
    jobKey: 'cap_harbor_regression',
    harness: 'claude-code',
    suite: 'suites/example-evaluation.yaml',
    title: 'Measure example-skill',
    armSummary: 'current vs with-skill',
    runPageUrl: 'https://example.cloud.databricks.com/jobs/1/runs/1001',
    launchedAtMs: 1_765_000_000_000,
    suiteRole: null,
    measurementGroup: null,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<RejudgeStatusResponse> = {}): RejudgeStatusResponse {
  return {
    databricks_run_id: 1001,
    job_name: 'cap-harbor-regression',
    life_cycle_state: 'RUNNING',
    result_state: null,
    state_message: null,
    run_page_url: 'https://example.cloud.databricks.com/jobs/1/runs/1001',
    done: false,
    succeeded: false,
    start_time: 1_765_000_005_000,
    end_time: null,
    ...overrides,
  };
}

function makeFreshGateRows(measurementId = 'job-1001'): Record<string, unknown>[] {
  return [
    {
      run_id: measurementId,
      mlflow_run_id: 'mlflow-ref-1001',
      harness: 'claude-code',
      model: 'test_cat.cap_gateway.coding_sonnet',
      variant: 'current',
      suite: 'suites/example-evaluation.yaml',
      trigger: 'one_time',
      verdict: 'no_baseline',
      reasons: '[]',
      mde: null,
      pass_at_1: '0.25',
      baseline_pass_at_1: null,
      delta: null,
      ci_low: null,
      ci_high: null,
      tasks: '10',
      stable_tasks_broken: '[]',
      valid_trials: '40',
      excluded_trials: '0',
      est_list_cost_per_success: '0.80',
      gated_at: '2026-12-11T12:30:00Z',
      card_verdict: 'no_baseline',
      card_comparison: measurementId,
      card_arm: 'current',
    },
    {
      run_id: `${measurementId}-with-skill`,
      mlflow_run_id: 'mlflow-cand-1001',
      harness: 'claude-code',
      model: 'test_cat.cap_gateway.coding_sonnet',
      variant: 'arm:with-skill',
      suite: 'suites/example-evaluation.yaml',
      trigger: 'one_time',
      verdict: 'improvement',
      reasons: '["+50 pts over current"]',
      mde: '0.15',
      pass_at_1: '0.75',
      baseline_pass_at_1: '0.25',
      delta: '0.50',
      ci_low: '0.20',
      ci_high: '0.80',
      tasks: '10',
      stable_tasks_broken: '[]',
      valid_trials: '40',
      excluded_trials: '0',
      est_list_cost_per_success: '0.60',
      gated_at: '2026-12-11T12:30:00Z',
      card_verdict: 'better',
      card_better: 'true',
      card_margin: '0.10',
      card_comparison: measurementId,
      card_arm: 'with-skill',
    },
  ];
}

describe('measure-run-watch state machine', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('uses a 15-30s poll interval (20s) and tracks running lifecycle states and Jobs API start_time', () => {
    expect(MEASURE_WATCH_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(15_000);
    expect(MEASURE_WATCH_POLL_INTERVAL_MS).toBeLessThanOrEqual(30_000);

    const spec = makeSpec();
    const initial = createInitialMeasureRunWatch(spec);
    expect(initial.phase).toBe('running');
    expect(initial.lifeCycleState).toBe('PENDING');
    expect(initial.nextPollDelayMs).toBe(MEASURE_WATCH_POLL_INTERVAL_MS);

    const queued = applyMeasureWatchPollSuccess(
      initial,
      makeStatus({ life_cycle_state: 'QUEUED', start_time: null }),
      1_765_000_002_000
    );
    expect(queued.phase).toBe('running');
    expect(queued.lifeCycleState).toBe('QUEUED');
    expect(formatWatchLifeCycleLabel(queued)).toBe('Queued');
    expect(queued.startTimeMs).toBeNull();
    expect(queued.nextPollDelayMs).toBe(MEASURE_WATCH_POLL_INTERVAL_MS);

    const running = applyMeasureWatchPollSuccess(
      queued,
      makeStatus({ life_cycle_state: 'RUNNING', start_time: 1_765_000_005_000 }),
      1_765_000_065_000
    );
    expect(running.phase).toBe('running');
    expect(running.lifeCycleState).toBe('RUNNING');
    expect(formatWatchLifeCycleLabel(running)).toBe('Running');
    expect(running.startTimeMs).toBe(1_765_000_005_000);
    expect(running.nextPollDelayMs).toBe(MEASURE_WATCH_POLL_INTERVAL_MS);
  });

  it('transitions running -> refreshing -> landed on succeeded run with fresh gate_results', () => {
    const spec = makeSpec();
    const running = applyMeasureWatchPollSuccess(
      createInitialMeasureRunWatch(spec),
      makeStatus({ life_cycle_state: 'RUNNING', start_time: 1_765_000_005_000 }),
      1_765_000_060_000
    );

    const refreshing = applyMeasureWatchPollSuccess(
      running,
      makeStatus({
        life_cycle_state: 'TERMINATED',
        result_state: 'SUCCESS',
        done: true,
        succeeded: true,
        end_time: 1_765_002_405_000,
      }),
      1_765_002_410_000
    );
    expect(refreshing.phase).toBe('refreshing');
    expect(refreshing.nextPollDelayMs).toBeNull();
    expect(refreshing.endTimeMs).toBe(1_765_002_405_000);
    expect(formatWatchLifeCycleLabel(refreshing)).toBe('Loading results');

    const freshRows = (coerceAnalyticsRows('gate_results', makeFreshGateRows('job-1001') as never) ?? []) as Record<
      string,
      unknown
    >[];
    const landed = applyMeasureWatchFreshOutcome(refreshing, {
      ok: true,
      rows: freshRows,
      fetchedAtMs: 1_765_002_412_000,
    });
    expect(landed.phase).toBe('landed');
    expect(landed.freshRows).toHaveLength(2);
    expect(landed.fetchedAtMs).toBe(1_765_002_412_000);
    expect(landed.fallbackMessage).toBeNull();

    const item = gateRowsToMeasurementListItem(landed.freshRows!, 'job-1001');
    expect(item).not.toBeNull();
    expect(item?.measurementId).toBe('job-1001');
    expect(item?.status).toBe('better');
    expect(item?.referenceArm?.runId).toBe('job-1001');
    expect(item?.primaryCandidate?.runId).toBe('job-1001-with-skill');
  });

  it('transitions refreshing -> fallback ("updates in about 5 min") when fresh fetch fails or returns empty', () => {
    const refreshing = applyMeasureWatchPollSuccess(
      createInitialMeasureRunWatch(makeSpec()),
      makeStatus({ life_cycle_state: 'TERMINATED', result_state: 'SUCCESS', done: true, succeeded: true }),
      1_765_002_410_000
    );
    const fallback = applyMeasureWatchFreshOutcome(refreshing, { ok: false, reason: 'error' });
    expect(fallback.phase).toBe('fallback');
    expect(fallback.fallbackMessage).toBe(MEASURE_WATCH_FALLBACK_MESSAGE);
    expect(fallback.fallbackMessage).toContain('updates in about 5 min');
    expect(fallback.nextPollDelayMs).toBeNull();
  });

  it('transitions immediately to failed on job failure, timeout, cancel, or non-transient HTTP 4xx', () => {
    const base = createInitialMeasureRunWatch(makeSpec());

    const failedJob = applyMeasureWatchPollSuccess(
      base,
      makeStatus({
        life_cycle_state: 'TERMINATED',
        result_state: 'FAILED',
        state_message: 'Harbor task exited 1',
        done: true,
        succeeded: false,
        end_time: 1_765_001_000_000,
      }),
      1_765_001_005_000
    );
    expect(failedJob.phase).toBe('failed');
    expect(failedJob.nextPollDelayMs).toBeNull();
    expect(failedJob.error).toContain('FAILED');
    expect(failedJob.error).toContain('Harbor task exited 1');
    expect(formatWatchLifeCycleLabel(failedJob)).toBe('Failed');

    const timedOut = applyMeasureWatchPollSuccess(
      base,
      makeStatus({ life_cycle_state: 'TERMINATED', result_state: 'TIMEDOUT', done: true, succeeded: false })
    );
    expect(timedOut.phase).toBe('failed');
    expect(formatWatchLifeCycleLabel(timedOut)).toBe('Timed out');

    const cancelled = applyMeasureWatchPollSuccess(
      base,
      makeStatus({ life_cycle_state: 'TERMINATED', result_state: 'CANCELED', done: true, succeeded: false })
    );
    expect(cancelled.phase).toBe('failed');
    expect(formatWatchLifeCycleLabel(cancelled)).toBe('Cancelled');

    const forbidden = applyMeasureWatchPollError(
      base,
      new AppActionError('Approver membership required.', 403, 'Ask an admin to add you to cap-approvers.')
    );
    expect(forbidden.phase).toBe('failed');
    expect(forbidden.nextPollDelayMs).toBeNull();
    expect(forbidden.error).toBe('Approver membership required.');
    expect(forbidden.nextAction).toBe('Ask an admin to add you to cap-approvers.');
  });

  it('retries transient 502/503/504 and network errors across cap-admin restarts, resets count on recovery, and fails after max retries', () => {
    let state = createInitialMeasureRunWatch(makeSpec());

    // 502, 503, 504, and TypeError (network failure) all stay in running phase and retry on 20s schedule.
    state = applyMeasureWatchPollError(state, new AppActionError('Bad gateway', 502));
    expect(state.phase).toBe('running');
    expect(state.transientErrorCount).toBe(1);
    expect(state.nextPollDelayMs).toBe(MEASURE_WATCH_POLL_INTERVAL_MS);
    expect(state.statusDetail).toContain('1/8');

    state = applyMeasureWatchPollError(state, new AppActionError('Service unavailable', 503));
    expect(state.phase).toBe('running');
    expect(state.transientErrorCount).toBe(2);

    state = applyMeasureWatchPollError(state, new AppActionError('Gateway timeout', 504));
    expect(state.phase).toBe('running');
    expect(state.transientErrorCount).toBe(3);

    state = applyMeasureWatchPollError(state, new TypeError('Failed to fetch'));
    expect(state.phase).toBe('running');
    expect(state.transientErrorCount).toBe(4);

    // Recovery on 200 OK resets transientErrorCount to 0.
    state = applyMeasureWatchPollSuccess(state, makeStatus({ life_cycle_state: 'RUNNING' }));
    expect(state.phase).toBe('running');
    expect(state.transientErrorCount).toBe(0);
    expect(state.statusDetail).toBeNull();

    // Consecutive transient errors beyond MEASURE_WATCH_MAX_TRANSIENT_RETRIES settle to failed.
    for (let i = 1; i <= MEASURE_WATCH_MAX_TRANSIENT_RETRIES; i++) {
      state = applyMeasureWatchPollError(state, new AppActionError('Backend restarting', 503));
      expect(state.phase).toBe('running');
      expect(state.transientErrorCount).toBe(i);
    }
    state = applyMeasureWatchPollError(state, new AppActionError('Backend still down', 503));
    expect(state.phase).toBe('failed');
    expect(state.nextPollDelayMs).toBeNull();
    expect(state.error).toBe('Backend still down');
  });

  it('honors HTTP 429 Retry-After backoff on status polling, recovers cleanly, and settles cleanly if 429s exhaust', () => {
    let state = createInitialMeasureRunWatch(makeSpec());
    const now = 1_765_000_100_000;

    // 429 with Retry-After: 45s -> exact 45,000ms delay.
    state = applyMeasureWatchPollError(state, new AppActionError('Rate limit', 429, null, 45), now);
    expect(state.phase).toBe('running');
    expect(state.rateLimitRetryCount).toBe(1);
    expect(state.nextPollDelayMs).toBe(45_000);
    expect(state.rateLimitUntilMs).toBe(now + 45_000);
    expect(state.statusDetail).toContain('45s');

    // 429 with tiny Retry-After: 2s -> clamped to MEASURE_WATCH_MIN_RETRY_AFTER_MS (10s).
    state = applyMeasureWatchPollError(state, new AppActionError('Rate limit', 429, null, 2), now);
    expect(state.phase).toBe('running');
    expect(state.rateLimitRetryCount).toBe(2);
    expect(state.nextPollDelayMs).toBe(MEASURE_WATCH_MIN_RETRY_AFTER_MS);

    // 429 with huge Retry-After: 600s -> clamped to MEASURE_WATCH_MAX_RETRY_AFTER_MS (120s).
    state = applyMeasureWatchPollError(state, new AppActionError('Rate limit', 429, null, 600), now);
    expect(state.phase).toBe('running');
    expect(state.rateLimitRetryCount).toBe(3);
    expect(state.nextPollDelayMs).toBe(MEASURE_WATCH_MAX_RETRY_AFTER_MS);

    // Next 429 exceeds MEASURE_WATCH_MAX_RATE_LIMIT_RETRIES -> settles to failed.
    const exhausted = applyMeasureWatchPollError(state, new AppActionError('Rate limit', 429, null, null), now);
    expect(exhausted.phase).toBe('failed');
    expect(exhausted.nextPollDelayMs).toBeNull();
    expect(exhausted.error).toContain('rate limited');

    // Default backoff when Retry-After header is absent -> MEASURE_WATCH_DEFAULT_RATE_LIMIT_MS (30s).
    const noHeader = applyMeasureWatchPollError(
      createInitialMeasureRunWatch(makeSpec()),
      new AppActionError('Rate limit', 429, null, null),
      now
    );
    expect(noHeader.phase).toBe('running');
    expect(noHeader.nextPollDelayMs).toBe(MEASURE_WATCH_DEFAULT_RATE_LIMIT_MS);
  });

  it('fetchFreshRowsForMeasureWatch honors 429 Retry-After and falls back cleanly on exhaustion', async () => {
    const sleeps: number[] = [];
    const sleep = (ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    };

    // Case 1: 429 with Retry-After: 15s, then 200 OK with fresh multi-arm rows.
    const fetchOk = vi
      .fn<(runId: string, opts?: { signal?: AbortSignal }) => Promise<FreshGateResultsResponse>>()
      .mockRejectedValueOnce(new AppActionError('Too many requests', 429, null, 15))
      .mockResolvedValueOnce({
        run_id: 'job-1001',
        fetched_at: '2026-12-11T12:31:00Z',
        rows: makeFreshGateRows('job-1001'),
      });
    const okOutcome = await fetchFreshRowsForMeasureWatch({
      measurementId: 'job-1001',
      fetchFresh: fetchOk,
      sleep,
      retryDelaysMs: [0, 3_000],
    });
    expect(okOutcome.ok).toBe(true);
    if (okOutcome.ok) {
      expect(okOutcome.rows).toHaveLength(2);
    }
    expect(sleeps).toEqual([15_000]);

    // Case 2: persistent 429s exhaust cleanly -> returns { ok: false, reason: 'rate_limited' }.
    const sleeps2: number[] = [];
    const fetch429 = vi
      .fn<(runId: string, opts?: { signal?: AbortSignal }) => Promise<FreshGateResultsResponse>>()
      .mockRejectedValue(new AppActionError('Too many requests', 429, null, 12));
    const rlOutcome = await fetchFreshRowsForMeasureWatch({
      measurementId: 'job-1001',
      fetchFresh: fetch429,
      sleep: (ms) => {
        sleeps2.push(ms);
        return Promise.resolve();
      },
      retryDelaysMs: [0],
      maxRateLimitRetries: MEASURE_WATCH_MAX_RATE_LIMIT_RETRIES,
    });
    expect(rlOutcome).toEqual({ ok: false, reason: 'rate_limited' });
    expect(sleeps2).toEqual([12_000, 12_000, 12_000]);
  });

  it('startMeasureRunWatch polls on 20s schedule, stops immediately on stop()/unmount, and lands fresh rows on completion', async () => {
    vi.useFakeTimers();

    // 1. Full happy path: RUNNING -> 503 transient -> 429 (15s) -> TERMINATED/SUCCESS -> fresh fetch -> landed
    const states: MeasureRunWatchState[] = [];
    const landedCalls: Array<{ id: string; count: number }> = [];
    const getStatus = vi
      .fn<(id: number, repairId?: number | null, opts?: { signal?: AbortSignal }) => Promise<RejudgeStatusResponse>>()
      .mockResolvedValueOnce(makeStatus({ life_cycle_state: 'RUNNING', done: false }))
      .mockRejectedValueOnce(new AppActionError('Restarting', 503))
      .mockRejectedValueOnce(new AppActionError('Rate limited', 429, null, 15))
      .mockResolvedValueOnce(
        makeStatus({ life_cycle_state: 'TERMINATED', result_state: 'SUCCESS', done: true, succeeded: true })
      );
    const fetchFresh = vi
      .fn<(runId: string, opts?: { signal?: AbortSignal }) => Promise<FreshGateResultsResponse>>()
      .mockResolvedValueOnce({
        run_id: 'job-1001',
        fetched_at: '2026-12-11T12:35:00Z',
        rows: makeFreshGateRows('job-1001'),
      });

    const ctrl = startMeasureRunWatch(makeSpec(), {
      onState: (s) => states.push(s),
      onLanded: (s, rows) => landedCalls.push({ id: s.measurementId, count: rows.length }),
      getStatus,
      fetchFresh,
      initialDelayMs: 1_000,
      freshRetryDelaysMs: [0],
    });

    // Initial poll at 1s -> RUNNING
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.phase).toBe('running');
    expect(states.at(-1)?.lifeCycleState).toBe('RUNNING');

    // Second poll at +20s -> 503 transient retry
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(states.at(-1)?.phase).toBe('running');
    expect(states.at(-1)?.transientErrorCount).toBe(1);

    // Third poll at +20s -> 429 with Retry-After: 15s
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStatus).toHaveBeenCalledTimes(3);
    expect(states.at(-1)?.phase).toBe('running');
    expect(states.at(-1)?.rateLimitRetryCount).toBe(1);
    expect(states.at(-1)?.nextPollDelayMs).toBe(15_000);

    // Fourth poll at +15s -> SUCCESS -> fresh fetch -> landed
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getStatus).toHaveBeenCalledTimes(4);
    expect(fetchFresh).toHaveBeenCalledTimes(1);
    expect(fetchFresh.mock.calls[0]?.[0]).toBe('job-1001');
    expect(states.at(-1)?.phase).toBe('landed');
    expect(landedCalls).toEqual([{ id: 'job-1001', count: 2 }]);
    ctrl.stop();

    // 2. Unmount / stop() cancels pending timers AND aborts in-flight requests so zero further polls fire.
    let abortedSeen = false;
    const stopStates: MeasureRunWatchState[] = [];
    const slowStatus = vi.fn(
      (_id: number, _repairId?: number | null, opts?: { signal?: AbortSignal }) =>
        new Promise<RejudgeStatusResponse>((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            abortedSeen = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );
    const ctrl2 = startMeasureRunWatch(makeSpec({ databricksRunId: 2002, measurementId: 'job-2002' }), {
      onState: (s) => stopStates.push(s),
      getStatus: slowStatus,
      initialDelayMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(slowStatus).toHaveBeenCalledTimes(1);
    const statesBeforeStop = stopStates.length;
    ctrl2.stop();
    expect(abortedSeen).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(slowStatus).toHaveBeenCalledTimes(1);
    expect(stopStates.length).toBe(statesBeforeStop);
  });

  it('formats elapsed durations, extracts single/multi-suite confirm specs (skipping cancelled runs), and persists per-user sessionStorage with TTL', () => {
    expect(formatElapsedDuration(0)).toBe('0s');
    expect(formatElapsedDuration(45_000)).toBe('45s');
    expect(formatElapsedDuration(12 * 60_000 + 5_000)).toBe('12m 05s');
    expect(formatElapsedDuration(65 * 60_000 + 30_000)).toBe('1h 05m');

    const singleConfirm: ConfirmActionResponse = {
      action_id: 'act-1',
      action_name: 'launch_eval_run',
      job_key: 'cap_harbor_regression',
      job_id: '11',
      run_id: '3001',
      result_ref: 'https://example.cloud.databricks.com/jobs/11/runs/3001',
      estimated_cost_usd: 12,
    };
    const singleSpecs = buildWatchedSpecsFromConfirm(
      singleConfirm,
      { targetName: 'example-skill', suite: 'suites/example-evaluation.yaml', armSummary: 'current vs with-skill' },
      1_765_000_000_000
    );
    expect(singleSpecs).toHaveLength(1);
    expect(singleSpecs[0]?.measurementId).toBe('job-3001');
    expect(singleSpecs[0]?.harness).toBe('claude-code');

    const groupConfirm: ConfirmActionResponse = {
      action_id: 'act-2',
      action_name: 'launch_eval_run',
      job_key: 'cap_harbor_codex',
      job_id: '12',
      run_id: '4001',
      result_ref: 'https://example.cloud.databricks.com/jobs/12/runs/4001',
      estimated_cost_usd: 25,
      measurement_group: 'grp-1',
      child_runs: [
        {
          suite: 'suites/value.yaml',
          role: 'value',
          run_id: '4001',
          result_ref: 'https://example.cloud.databricks.com/jobs/12/runs/4001',
        },
        {
          suite: 'suites/guard.yaml',
          role: 'guard',
          run_id: '4002',
          result_ref: 'https://example.cloud.databricks.com/jobs/12/runs/4002',
        },
      ],
      cancel_results: [{ suite: 'suites/guard.yaml', role: 'guard', run_id: '4002', cancelled: true }],
      partial_launch: true,
    };
    const groupSpecs = buildWatchedSpecsFromConfirm(
      groupConfirm,
      { targetName: 'example-skill', suite: 'suites/value.yaml', armSummary: 'current vs with-skill' },
      1_765_000_000_000
    );
    expect(groupSpecs).toHaveLength(1);
    expect(groupSpecs[0]?.measurementId).toBe('job-4001');
    expect(groupSpecs[0]?.harness).toBe('codex');
    expect(groupSpecs[0]?.suiteRole).toBe('value');

    // Scoped sessionStorage isolation (workspace + catalog + user), blank-part refusal, TTL pruning, and user-switch clear.
    const store = new MemoryStorage();
    const t0 = 1_765_000_000_000;
    const aliceWsACat1: WatchedMeasureRunScope = {
      workspaceUrl: 'https://ws-a.example.cloud.databricks.com/',
      catalog: 'test_cat_a',
      user: 'alice@example.com',
    };
    const aliceWsBCat1: WatchedMeasureRunScope = {
      workspaceUrl: 'https://ws-b.example.cloud.databricks.com',
      catalog: 'test_cat_a',
      user: 'alice@example.com',
    };
    const aliceWsACat2: WatchedMeasureRunScope = {
      workspaceUrl: 'https://ws-a.example.cloud.databricks.com',
      catalog: 'test_cat_b',
      user: 'alice@example.com',
    };
    const bobWsACat1: WatchedMeasureRunScope = {
      workspaceUrl: 'https://ws-a.example.cloud.databricks.com',
      catalog: 'test_cat_a',
      user: 'bob@example.com',
    };

    // 1. Refuse to read or write when any scope part is blank (zero shared 'anonymous' bucket).
    expect(
      buildWatchedStorageKey({ workspaceUrl: 'https://ws-a.example.com', catalog: 'test_cat', user: '' })
    ).toBeNull();
    expect(
      buildWatchedStorageKey({ workspaceUrl: 'https://ws-a.example.com', catalog: '', user: 'alice@example.com' })
    ).toBeNull();
    expect(buildWatchedStorageKey({ workspaceUrl: '', catalog: 'test_cat', user: 'alice@example.com' })).toBeNull();
    expect(
      upsertWatchedMeasureRuns(
        { workspaceUrl: 'https://ws-a.example.com', catalog: 'test_cat', user: '' },
        singleSpecs,
        store,
        t0
      )
    ).toEqual([]);
    expect(
      upsertWatchedMeasureRuns(
        { workspaceUrl: '', catalog: 'test_cat', user: 'alice@example.com' },
        singleSpecs,
        store,
        t0
      )
    ).toEqual([]);
    expect(
      upsertWatchedMeasureRuns(
        { workspaceUrl: 'https://ws-a.example.com', catalog: '  ', user: 'alice@example.com' },
        singleSpecs,
        store,
        t0
      )
    ).toEqual([]);
    expect(store.keys()).toEqual([]);

    // 2. Cross-workspace and cross-catalog isolation for the same user.
    upsertWatchedMeasureRuns(aliceWsACat1, singleSpecs, store, t0);
    expect(readWatchedMeasureRuns(aliceWsACat1, store, t0 + 1_000)).toHaveLength(1);
    expect(readWatchedMeasureRuns(aliceWsBCat1, store, t0 + 1_000)).toEqual([]);
    expect(readWatchedMeasureRuns(aliceWsACat2, store, t0 + 1_000)).toEqual([]);
    expect(store.keys().some((k) => k.includes('anonymous'))).toBe(false);

    // 3. Pruned after 4h TTL.
    expect(readWatchedMeasureRuns(aliceWsACat1, store, t0 + MEASURE_WATCH_TTL_MS + 1)).toEqual([]);

    // 4. User switch clears all cap-admin:evals:watched-runs:v1:* keys and isolates from the new user.
    store.setItem('unrelated-key', 'keep');
    expect(syncWatchedMeasureUser('bob@example.com', store)).toBe(true);
    expect(store.getItem(MEASURE_WATCH_ACTIVE_USER_KEY)).toBe('bob@example.com');
    expect(readWatchedMeasureRuns(bobWsACat1, store, t0 + 1_000)).toEqual([]);
    expect(
      store.keys().filter((k) => k.startsWith(MEASURE_WATCH_STORAGE_KEY_PREFIX) && k !== MEASURE_WATCH_ACTIVE_USER_KEY)
    ).toEqual([]);
    expect(store.getItem('unrelated-key')).toBe('keep');

    // 5. Explicit remove + clearWatchedMeasureRuns on auth failure / sign-out.
    upsertWatchedMeasureRuns(bobWsACat1, singleSpecs, store, t0);
    expect(readWatchedMeasureRuns(bobWsACat1, store, t0 + 1_000)).toHaveLength(1);
    removeWatchedMeasureRun(bobWsACat1, 'job-3001', store, t0 + 1_000);
    expect(readWatchedMeasureRuns(bobWsACat1, store, t0 + 1_000)).toEqual([]);

    upsertWatchedMeasureRuns(bobWsACat1, singleSpecs, store, t0);
    clearWatchedMeasureRuns(store);
    expect(store.keys().filter((k) => k.startsWith(MEASURE_WATCH_STORAGE_KEY_PREFIX))).toEqual([]);
    expect(store.getItem('unrelated-key')).toBe('keep');
  });
});
