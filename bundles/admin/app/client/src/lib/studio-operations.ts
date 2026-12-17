import { AUTH_FAILURE_EVENT } from './kit';
import type { StudyTaskFilesProposal } from '../../../shared/assistant-types';
import type { BenchmarkSuitesResponse } from '../../../shared/benchmark-types';
import { studyTaskDraftMetrics, type StudySpecRevision } from '../../../shared/study-types';
import type {
  StudioExperienceResponse,
  StudioOperation,
  StudioOperationRequest,
  StudioOperationResponse,
  StudioProofReference,
  StudioTaskReference,
} from '../../../shared/studio-operations';

export const studioApi = (study: StudySpecRevision) => '/api/cc/studies/' + encodeURIComponent(study.study_id);
const uncertain = 'I couldn’t confirm the request. Check saved activity before continuing.';

async function request<T>(url: string, signal?: AbortSignal, body?: object, background = false): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    signal,
    ...(body
      ? {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CAP-Request': '1',
            ...(background ? { Prefer: 'respond-async' } : {}),
          },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (response.status === 401 || response.status === 403) window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
  if (!response.ok)
    throw new Error(response.status === 409 ? 'This study or its activity changed. Refresh to continue.' : uncertain);
  const result = (await response.json()) as T;
  signal?.throwIfAborted();
  return result;
}

export function matchesStudy(study: StudySpecRevision, op: StudioOperation) {
  return op.studyId === study.study_id && op.revision === study.revision_num && /^[0-9a-f]{64}$/.test(op.operationId);
}

export async function startOperation(
  study: StudySpecRevision,
  command: StudioOperationRequest['command'],
  resumeFrom?: string,
  signal?: AbortSignal
) {
  const { operation } = await request<StudioOperationResponse>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/operations`,
    signal,
    { revision: study.revision_num, command, resumeFrom },
    command.kind === 'prepare'
  );
  if (!matchesStudy(study, operation) || operation.command !== command.kind) throw new Error(uncertain);
  return operation;
}

export async function cancelOperation(study: StudySpecRevision, op: StudioOperation) {
  if (!matchesStudy(study, op)) throw new Error(uncertain);
  return request<StudioOperationResponse>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/operations/${op.operationId}/cancel`,
    undefined,
    { revision: study.revision_num, version: op.version }
  );
}

export async function reviewTask(
  study: StudySpecRevision,
  op: StudioOperation,
  task: StudioTaskReference,
  signal: AbortSignal
) {
  if (!matchesStudy(study, op)) throw new Error(uncertain);
  const draft = await request<StudyTaskFilesProposal>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/operations/${op.operationId}/tasks/${encodeURIComponent(task.taskSlug)}`,
    signal
  );
  if (
    draft.studyId !== study.study_id ||
    draft.expectedRevision !== study.revision_num ||
    draft.taskSlug !== task.taskSlug ||
    !draft.files?.length
  )
    throw new Error(uncertain);
  return draft;
}

export function taskReceipts(study: StudySpecRevision, data: StudioExperienceResponse) {
  if (
    data.study.study_id !== study.study_id ||
    data.study.revision_num !== study.revision_num ||
    data.study.value_card_digest !== study.value_card_digest ||
    !data.operations.every((op) => matchesStudy(study, op))
  )
    throw new Error(uncertain);
  const prepared = new Map<string, { op: StudioOperation; ref: StudioTaskReference }>();
  const submitted = new Map<string, StudioProofReference>();
  for (const op of data.operations) {
    for (const ref of op.tasks) {
      if (op.command === 'prepare' && !prepared.has(ref.taskSlug)) prepared.set(ref.taskSlug, { op, ref });
      if (op.command === 'prove' && 'run' in ref && !submitted.has(ref.taskSlug)) submitted.set(ref.taskSlug, ref);
    }
  }
  return { prepared, submitted };
}

export async function proveBatch(study: StudySpecRevision, tasks: StudioTaskReference[], signal: AbortSignal) {
  // First reconcile any response lost during a previous submission. Never send
  // a second proof for an input with an unknown outcome.
  const data = await request<StudioExperienceResponse>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/experience`,
    signal
  );
  const { submitted } = taskReceipts(study, data);
  const remaining = tasks.filter((t) => !submitted.has(t.taskSlug));
  const previous = data.operations.find((op) => op.command === 'prove');
  if (remaining.length) {
    if (previous && ['running', 'reconcile'].includes(previous.status)) throw new Error(uncertain);
    const resume = previous && ['cancelled', 'failed'].includes(previous.status) ? previous.operationId : undefined;
    const op = await startOperation(study, { kind: 'prove', tasks: remaining }, resume, signal);
    if (op.status !== 'submitted') throw new Error(uncertain);
    for (const ref of op.tasks) if ('run' in ref) submitted.set(ref.taskSlug, ref);
  }
  return tasks.map((task) => {
    const proof = submitted.get(task.taskSlug);
    if (
      !proof ||
      proof.stagingId !== task.stagingId ||
      proof.taskChecksum !== task.taskChecksum ||
      !Number.isSafeInteger(proof.run) ||
      proof.run < 1 ||
      !/^proof-[a-f0-9]{20}-[a-f0-9]{32}$/.test(proof.proofId)
    )
      throw new Error(uncertain);
    return proof;
  });
}

// The draft Job consumes staged files. Derive the same lookup key from the
// pinned case checksums and staging IDs even when the original proof response was lost. This key grants no right to approve.
export async function suiteChangeId(study: StudySpecRevision, receipts: readonly StudioTaskReference[]) {
  const tasks = receipts
    .map((t) => [t.taskSlug, t.stagingId, t.taskChecksum])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      study.study_id,
      study.revision_num,
      study.value_card_digest,
      study.claims_matrix?.suite_name,
      tasks,
    ])
  );
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return (
    'chg-batch-' +
    Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 48)
  );
}

// This is invoked only by the explicit design approval. Reading availability
// on mount must never schedule work or recreate an installed benchmark.
export async function prepareMissingTests(study: StudySpecRevision) {
  const rows = study.claims_matrix?.rows;
  if (!rows?.length || !study.claims_matrix?.suite_name) return;
  const installed = await request<BenchmarkSuitesResponse>('/api/cc/benchmarks/suites');
  if (
    installed.problem ||
    installed.proofQueryError ||
    !Array.isArray(installed.suites) ||
    !Array.isArray(installed.customTasks)
  )
    throw new Error(uncertain);
  const suite = installed.suites.find((s) => s.suitePath === study.claims_matrix?.suite_name);
  const existing = new Set<string>();
  if (suite) {
    if (!suite.isEditable || suite.unprovenTasks.length) return;
    for (const path of suite.tasks) {
      const t = installed.customTasks.find((t) => t.taskRelPath === path);
      if (
        !t ||
        !rows.some((r) => r.task_slug === t.taskSlug) ||
        existing.has(t.taskSlug) ||
        !t.taskChecksum ||
        t.proofStatus !== 'proven' ||
        !t.oraclePassed ||
        !t.nopFailed
      )
        return;
      existing.add(t.taskSlug);
    }
  }
  const remaining = rows.filter((r) => !existing.has(r.task_slug));
  if (
    !remaining.length ||
    remaining.length > 25 ||
    remaining.some((r) => r.origin !== 'uploaded' || r.proof_status || !studyTaskDraftMetrics(r, study.metrics))
  )
    return;
  return startOperation(
    study,
    existing.size ? { kind: 'prepare', taskSlugs: remaining.map((r) => r.task_slug) } : { kind: 'prepare' }
  );
}
