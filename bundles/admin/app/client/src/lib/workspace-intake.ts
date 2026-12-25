import {
  BENCHMARK_SAFE_ID_RE,
  referencesSession,
  type BenchmarkLabel,
  type WorkspaceSessionOption,
  type WorkspaceSessionsResponse,
} from '../../../shared/benchmark-types';

export type WorkspaceSession = Pick<WorkspaceSessionOption, 'sourceKind' | 'sessionId'>;

export interface WorkspacePick extends WorkspaceSessionOption {
  exampleId: string;
  label: BenchmarkLabel;
  status: 'ready' | 'running' | 'registered' | 'failed' | 'unconfirmed';
  error?: string;
  // Keep the exact submission across a lost response. A confirmed failed run gets a fresh ID.
  submission?: IntakeFields;
}

interface IntakeFields {
  exampleId: string;
  label: BenchmarkLabel;
  workType: string;
  suiteGoal: string;
  notes: string;
  intakeRequestId?: string;
}

export function sessionKey(session: WorkspaceSession) {
  return session.sourceKind + ':' + session.sessionId.trim();
}

// Mirrors validateIngestInput in server/benchmark-logic.ts.
export function validSessionId(session: WorkspaceSession) {
  return (
    (session.sourceKind === 'agent_turns' || session.sourceKind === 'session_review') &&
    typeof session.sessionId === 'string' &&
    /^[A-Za-z0-9._:/-]{1,160}$/.test(session.sessionId.trim())
  );
}

export function validSession(session: WorkspaceSessionOption) {
  return (
    validSessionId(session) &&
    session.sessionId === session.sessionId.trim() &&
    typeof session.sourceRevision === 'string' &&
    /^[0-9a-f]{64}$/.test(session.sourceRevision)
  );
}

// Freeze the displayed snapshot at selection. Never copy extra response
// properties (in particular, a submission) into the local review queue.
export function snapshotFields(session: WorkspaceSessionOption): WorkspaceSessionOption {
  const { sourceKind, sessionId, sourceRevision, codingAgent, model, turns, lastTime } = session;
  return { sourceKind, sessionId, sourceRevision, codingAgent, model, turns, lastTime };
}

export function snapshotLabel(session: WorkspaceSessionOption) {
  const count = session.turns == null ? 'Turn count unavailable' : `${session.turns} turns`;
  return [count, session.lastTime, `revision ${session.sourceRevision.slice(0, 12)}`].filter(Boolean).join(' · ');
}

// Manual IDs can name older sessions outside the most recent 40. Resolve
// the exact metadata before enabling registration, keeping IDs out of URLs.
export async function manualSessionSnapshot(session: WorkspaceSession, signal: AbortSignal) {
  const bytes = new TextEncoder().encode(session.sessionId);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  signal.throwIfAborted();
  const key = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const query = new URLSearchParams({ sourceKind: session.sourceKind, sessionKey: key });
  const response = await fetch(`/api/cc/benchmarks/sessions?${query}`, { signal, cache: 'no-store' });
  const data = response.ok ? ((await response.json()) as WorkspaceSessionsResponse) : null;
  const row = data?.sessions?.[0];
  if (
    !row ||
    data?.sessions.length !== 1 ||
    !validSession(row) ||
    row.sessionId !== session.sessionId ||
    row.sourceKind !== session.sourceKind
  )
    throw new IntakeRejected('Could not verify the selected workspace session.', response.status);
  return snapshotFields(row);
}

export function newExampleId(reserved: string[] = []) {
  const stem = 'ex-' + crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const used = new Set(reserved);
  let id = stem;
  for (let n = 2; used.has(id); n++) {
    const suffix = '-' + n;
    id = stem.slice(0, 64 - suffix.length) + suffix;
  }
  return id;
}

export function exampleIdIssue(id: string, reserved: string[], sessionIds: string[] = []) {
  if (!BENCHMARK_SAFE_ID_RE.test(id))
    return 'Use 1–64 lowercase letters, digits, hyphens or underscores. Start with a letter or digit.';
  if (sessionIds.some((sid) => referencesSession(id, sid)))
    return 'Choose an example ID unrelated to the private session ID.';
  if (reserved.includes(id)) return 'This example ID is already in use. Choose another ID.';
  return null;
}

// A rejected request can be skipped. A lost response could still have started a job.
export class IntakeRejected extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function ingestSession(
  session: WorkspaceSessionOption,
  fields: IntakeFields,
  signal?: AbortSignal
): Promise<number> {
  if (!validSession(session)) throw new IntakeRejected('Select the session again and review its current version.', 409);
  const issue = exampleIdIssue(fields.exampleId, [], [session.sessionId]);
  if (issue) throw new IntakeRejected(issue, 400);
  const response = await fetch('/api/cc/benchmarks/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'ingest' },
    body: JSON.stringify({
      ...fields,
      sourceKind: session.sourceKind,
      sourceSessionId: session.sessionId,
      sourceRevision: session.sourceRevision,
    }),
    signal,
  });
  const body = (await response.json().catch(() => null)) as { run?: number; exampleId?: string; error?: string } | null;
  if (response.status >= 400 && response.status < 500 && response.status !== 408)
    throw new IntakeRejected(body?.error ?? `HTTP ${response.status}`, response.status);
  if (
    !response.ok ||
    !body?.run ||
    !Number.isSafeInteger(body.run) ||
    body.run <= 0 ||
    (body.exampleId !== undefined && body.exampleId !== fields.exampleId)
  )
    throw new Error(body?.error ?? 'Could not confirm intake. Check recent runs before retrying.');
  return body.run;
}
