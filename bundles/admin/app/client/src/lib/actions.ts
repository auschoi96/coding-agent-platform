import type {
  AppActionsStatusResponse,
  ConfirmActionRequest,
  ConfirmActionResponse,
  PrepareActionRequest,
  PrepareActionResponse,
  RejudgeResponse,
  RejudgeStatusResponse,
} from '../../../shared/action-types';

export class AppActionError extends Error {
  readonly status: number;
  readonly nextAction: string | null;

  constructor(message: string, status: number, nextAction: string | null = null) {
    super(message);
    this.name = 'AppActionError';
    this.status = status;
    this.nextAction = nextAction;
  }
}

export function extractActionError(raw: unknown, fallback: string): { error: string; nextAction: string | null } {
  if (typeof raw === 'object' && raw !== null) {
    const rec = raw as { error?: unknown; nextAction?: unknown };
    const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : fallback;
    const nextAction = typeof rec.nextAction === 'string' && rec.nextAction.trim() ? rec.nextAction.trim() : null;
    return { error, nextAction };
  }
  return { error: fallback, nextAction: null };
}

export async function getAppActionsStatus(): Promise<AppActionsStatusResponse> {
  const res = await fetch('/api/cc/actions/status');
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Status failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction);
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
    throw new AppActionError(parsed.error, res.status, parsed.nextAction);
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
    throw new AppActionError(parsed.error, res.status, parsed.nextAction);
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
    throw new AppActionError(parsed.error, res.status, parsed.nextAction);
  }
  return body as RejudgeResponse;
}

export async function getRejudgeStatus(
  databricksRunId: number,
  repairId?: number | null
): Promise<RejudgeStatusResponse> {
  const qs = repairId !== undefined && repairId !== null ? `?repair_id=${encodeURIComponent(String(repairId))}` : '';
  const res = await fetch(`/api/cc/actions/rejudge/${encodeURIComponent(String(databricksRunId))}/status${qs}`);
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = extractActionError(body, `Re-judge status failed (${res.status})`);
    throw new AppActionError(parsed.error, res.status, parsed.nextAction);
  }
  return body as RejudgeStatusResponse;
}
