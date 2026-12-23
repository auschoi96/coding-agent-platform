import {
  BENCHMARK_SAFE_ID_RE,
  type BenchmarkLabel,
  type WorkspaceSessionOption,
} from '../../../shared/benchmark-types';

export type WorkspaceSession = Pick<WorkspaceSessionOption, 'sourceKind' | 'sessionId'>;

export interface WorkspacePick extends WorkspaceSession {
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
export function validSession(session: WorkspaceSession) {
  return (
    (session.sourceKind === 'agent_turns' || session.sourceKind === 'session_review') &&
    /^[A-Za-z0-9._:/-]{1,160}$/.test(session.sessionId.trim())
  );
}

export function availableExampleId(stem: string, reserved: string[]) {
  const used = new Set(reserved);
  let id = stem;
  for (let n = 2; used.has(id); n++) {
    const suffix = '-' + n;
    id = stem.slice(0, 64 - suffix.length) + suffix;
  }
  return id;
}

export function exampleIdIssue(id: string, reserved: string[]) {
  if (!BENCHMARK_SAFE_ID_RE.test(id))
    return 'Use 1–64 lowercase letters, digits, hyphens or underscores. Start with a letter or digit.';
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
  session: WorkspaceSession,
  fields: IntakeFields,
  signal?: AbortSignal
): Promise<number> {
  if (!validSession(session)) throw new Error('Pick a workspace session or enter a valid session ID.');
  if (!BENCHMARK_SAFE_ID_RE.test(fields.exampleId)) throw new Error('Enter a valid example ID.');
  const response = await fetch('/api/cc/benchmarks/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'ingest' },
    body: JSON.stringify({
      ...fields,
      sourceKind: session.sourceKind,
      sourceSessionId: session.sessionId.trim(),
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
