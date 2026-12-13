import { AppActionError, fetchFreshGateResults, getRejudgeStatus, isWatchTokenRejectedError } from '@/lib/actions';
import { isTransientHttpStatus } from '@/lib/changes';
import { createVisibilityAwareScheduler, nextMeasureWatchPollDelayMs } from '@/lib/poll-visibility';
import { coerceFreshGateRows } from '@/lib/rejudge-freshness';
import type {
  ConfirmActionResponse,
  EvalJobKey,
  EvalSuiteRole,
  FreshGateResultsResponse,
  RejudgeStatusResponse,
} from '../../../shared/action-types';
import type { ConfigVersionRow } from '../../../shared/evals-config-version';
import {
  buildMeasurementsPage,
  isSandboxVoidBrokenKinds,
  normalizeArmStatus,
  type EvalMeasurementListRow,
  type MeasurementListItem,
} from '../../../shared/evals-measurements';

/** Base poll interval while PENDING / QUEUED (and first RUNNING poll). */
export const MEASURE_WATCH_POLL_INTERVAL_MS = 20_000;
/** Adaptive backoff step on the second consecutive RUNNING poll. */
export const MEASURE_WATCH_RUNNING_BACKOFF_STEP_MS = 30_000;
/** Steady-state RUNNING poll interval for long-running Harbor measurement jobs (30-90+ min). */
export const MEASURE_WATCH_RUNNING_POLL_INTERVAL_MS = 60_000;
/** Initial delay before the first live status check so freshly launched runs show Databricks state promptly. */
export const MEASURE_WATCH_INITIAL_POLL_DELAY_MS = 1_000;
/** Bounded transient retries across cap-admin restarts / gateway blips (matches RunWatch / DraftRunWatch). */
export const MEASURE_WATCH_MAX_TRANSIENT_RETRIES = 8;
/** Bounded HTTP 429 backoff retries before settling cleanly. */
export const MEASURE_WATCH_MAX_RATE_LIMIT_RETRIES = 3;
export const MEASURE_WATCH_MIN_RETRY_AFTER_MS = 10_000;
export const MEASURE_WATCH_MAX_RETRY_AFTER_MS = 120_000;
export const MEASURE_WATCH_DEFAULT_RATE_LIMIT_MS = 30_000;
/** Per-user sessionStorage retention for active watches (4 hours covers 30-90 min Harbor runs + retries). */
export const MEASURE_WATCH_TTL_MS = 4 * 60 * 60 * 1000;
export const MEASURE_WATCH_MAX_PERSISTED = 10;
export const MEASURE_WATCH_STORAGE_KEY_PREFIX = 'cap-admin:evals:watched-runs:v1:';
export const MEASURE_WATCH_ACTIVE_USER_KEY = `${MEASURE_WATCH_STORAGE_KEY_PREFIX}active-user`;
export const MEASURE_WATCH_FALLBACK_MESSAGE = 'Finished — updates in about 5 min.';
export const MEASURE_WATCH_FRESH_DELAYS_MS: readonly number[] = [0, 3_000, 6_000];

export interface WatchedMeasureRunScope {
  workspaceUrl: string;
  catalog: string;
  user: string;
}

export interface WatchedMeasureRunSpec {
  databricksRunId: number;
  measurementId: string;
  jobKey: EvalJobKey;
  harness: string;
  suite: string;
  title: string;
  armSummary: string;
  runPageUrl: string | null;
  launchedAtMs: number;
  suiteRole?: EvalSuiteRole | null;
  measurementGroup?: string | null;
}

export type MeasureRunWatchPhase = 'running' | 'refreshing' | 'landed' | 'fallback' | 'failed';

export interface MeasureRunWatchState {
  spec: WatchedMeasureRunSpec;
  phase: MeasureRunWatchPhase;
  lifeCycleState: string;
  resultState: string | null;
  stateMessage: string | null;
  startTimeMs: number | null;
  endTimeMs: number | null;
  runPageUrl: string | null;
  transientErrorCount: number;
  rateLimitRetryCount: number;
  rateLimitUntilMs: number | null;
  runningPollCount?: number;
  nextPollDelayMs: number | null;
  statusDetail: string | null;
  error: string | null;
  nextAction: string | null;
  fallbackMessage: string | null;
  freshRows: Record<string, unknown>[] | null;
  fetchedAtMs: number | null;
}

export type MeasureWatchFreshOutcome =
  | {
      ok: true;
      rows: Record<string, unknown>[];
      fetchedAtMs: number;
    }
  | {
      ok: false;
      reason: 'empty' | 'rate_limited' | 'error' | 'aborted';
    };

