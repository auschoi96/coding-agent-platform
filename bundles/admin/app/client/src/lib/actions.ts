import {
  WATCH_TOKEN_REJECTED_CODE,
  type AppActionsStatusResponse,
  type ConfirmActionRequest,
  type ConfirmActionResponse,
  type FreshGateResultsResponse,
  type PrepareActionRequest,
  type PrepareActionResponse,
  type RejudgeResponse,
  type RejudgeStatusResponse,
} from '../../../shared/action-types';

export { WATCH_TOKEN_REJECTED_CODE };

export class AppActionError extends Error {
  readonly status: number;
  readonly nextAction: string | null;
  readonly retryAfterSec: number | null;
  readonly code: string | null;

  constructor(
    message: string,
    status: number,
    nextAction: string | null = null,
    retryAfterSec: number | null = null,
    code: string | null = null
  ) {
    super(message);
    this.name = 'AppActionError';
    this.status = status;
    this.nextAction = nextAction;
    this.retryAfterSec = retryAfterSec;
    this.code = code;
  }
}

export function isWatchTokenRejectedError(err: unknown): boolean {
  return err instanceof AppActionError && err.status === 403 && err.code === WATCH_TOKEN_REJECTED_CODE;
}

export function extractActionError(
  raw: unknown,
  fallback: string
): { error: string; nextAction: string | null; code: string | null } {
  if (typeof raw === 'object' && raw !== null) {
    const rec = raw as { error?: unknown; nextAction?: unknown; code?: unknown };
    const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : fallback;
    const nextAction = typeof rec.nextAction === 'string' && rec.nextAction.trim() ? rec.nextAction.trim() : null;
    const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : null;
    return { error, nextAction, code };
  }
  return { error: fallback, nextAction: null, code: null };
}

export async function getAppActionsStatus(): Promise<AppActionsStatusResponse> {
  const res = await fetch('/api/cc/actions/status');
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Status failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction, null, parsed.code);
  }
  return body as AppActionsStatusResponse;
}

export async function prepareAppAction(req: PrepareActionRequest): Promise<PrepareActionResponse> {
  const res = await fetch('/api/cc/actions/prepare', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
    },
    body: JSON.stringify(req),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Prepare failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction, null, parsed.code);
  }
  return body as PrepareActionResponse;
}

export async function confirmAppAction(req: ConfirmActionRequest): Promise<ConfirmActionResponse> {
  const res = await fetch('/api/cc/actions/confirm', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
    },
    body: JSON.stringify(req),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Confirm failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction, null, parsed.code);
  }
  return body as ConfirmActionResponse;
}

export async function rejudgeEvalRun(runId: string): Promise<RejudgeResponse> {
  const res = await fetch('/api/cc/actions/rejudge', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
    },
    body: JSON.stringify({ run_id: runId }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Re-judge failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction, null, parsed.code);
  }
  return body as RejudgeResponse;
}

function parseRetryAfterHeader(res: Response): number | null {
  const headerRetry = res.headers.get('retry-after');
  const parsedRetry = headerRetry ? Number.parseInt(headerRetry, 10) : Number.NaN;
  return Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : null;
}

export const WATCH_TOKEN_HEADER = 'X-CAP-Watch-Token';

export async function getRejudgeStatus(
  databricksRunId: number,
  repairId?: number | null,
  opts?: { signal?: AbortSignal; watchToken?: string | null }
): Promise<RejudgeStatusResponse> {
  const qs = repairId !== undefined && repairId !== null ? `?repair_id=${encodeURIComponent(String(repairId))}` : '';
  const headers = opts?.watchToken ? { [WATCH_TOKEN_HEADER]: opts.watchToken } : undefined;
  const res = await fetch(`/api/cc/actions/rejudge/${encodeURIComponent(String(databricksRunId))}/status${qs}`, {
    cache: 'no-store',
    signal: opts?.signal,
    ...(headers ? { headers } : {}),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Re-judge status failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction, parseRetryAfterHeader(res), parsed.code);
  }
  return body as RejudgeStatusResponse;
}

/**
 * Fetches fresh `gate_results` rows through the uncached server path (`analytics.exports().query` with `asUser`).
 * Used on Re-judge completion, measurement-run watch completion, and the Measurement Detail manual Refresh control.
 */
export async function fetchFreshGateResults(
  runId: string,
  opts?: { signal?: AbortSignal }
): Promise<FreshGateResultsResponse> {
  const trimmed = runId.trim();
  if (!trimmed) {
    throw new AppActionError(
      'run_id is required for fresh gate_results lookup.',
      400,
      'Select a measurement run before refreshing.'
    );
  }
  const qs = `?run_id=${encodeURIComponent(trimmed)}`;
  const res = await fetch(`/api/cc/actions/gate-results/fresh${qs}`, {
    cache: 'no-store',
    signal: opts?.signal,
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Fresh gate_results fetch failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction, parseRetryAfterHeader(res));
  }
  return body as FreshGateResultsResponse;
}
