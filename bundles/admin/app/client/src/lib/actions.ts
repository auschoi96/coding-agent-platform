import type {
  AppActionsStatusResponse,
  ConfirmActionRequest,
  ConfirmActionResponse,
  PrepareActionRequest,
  PrepareActionResponse,
} from '../../../shared/action-types';

function extractError(raw: unknown, fallback: string): string {
  if (typeof raw === 'object' && raw !== null && 'error' in raw) {
    const err = (raw as { error?: unknown }).error;
    if (typeof err === 'string' && err) return err;
  }
  return fallback;
}

export async function getAppActionsStatus(): Promise<AppActionsStatusResponse> {
  const res = await fetch('/api/cc/actions/status');
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(extractError(body, `Status failed (${res.status})`));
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
    throw new Error(extractError(body, `Prepare failed (${res.status})`));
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
    throw new Error(extractError(body, `Confirm failed (${res.status})`));
  }
  return body as ConfirmActionResponse;
}