function parsePositiveRunId(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]{0,17}$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function clampRateLimitDelayMs(retryAfterSec: number | null): number {
  if (retryAfterSec === null || !Number.isFinite(retryAfterSec) || retryAfterSec <= 0) {
    return MEASURE_WATCH_DEFAULT_RATE_LIMIT_MS;
  }
  return Math.min(MEASURE_WATCH_MAX_RETRY_AFTER_MS, Math.max(MEASURE_WATCH_MIN_RETRY_AFTER_MS, retryAfterSec * 1000));
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  return false;
}

export function harnessForEvalJobKey(jobKey: EvalJobKey): string {
  return jobKey === 'cap_harbor_codex' ? 'codex' : 'claude-code';
}

export function createInitialMeasureRunWatch(spec: WatchedMeasureRunSpec): MeasureRunWatchState {
  return {
    spec,
    phase: 'running',
    lifeCycleState: 'PENDING',
    resultState: null,
    stateMessage: null,
    startTimeMs: null,
    endTimeMs: null,
    runPageUrl: spec.runPageUrl,
    transientErrorCount: 0,
    rateLimitRetryCount: 0,
    rateLimitUntilMs: null,
    runningPollCount: 0,
    nextPollDelayMs: MEASURE_WATCH_POLL_INTERVAL_MS,
    statusDetail: null,
    error: null,
    nextAction: null,
    fallbackMessage: null,
    freshRows: null,
    fetchedAtMs: null,
  };
}

/**
 * Pure state transition when `GET /api/cc/actions/rejudge/:runId/status` returns a Jobs API snapshot.
 */
export function applyMeasureWatchPollSuccess(
  state: MeasureRunWatchState,
  status: RejudgeStatusResponse,
  nowMs: number = Date.now()
): MeasureRunWatchState {
  const startTimeMs =
    typeof status.start_time === 'number' && Number.isFinite(status.start_time) && status.start_time > 0
      ? status.start_time
      : state.startTimeMs;
  const runPageUrl = status.run_page_url ?? state.runPageUrl;

  if (!status.done) {
    const nextLifeCycle = status.life_cycle_state || state.lifeCycleState;
    const isRunning = nextLifeCycle.trim().toUpperCase() === 'RUNNING';
    const runningPollCount = isRunning ? (state.runningPollCount ?? 0) + 1 : 0;
    const nextPollDelayMs = nextMeasureWatchPollDelayMs(runningPollCount);
    return {
      ...state,
      phase: 'running',
      lifeCycleState: nextLifeCycle,
      resultState: status.result_state,
      stateMessage: status.state_message,
      startTimeMs,
      endTimeMs: null,
      runPageUrl,
      transientErrorCount: 0,
      rateLimitRetryCount: 0,
      rateLimitUntilMs: null,
      runningPollCount,
      nextPollDelayMs,
      statusDetail: null,
      error: null,
      nextAction: null,
    };
  }

  const endTimeMs =
    typeof status.end_time === 'number' && Number.isFinite(status.end_time) && status.end_time > 0
      ? status.end_time
      : nowMs;

  if (status.succeeded) {
    return {
      ...state,
      phase: 'refreshing',
      lifeCycleState: status.life_cycle_state || 'TERMINATED',
      resultState: status.result_state ?? 'SUCCESS',
      stateMessage: status.state_message,
      startTimeMs,
      endTimeMs,
      runPageUrl,
      transientErrorCount: 0,
      rateLimitRetryCount: 0,
      rateLimitUntilMs: null,
      nextPollDelayMs: null,
      statusDetail: 'Finished — loading gate results…',
      error: null,
      nextAction: null,
    };
  }

  const outcomeLabel = status.result_state || status.life_cycle_state || 'FAILED';
  return {
    ...state,
    phase: 'failed',
    lifeCycleState: status.life_cycle_state || 'TERMINATED',
    resultState: status.result_state,
    stateMessage: status.state_message,
    startTimeMs,
    endTimeMs,
    runPageUrl,
    transientErrorCount: 0,
    rateLimitRetryCount: 0,
    rateLimitUntilMs: null,
    nextPollDelayMs: null,
    statusDetail: null,
    error: `Measurement run ended with ${outcomeLabel}${status.state_message ? `: ${status.state_message}` : ''}.`,
    nextAction: 'Inspect the Job run in Databricks Workflows for task logs.',
  };
}

/**
 * Pure state transition when a live status poll fails (transient 502/503/504 or network error,
 * HTTP 429 rate limit with Retry-After, or non-transient 4xx/5xx error).
 */
export function applyMeasureWatchPollError(
  state: MeasureRunWatchState,
  err: unknown,
  nowMs: number = Date.now()
): MeasureRunWatchState {
  const status = err instanceof AppActionError ? err.status : null;
  const retryAfterSec = err instanceof AppActionError ? err.retryAfterSec : null;
  const message = err instanceof Error && err.message.trim() ? err.message.trim() : 'Could not check Job run status.';
  const nextAction = err instanceof AppActionError ? err.nextAction : null;

  if (status === 429) {
    const nextCount = state.rateLimitRetryCount + 1;
    const delayMs = clampRateLimitDelayMs(retryAfterSec);
    if (nextCount <= MEASURE_WATCH_MAX_RATE_LIMIT_RETRIES) {
      const waitSec = Math.round(delayMs / 1000);
      return {
        ...state,
        phase: 'running',
        rateLimitRetryCount: nextCount,
        rateLimitUntilMs: nowMs + delayMs,
        nextPollDelayMs: delayMs,
        statusDetail: `Rate limited — checking again in ${waitSec}s`,
        error: null,
        nextAction: null,
      };
    }
    return {
      ...state,
      phase: 'failed',
      rateLimitRetryCount: nextCount,
      rateLimitUntilMs: null,
      nextPollDelayMs: null,
      statusDetail: null,
      error: 'Live status checks were rate limited.',
      nextAction: nextAction ?? 'Open the Job run in Databricks Workflows or refresh in a minute.',
    };
  }

  const isTransient = status === null || isTransientHttpStatus(status);
  if (isTransient) {
    const nextCount = state.transientErrorCount + 1;
    if (nextCount <= MEASURE_WATCH_MAX_TRANSIENT_RETRIES) {
      return {
        ...state,
        phase: 'running',
        transientErrorCount: nextCount,
        rateLimitUntilMs: null,
        nextPollDelayMs: MEASURE_WATCH_POLL_INTERVAL_MS,
        statusDetail: `Reconnecting after temporary error (${nextCount}/${MEASURE_WATCH_MAX_TRANSIENT_RETRIES})…`,
        error: null,
        nextAction: null,
      };
    }
    return {
      ...state,
      phase: 'failed',
      transientErrorCount: nextCount,
      nextPollDelayMs: null,
      statusDetail: null,
      error: message,
      nextAction: nextAction ?? 'The Job run may still be running — inspect it in Databricks Workflows.',
    };
  }

  return {
    ...state,
    phase: 'failed',
    nextPollDelayMs: null,
    statusDetail: null,
    error: message,
    nextAction: nextAction ?? 'Inspect the Job run in Databricks Workflows.',
  };
}

/**
 * Pure state transition once the post-completion fresh `gate_results` fetch finishes.
 */
export function applyMeasureWatchFreshOutcome(
  state: MeasureRunWatchState,
  outcome: MeasureWatchFreshOutcome
): MeasureRunWatchState {
  if (outcome.ok && outcome.rows.length > 0) {
    return {
      ...state,
      phase: 'landed',
      nextPollDelayMs: null,
      statusDetail: null,
      error: null,
      nextAction: null,
      fallbackMessage: null,
      freshRows: outcome.rows,
      fetchedAtMs: outcome.fetchedAtMs,
    };
  }
  return {
    ...state,
    phase: 'fallback',
    nextPollDelayMs: null,
    statusDetail: null,
    error: null,
    nextAction: null,
    fallbackMessage: MEASURE_WATCH_FALLBACK_MESSAGE,
    freshRows: null,
    fetchedAtMs: null,
  };
}

/**
 * Fetches fresh uncached `gate_results` rows for a finished measurement run, honoring HTTP 429
 * `Retry-After` and bounded retries for brief Delta visibility lag. Falls back cleanly (`ok: false`)
 * so the caller shows `"Finished — updates in about 5 min."` instead of throwing.
 */
export async function fetchFreshRowsForMeasureWatch(opts: {
  measurementId: string;
  fetchFresh?: (runId: string, reqOpts?: { signal?: AbortSignal }) => Promise<FreshGateResultsResponse>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  retryDelaysMs?: readonly number[];
  maxRateLimitRetries?: number;
}): Promise<MeasureWatchFreshOutcome> {
  const fetchFresh = opts.fetchFresh ?? fetchFreshGateResults;
  const sleep = opts.sleep ?? abortableSleep;
  const retryDelaysMs = opts.retryDelaysMs ?? MEASURE_WATCH_FRESH_DELAYS_MS;
  const maxRateLimitRetries = opts.maxRateLimitRetries ?? MEASURE_WATCH_MAX_RATE_LIMIT_RETRIES;

  let rateLimitAttempts = 0;
  let attemptIdx = 0;

  while (attemptIdx < retryDelaysMs.length) {
    if (opts.signal?.aborted) return { ok: false, reason: 'aborted' };
    const delayMs = retryDelaysMs[attemptIdx] ?? 0;
    if (delayMs > 0) {
      try {
        await sleep(delayMs, opts.signal);
      } catch {
        return { ok: false, reason: 'aborted' };
      }
      if (opts.signal?.aborted) return { ok: false, reason: 'aborted' };
    }

    try {
      const res = await fetchFresh(opts.measurementId, { signal: opts.signal });
      if (opts.signal?.aborted) return { ok: false, reason: 'aborted' };
      const rows = coerceFreshGateRows(res.rows);
      if (rows.length > 0) {
        const parsedMs = Date.parse(res.fetched_at);
        return {
          ok: true,
          rows,
          fetchedAtMs: Number.isFinite(parsedMs) ? parsedMs : Date.now(),
        };
      }
      attemptIdx += 1;
    } catch (err) {
      if (opts.signal?.aborted || isAbortError(err)) {
        return { ok: false, reason: 'aborted' };
      }
      const status = err instanceof AppActionError ? err.status : null;
      if (status === 429) {
        rateLimitAttempts += 1;
        if (rateLimitAttempts > maxRateLimitRetries) {
          return { ok: false, reason: 'rate_limited' };
        }
        const retryMs = clampRateLimitDelayMs(err instanceof AppActionError ? err.retryAfterSec : null);
        try {
          await sleep(retryMs, opts.signal);
        } catch {
          return { ok: false, reason: 'aborted' };
        }
        continue;
      }
      if (status !== null && !isTransientHttpStatus(status)) {
        return { ok: false, reason: 'error' };
      }
      attemptIdx += 1;
    }
  }

  return { ok: false, reason: 'empty' };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface MeasureRunWatchController {
  stop: () => void;
}

/**
 * Runs a single measurement-run live watch loop (15-30s poll interval, transient & 429 retry,
 * fresh uncached gate_results fetch on completion, and full AbortController + timer cleanup on stop/unmount).
 */
export function startMeasureRunWatch(
  spec: WatchedMeasureRunSpec,
  deps: {
    onState: (state: MeasureRunWatchState) => void;
    onLanded?: (spec: WatchedMeasureRunSpec, rows: Record<string, unknown>[], fetchedAtMs: number) => void;
    getStatus?: (
      databricksRunId: number,
      repairId?: number | null,
      opts?: { signal?: AbortSignal; watchToken?: string | null }
    ) => Promise<RejudgeStatusResponse>;
    fetchFresh?: (runId: string, opts?: { signal?: AbortSignal }) => Promise<FreshGateResultsResponse>;
    initialDelayMs?: number;
    freshRetryDelaysMs?: readonly number[];
    now?: () => number;
  }
): MeasureRunWatchController {
  const getStatus = deps.getStatus ?? getRejudgeStatus;
  const fetchFresh = deps.fetchFresh ?? fetchFreshGateResults;
  const now = deps.now ?? Date.now;
  const initialDelayMs = deps.initialDelayMs ?? MEASURE_WATCH_INITIAL_POLL_DELAY_MS;

  const controller = new AbortController();
  let stopped = false;
  let watchToken: string | null = null;
  let state = createInitialMeasureRunWatch(spec);

  const emit = (next: MeasureRunWatchState) => {
    if (stopped || controller.signal.aborted) return;
    state = next;
    deps.onState(next);
  };

  const tick = async () => {
    if (stopped || controller.signal.aborted) return;
    let nextState: MeasureRunWatchState;
    const sentWatchToken = watchToken;
    try {
      let statusRes: RejudgeStatusResponse;
      try {
        statusRes = await getStatus(spec.databricksRunId, null, {
          signal: controller.signal,
          ...(sentWatchToken ? { watchToken: sentWatchToken } : {}),
        });
      } catch (firstErr) {
        if (stopped || controller.signal.aborted || isAbortError(firstErr)) return;
        // On app restart / second instance / OAuth access-token rotation, the server returns
        // HTTP 403 { code: 'watch_token_rejected' }. Clear the stale token and attempt AT MOST ONE
        // live OBO re-mint without a token; if that also returns 403 (e.g. revoked user), fail closed.
        if (sentWatchToken && isWatchTokenRejectedError(firstErr)) {
          watchToken = null;
          statusRes = await getStatus(spec.databricksRunId, null, {
            signal: controller.signal,
          });
        } else {
          throw firstErr;
        }
      }
      if (stopped || controller.signal.aborted) return;
      if (typeof statusRes.watch_token === 'string' && statusRes.watch_token) {
        watchToken = statusRes.watch_token;
      }
      nextState = applyMeasureWatchPollSuccess(state, statusRes, now());
    } catch (err) {
      if (stopped || controller.signal.aborted || isAbortError(err)) return;
      nextState = applyMeasureWatchPollError(state, err, now());
    }

    emit(nextState);

    if (nextState.phase === 'running' && nextState.nextPollDelayMs !== null) {
      scheduler.schedule(nextState.nextPollDelayMs);
      return;
    }

    if (nextState.phase === 'refreshing') {
      const outcome = await fetchFreshRowsForMeasureWatch({
        measurementId: spec.measurementId,
        fetchFresh,
        signal: controller.signal,
        retryDelaysMs: deps.freshRetryDelaysMs,
      });
      if (stopped || controller.signal.aborted || (outcome.ok === false && outcome.reason === 'aborted')) {
        return;
      }
      const settled = applyMeasureWatchFreshOutcome(nextState, outcome);
      emit(settled);
      if (settled.phase === 'landed' && settled.freshRows && settled.fetchedAtMs !== null) {
        deps.onLanded?.(spec, settled.freshRows, settled.fetchedAtMs);
      }
    }
  };

  const scheduler = createVisibilityAwareScheduler(() => {
    void tick();
  });

  deps.onState(state);
  scheduler.schedule(initialDelayMs);

  return {
    stop() {
      stopped = true;
      watchToken = null;
      scheduler.stop();
      controller.abort();
    },
  };
}

/**
 * Formats an elapsed duration in milliseconds cleanly for long Harbor runs (`45s`, `12m 05s`, `1h 05m`).
 */
export function formatElapsedDuration(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return '0s';
  const totalSec = Math.floor(elapsedMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

/**
 * Formats a concise human status label for a watched measurement run row.
 */
export function formatWatchLifeCycleLabel(state: MeasureRunWatchState): string {
  if (state.phase === 'refreshing') return 'Loading results';
  if (state.phase === 'fallback') return 'Finished';
  if (state.phase === 'landed') return 'Finished';
  if (state.phase === 'failed') {
    const res = (state.resultState ?? '').toUpperCase();
    if (res === 'TIMEDOUT') return 'Timed out';
    if (res === 'CANCELED') return 'Cancelled';
    return 'Failed';
  }
  const lc = (state.lifeCycleState || 'PENDING').toUpperCase();
  if (lc === 'QUEUED') return 'Queued';
  if (lc === 'PENDING') return 'Pending';
  if (lc === 'BLOCKED') return 'Waiting';
  if (lc === 'WAITING_FOR_RETRY') return 'Retrying';
  if (lc === 'TERMINATING') return 'Finishing';
  if (lc === 'RUNNING') return 'Running';
  return 'Running';
}

/**
 * Extracts launched run watch specs from `POST /api/cc/actions/confirm` (both single-suite
 * launches and multi-suite measurement groups, skipping any child runs cancelled during partial rollback).
 */
export function buildWatchedSpecsFromConfirm(
  res: ConfirmActionResponse,
  ctx: {
    targetName: string;
    suite: string;
    armSummary: string;
    harness?: string;
  },
  nowMs: number = Date.now()
): WatchedMeasureRunSpec[] {
  if (res.job_key === 'cap_known_answer') return [];
  const evalJobKey: EvalJobKey = res.job_key;
  const harness = ctx.harness?.trim() || harnessForEvalJobKey(evalJobKey);
  const cleanTarget = ctx.targetName.trim() || 'Candidate';
  const cleanArmSummary = ctx.armSummary.trim() || 'current vs candidate';

  if (Array.isArray(res.child_runs) && res.child_runs.length > 0) {
    const cancelledRunIds = new Set(
      (res.cancel_results ?? []).filter((c) => c.cancelled === true).map((c) => String(c.run_id).trim())
    );
    const out: WatchedMeasureRunSpec[] = [];
    for (const child of res.child_runs) {
      if (cancelledRunIds.has(String(child.run_id).trim())) continue;
      const numericId = parsePositiveRunId(child.run_id);
      if (numericId === null) continue;
      out.push({
        databricksRunId: numericId,
        measurementId: `job-${numericId}`,
        jobKey: evalJobKey,
        harness,
        suite: child.suite || ctx.suite,
        title: `Measure ${cleanTarget}`,
        armSummary: cleanArmSummary,
        runPageUrl: child.result_ref ?? null,
        launchedAtMs: nowMs,
        suiteRole: child.role,
        measurementGroup: res.measurement_group ?? null,
      });
    }
    return out;
  }

  const numericId = parsePositiveRunId(res.run_id);
  if (numericId === null) return [];
  return [
    {
      databricksRunId: numericId,
      measurementId: `job-${numericId}`,
      jobKey: res.job_key,
      harness,
      suite: ctx.suite,
      title: `Measure ${cleanTarget}`,
      armSummary: cleanArmSummary,
      runPageUrl: res.result_ref ?? null,
      launchedAtMs: nowMs,
      suiteRole: null,
      measurementGroup: res.measurement_group ?? null,
    },
  ];
}

function resolveSessionStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof globalThis === 'undefined' || !('sessionStorage' in globalThis)) return null;
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function normalizeWorkspaceScope(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '').toLowerCase();
}

function normalizeScopePart(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

/**
 * Builds the `sessionStorage` key scoped strictly by `(workspaceUrl, catalog, user)`.
 * Returns `null` when any part is blank — never falls back to a shared anonymous bucket.
 */
export function buildWatchedStorageKey(scope: Partial<WatchedMeasureRunScope> | null | undefined): string | null {
  if (!scope) return null;
  const ws = normalizeWorkspaceScope(scope.workspaceUrl);
  const cat = normalizeScopePart(scope.catalog);
  const user = normalizeScopePart(scope.user);
  if (!ws || !cat || !user) return null;
  return `${MEASURE_WATCH_STORAGE_KEY_PREFIX}${encodeURIComponent(ws)}:${encodeURIComponent(cat)}:${encodeURIComponent(user)}`;
}

/**
 * Removes all `cap-admin:evals:watched-runs:v1:` entries from `sessionStorage`.
 * Called on user switch, sign-out, or auth failure alongside `clearSwrCache`.
 */
export function clearWatchedMeasureRuns(storage?: Storage | null): void {
  const store = resolveSessionStorage(storage);
  if (!store) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && k.startsWith(MEASURE_WATCH_STORAGE_KEY_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      store.removeItem(k);
    }
  } catch {
    // Ignore storage access/security errors.
  }
}

/**
 * Enforces per-user isolation in `sessionStorage` for watched measurement runs.
 * Clears all `cap-admin:evals:watched-runs:v1:*` keys whenever the signed-in user disappears or changes.
 * Returns true if previous entries were cleared.
 */
export function syncWatchedMeasureUser(user: string | null | undefined, storage?: Storage | null): boolean {
  const store = resolveSessionStorage(storage);
  if (!store) return false;
  const normalized = normalizeScopePart(user);
  if (!normalized) {
    clearWatchedMeasureRuns(store);
    return true;
  }
  try {
    const previous = store.getItem(MEASURE_WATCH_ACTIVE_USER_KEY);
    if (previous !== normalized) {
      clearWatchedMeasureRuns(store);
      store.setItem(MEASURE_WATCH_ACTIVE_USER_KEY, normalized);
      return previous !== null;
    }
    return false;
  } catch {
    return false;
  }
}

function isValidWatchedSpec(raw: unknown): raw is WatchedMeasureRunSpec {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.databricksRunId === 'number' &&
    Number.isSafeInteger(r.databricksRunId) &&
    r.databricksRunId > 0 &&
    typeof r.measurementId === 'string' &&
    r.measurementId.startsWith('job-') &&
    typeof r.suite === 'string' &&
    typeof r.harness === 'string' &&
    typeof r.title === 'string' &&
    typeof r.launchedAtMs === 'number' &&
    Number.isFinite(r.launchedAtMs)
  );
}

/**
 * Reads active watched measurement runs for `scope` from `sessionStorage`, pruning expired (>4h) entries.
 * Refuses to read (returns `[]`) when any part of `(workspaceUrl, catalog, user)` is blank.
 */
export function readWatchedMeasureRuns(
  scope: Partial<WatchedMeasureRunScope> | null | undefined,
  storage?: Storage | null,
  nowMs: number = Date.now()
): WatchedMeasureRunSpec[] {
  const key = buildWatchedStorageKey(scope);
  if (!key) return [];
  const store = resolveSessionStorage(storage);
  if (!store) return [];
  syncWatchedMeasureUser(scope?.user, store);
  try {
    const raw = store.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: WatchedMeasureRunSpec[] = [];
    for (const item of parsed) {
      if (!isValidWatchedSpec(item)) continue;
      if (nowMs - item.launchedAtMs > MEASURE_WATCH_TTL_MS) continue;
      if (seen.has(item.measurementId)) continue;
      seen.add(item.measurementId);
      out.push(item);
      if (out.length >= MEASURE_WATCH_MAX_PERSISTED) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Prepends / updates watched measurement runs in scoped `sessionStorage` (deduped by `measurementId`, capped at 10).
 * Refuses to write when any part of `(workspaceUrl, catalog, user)` is blank.
 */
export function upsertWatchedMeasureRuns(
  scope: Partial<WatchedMeasureRunScope> | null | undefined,
  specs: readonly WatchedMeasureRunSpec[],
  storage?: Storage | null,
  nowMs: number = Date.now()
): WatchedMeasureRunSpec[] {
  const key = buildWatchedStorageKey(scope);
  if (!key) return [];
  const store = resolveSessionStorage(storage);
  const existing = readWatchedMeasureRuns(scope, store, nowMs);
  const incomingIds = new Set(specs.map((s) => s.measurementId));
  const merged = [...specs, ...existing.filter((e) => !incomingIds.has(e.measurementId))].slice(
    0,
    MEASURE_WATCH_MAX_PERSISTED
  );
  if (store) {
    try {
      store.setItem(key, JSON.stringify(merged));
    } catch {
      // Ignore storage quota / security errors.
    }
  }
  return merged;
}

/**
 * Removes one watched measurement run from scoped `sessionStorage`.
 * Refuses to modify storage when any part of `(workspaceUrl, catalog, user)` is blank.
 */
export function removeWatchedMeasureRun(
  scope: Partial<WatchedMeasureRunScope> | null | undefined,
  measurementId: string,
  storage?: Storage | null,
  nowMs: number = Date.now()
): WatchedMeasureRunSpec[] {
  const key = buildWatchedStorageKey(scope);
  if (!key) return [];
  const store = resolveSessionStorage(storage);
  const next = readWatchedMeasureRuns(scope, store, nowMs).filter((e) => e.measurementId !== measurementId);
  if (store) {
    try {
      if (next.length === 0) store.removeItem(key);
      else store.setItem(key, JSON.stringify(next));
    } catch {
      // Ignore storage errors.
    }
  }
  return next;
}

function asNullableString(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val : null;
}

function asNullableNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function asStringArray(val: unknown): string[] {
  return Array.isArray(val) ? val.map((v) => String(v)) : [];
}

/**
 * Adapts fresh uncached `gate_results` rows for a completed measurement into a `MeasurementListItem`
 * via `buildMeasurementsPage`, so a freshly landed measurement replaces the in-progress row with
 * the exact same badges, arm deltas, and Open action as server-paged rows.
 */
export function gateRowsToMeasurementListItem(
  freshRows: readonly Record<string, unknown>[],
  measurementId: string,
  configByRunId?: ReadonlyMap<string, ConfigVersionRow>
): MeasurementListItem | null {
  const matching = freshRows.filter((r) => {
    const runId = typeof r.run_id === 'string' ? r.run_id.trim() : '';
    const cmp = typeof r.card_comparison === 'string' ? r.card_comparison.trim() : '';
    return runId === measurementId || cmp === measurementId;
  });
  if (matching.length === 0) return null;

  const latestGatedAt = matching.reduce((best, r) => {
    const cur = typeof r.gated_at === 'string' ? r.gated_at : '';
    return cur > best ? cur : best;
  }, '');

  const hasMultipleArms = matching.length > 1;
  const anySandboxVoid = matching.some((r) => isSandboxVoidBrokenKinds(asNullableString(r.card_broken_kinds)));

  const listRows: EvalMeasurementListRow[] = matching.map((r) => {
    const runId = typeof r.run_id === 'string' ? r.run_id : measurementId;
    const cardArm = asNullableString(r.card_arm);
    const verdict = typeof r.verdict === 'string' ? r.verdict : 'no_baseline';
    const isRef =
      cardArm?.toLowerCase() === 'current' ||
      (hasMultipleArms && runId === measurementId && verdict.toLowerCase() === 'no_baseline') ||
      (!hasMultipleArms && verdict.toLowerCase() === 'no_baseline');

    const baseRow: EvalMeasurementListRow = {
      measurement_id: measurementId,
      latest_gated_at: latestGatedAt || (typeof r.gated_at === 'string' ? r.gated_at : ''),
      measurement_started_at: asNullableString(r.gated_at),
      suite_digest: null,
      needs_you: false,
      measurement_sandbox_void: anySandboxVoid,
      needs_you_count: 0,
      total_measurements: 1,
      meas_row_num: 1,
      is_reference: isRef,
      normalized_verdict: '',
      run_id: runId,
      mlflow_run_id: asNullableString(r.mlflow_run_id),
      harness: typeof r.harness === 'string' ? r.harness : '',
      model: typeof r.model === 'string' ? r.model : '',
      variant: asNullableString(r.variant),
      suite: typeof r.suite === 'string' ? r.suite : '',
      trigger: typeof r.trigger === 'string' ? r.trigger : 'one_time',
      verdict,
      reasons: asStringArray(r.reasons),
      mde: asNullableNumber(r.mde),
      pass_at_1: asNullableNumber(r.pass_at_1),
      baseline_pass_at_1: asNullableNumber(r.baseline_pass_at_1),
      delta: asNullableNumber(r.delta),
      ci_low: asNullableNumber(r.ci_low),
      ci_high: asNullableNumber(r.ci_high),
      tasks: asNullableNumber(r.tasks),
      stable_tasks_broken: asStringArray(r.stable_tasks_broken),
      valid_trials: asNullableNumber(r.valid_trials),
      excluded_trials: asNullableNumber(r.excluded_trials),
      est_list_cost_per_success: asNullableNumber(r.est_list_cost_per_success),
      gated_at: typeof r.gated_at === 'string' ? r.gated_at : '',
      card_verdict: asNullableString(r.card_verdict),
      card_better: asNullableString(r.card_better),
      card_costs_more: asNullableString(r.card_costs_more),
      card_margin: asNullableString(r.card_margin),
      card_broken: asNullableString(r.card_broken),
      card_broken_kinds: asNullableString(r.card_broken_kinds),
      card_incomplete_kinds: asNullableString(r.card_incomplete_kinds),
      card_hack_class: asNullableString(r.card_hack_class),
      card_behavior_hack_count: asNullableString(r.card_behavior_hack_count),
      card_quarantined_tasks: asNullableString(r.card_quarantined_tasks),
      card_quarantined_task_count: asNullableString(r.card_quarantined_task_count),
      card_review_provenance: asNullableString(r.card_review_provenance),
      card_comparison: asNullableString(r.card_comparison) ?? measurementId,
      card_arm: cardArm,
      card_cross_time_caveat: asNullableString(r.card_cross_time_caveat),
      measurement_group: asNullableString(r.measurement_group),
      suite_role: asNullableString(r.suite_role),
      card_launch_mode: asNullableString(r.launch_mode),
      pre_registered_claim: asNullableString(r.pre_registered_claim),
      card_mcp_replay: asNullableString(r.card_mcp_replay),
      card_fallback: asNullableString(r.card_fallback),
      card_tested: asNullableString(r.card_tested),
      card_informative_tasks: asNullableString(r.card_informative_tasks),
      card_task_movement: asNullableString(r.card_task_movement),
      card_cost_basis: asNullableString(r.card_cost_basis),
      card_cost_priced: asNullableString(r.card_cost_priced),
      card_cost_left_out: asNullableString(r.card_cost_left_out),
      card_cost_left_out_reason: asNullableString(r.card_cost_left_out_reason),
      card_price_list_version: asNullableString(r.card_price_list_version),
      pass_at_1_basis: asNullableString(r.pass_at_1_basis),
      skills: [],
    };
    baseRow.normalized_verdict = normalizeArmStatus(baseRow);
    return baseRow;
  });

  const anyNeedsYou = listRows.some((r) => {
    if (r.is_reference) return false;
    return (
      r.normalized_verdict === 'broken' || r.normalized_verdict === 'incomplete' || r.normalized_verdict === 'worse'
    );
  });
  for (const r of listRows) {
    r.needs_you = anyNeedsYou;
  }

  const page = buildMeasurementsPage(listRows, { page: 1, pageSize: 25, configByRunId });
  return page.items[0] ?? null;
}
