import { AUTH_FAILURE_EVENT } from './kit';
import { resolveEvalsHubView } from './navigation';
import { createVisibilityAwareScheduler } from './poll-visibility';
import type { StudyTaskFilesProposal } from '../../../shared/assistant-types';
import type { BenchmarkSuitesResponse } from '../../../shared/benchmark-types';
import { sameStudioProof, sameStudioTask } from '../../../shared/studio-operations';
import { installedStudyTasks, studioDestinationConflict } from '../../../shared/installed-study';
export { installedStudyTasks };
import { studyTaskDraftMetrics, type StudySpecRevision } from '../../../shared/study-types';
import type {
  StudioDraftPreview,
  StudioExperienceResponse,
  StudioOperation,
  StudioOperationRequest,
  StudioOperationResponse,
  StudioProofReference,
  StudioTaskReference,
} from '../../../shared/studio-operations';

export const studioApi = (study: StudySpecRevision) => '/api/cc/studies/' + encodeURIComponent(study.study_id);
const uncertain = 'I couldn’t confirm the request. Check saved activity before continuing.';
export class IncompatibleTestError extends Error {
  readonly reason?: 'unobservable';

  constructor(reason?: 'unobservable') {
    super();
    this.reason = reason;
  }
}
export class CorrectionInputError extends Error {}
export class StudioDestinationConflictError extends Error {}

async function request<T>(
  url: string,
  signal?: AbortSignal,
  body?: object,
  background?: 'prepare' | 'prove'
): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    signal,
    ...(body
      ? {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CAP-Request': '1',
            ...(background && { Prefer: 'respond-async' }),
            ...(background === 'prepare' && { 'X-CAP-Checkpoint': '1' }),
          },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (response.status === 401 || response.status === 403) window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
  if (!body && response.status === 422 && url.includes('/saved-tests/')) {
    const detail = (await response.json().catch(() => null)) as { reason?: unknown } | null;
    throw new IncompatibleTestError(detail?.reason === 'unobservable' ? detail.reason : undefined);
  }
  if (body && [400, 422].includes(response.status) && url.endsWith('/corrections'))
    throw new CorrectionInputError(
      'The copy was not saved. Check the example files for unsupported edits or sensitive data.'
    );
  if (body && response.status === 409 && url.endsWith('/operations')) {
    const detail = (await response.json().catch(() => null)) as { code?: unknown } | null;
    if (detail?.code === 'STUDIO_DESTINATION_CONFLICT') throw new StudioDestinationConflictError();
  }
  if (!response.ok)
    throw new Error(response.status === 409 ? 'This study or its activity changed. Refresh to continue.' : uncertain);
  const result = (await response.json()) as T;
  signal?.throwIfAborted();
  return result;
}

export function matchesStudy(study: StudySpecRevision, op: StudioOperation) {
  return op.studyId === study.study_id && op.revision === study.revision_num && /^[0-9a-f]{64}$/.test(op.operationId);
}

// Only the browser checkpoint protocol needs a page-local continuation.
// A server batch, GET, replay or reload cannot grant one.
export type AcceptedOperation = StudioOperation & {
  selection?: { names: string[]; reuse: StudioTaskReference[] };
};

export const backgroundPreparationMinutes = 30;

/** Called only from the signed-in user's explicit Prepare or Resume click. */
export function startBackgroundPreparation(
  study: StudySpecRevision,
  taskSlugs: string[],
  previous: StudioOperation | undefined,
  retryTaskSlugs: string[]
) {
  if (
    !study.value_card_digest ||
    !taskSlugs.length ||
    (previous && (!matchesStudy(study, previous) || previous.command !== 'prepare' || previous.status === 'running'))
  )
    throw new Error(uncertain);
  return startOperation(
    study,
    {
      kind: 'prepare',
      taskSlugs,
      batch: {
        criteriaDigest: study.value_card_digest,
        maxDrafts: taskSlugs.length,
        maxRepairs: taskSlugs.length,
        expiresAt: new Date(Date.now() + backgroundPreparationMinutes * 60_000).toISOString(),
        acceptUnknownCost: true,
        continueAfterDisconnect: true,
        ...(previous && { resumeVersion: previous.version }),
        ...(retryTaskSlugs.length && { retryTaskSlugs }),
      },
    },
    previous?.operationId
  );
}

export async function startOperation(
  study: StudySpecRevision,
  command: StudioOperationRequest['command'],
  resumeFrom?: string,
  signal?: AbortSignal
): Promise<AcceptedOperation> {
  const { operation, replayed } = await request<StudioOperationResponse>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/operations`,
    signal,
    { revision: study.revision_num, command, resumeFrom, ...(command.kind === 'prepare' && { checkpoint: 1 }) },
    command.kind
  );
  if (!matchesStudy(study, operation) || operation.command !== command.kind) throw new Error(uncertain);
  if (
    command.kind === 'prepare' &&
    command.replaceUnobservable &&
    (operation.replacingUnobservable !== command.replaceUnobservable.taskSlug || operation.operationId === resumeFrom)
  )
    throw new Error(uncertain);
  const selection =
    replayed === false &&
    command.kind === 'prepare' &&
    !command.batch &&
    !operation.batch &&
    !command.refreshTaskNames &&
    !command.replaceUnobservable
      ? {
          names: command.taskSlugs ?? study.claims_matrix?.rows.map((r) => r.task_slug) ?? [],
          reuse: command.reuse ?? [],
        }
      : undefined;
  return { ...operation, selection };
}

export function nextApprovedCases(
  study: StudySpecRevision,
  accepted: AcceptedOperation | null,
  data: StudioExperienceResponse
): string[] | undefined {
  const op = data.operations[0];
  const selection = accepted?.selection;
  if (
    !accepted ||
    !selection ||
    accepted.batch ||
    !matchesStudy(study, accepted) ||
    !op ||
    op.batch ||
    op.operationId !== accepted.operationId ||
    op.version < accepted.version ||
    op.command !== 'prepare' ||
    op.status !== 'paused' ||
    data.operations.some((x) => x.status === 'running' || x.command === 'prove') ||
    op.failures?.length ||
    data.refreshTaskNames ||
    !op.remainingTaskSlugs?.length
  )
    return;
  const { names, reuse } = selection;
  const saved = new Set(op.tasks.map((r) => r.taskSlug));
  const rest = names.filter((s) => !saved.has(s)).sort();
  const wanted = new Set(reuse.length ? reuse.map((r) => r.taskSlug) : [[...names].sort()[0]]);
  if (
    !rest.length ||
    saved.size !== wanted.size ||
    saved.size !== op.tasks.length ||
    new Set(names).size !== names.length ||
    op.tasks.some(
      (r) =>
        'run' in r ||
        !wanted.has(r.taskSlug) ||
        !/^stg-[0-9a-f]{24}$/.test(r.stagingId) ||
        !/^[0-9a-f]{64}$/.test(r.taskChecksum)
    ) ||
    reuse.some(
      (ref) =>
        !op.tasks.some(
          (r) => r.taskSlug === ref.taskSlug && r.stagingId === ref.stagingId && r.taskChecksum === ref.taskChecksum
        )
    ) ||
    rest.length !== op.remainingTaskSlugs.length ||
    rest.some((s, i) => s !== op.remainingTaskSlugs?.[i]) ||
    data.operations.some((o) => o.tasks.some((r) => rest.includes(r.taskSlug)))
  )
    return;
  return rest;
}

export async function previewSavedTest(
  study: StudySpecRevision,
  hint: Pick<StudioTaskReference, 'taskSlug' | 'stagingId'>,
  signal: AbortSignal
) {
  const { taskSlug, stagingId } = hint;
  if (!study.claims_matrix?.rows.some((r) => r.task_slug === taskSlug) || !/^stg-[0-9a-f]{24}$/.test(stagingId))
    throw new Error(uncertain);
  const preview = await request<StudioDraftPreview>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/saved-tests/${encodeURIComponent(taskSlug)}/${encodeURIComponent(stagingId)}`,
    signal
  );
  if (
    preview.studyId !== study.study_id ||
    preview.revision !== study.revision_num ||
    preview.taskSlug !== taskSlug ||
    preview.stagingId !== stagingId ||
    !/^[0-9a-f]{64}$/.test(preview.taskChecksum) ||
    typeof preview.instruction !== 'string' ||
    !preview.instruction ||
    !Array.isArray(preview.files) ||
    !preview.files.length ||
    !preview.files.every((f) => typeof f.path === 'string' && typeof f.content === 'string') ||
    !preview.files.some((f) => f.path === 'instruction.md' && f.content === preview.instruction)
  )
    throw new Error(uncertain);
  return preview;
}

/** Create only the reviewed, versioned copy. This request cannot run a draft or proof. */
export async function saveReplacement(
  study: StudySpecRevision,
  preview: StudioDraftPreview,
  signal: AbortSignal
): Promise<StudioTaskReference> {
  const { studyId, revision, taskSlug, stagingId, taskChecksum, replacement } = preview;
  if (
    !replacement ||
    studyId !== study.study_id ||
    revision !== study.revision_num ||
    !study.claims_matrix?.rows.some((r) => r.task_slug === taskSlug) ||
    !/^stg-[a-f0-9]{24}$/.test(stagingId) ||
    !/^[0-9a-f]{64}$/.test(taskChecksum) ||
    !/^[0-9a-f]{64}$/.test(replacement.proposedChecksum) ||
    taskChecksum === replacement.proposedChecksum
  )
    throw new Error(uncertain);
  const reply = await request<StudioTaskReference & { studyId: string; revision: number }>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/saved-tests/${encodeURIComponent(taskSlug)}/${encodeURIComponent(stagingId)}/copy`,
    signal,
    { revision, taskChecksum, proposedChecksum: replacement.proposedChecksum }
  );
  if (
    reply.taskSlug !== taskSlug ||
    reply.revision !== revision ||
    reply.studyId !== studyId ||
    reply.taskChecksum !== replacement.proposedChecksum ||
    !/^stg-[a-f0-9]{24}$/.test(reply.stagingId) ||
    reply.stagingId === stagingId
  )
    throw new Error(uncertain);
  return { taskSlug, stagingId: reply.stagingId, taskChecksum: reply.taskChecksum };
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
  const draft = await request<StudyTaskFilesProposal & { unobservable?: true; canRedraft?: boolean }>(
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
  for (const [slug, { op, ref }] of prepared) {
    if (!op.corrects) continue;
    const prior = op.corrects;
    const proof = submitted.get(slug);
    if (
      op.tasks.length !== 1 ||
      prior.taskSlug !== slug ||
      op.status !== 'ready' ||
      ref.stagingId === prior.stagingId ||
      ref.taskChecksum === prior.taskChecksum ||
      !data.operations.some(
        (o) => o.command === 'prove' && o.tasks.some((t) => 'run' in t && sameStudioProof(t, prior))
      )
    )
      throw new Error(uncertain);
    // Keep the historical run in Activity. Only this exact replacement can
    // retire that receipt. An unrelated mismatch must never enable another Job.
    if (proof && sameStudioProof(proof, prior)) submitted.delete(slug);
    else if (!proof || !sameStudioTask(proof, ref)) throw new Error(uncertain);
  }
  return { prepared, submitted };
}

export async function saveCaseCorrection(
  study: StudySpecRevision,
  proof: StudioProofReference,
  edits: StudyTaskFilesProposal['files'] | { proposedChecksum: string },
  signal: AbortSignal
) {
  const { operation } = await request<StudioOperationResponse>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/corrections`,
    signal,
    {
      revision: study.revision_num,
      proof,
      ...(Array.isArray(edits) ? { edits } : { proposedChecksum: edits.proposedChecksum }),
    }
  );
  const [copy] = operation.tasks;
  if (
    !matchesStudy(study, operation) ||
    operation.command !== 'prepare' ||
    operation.status !== 'ready' ||
    !operation.corrects ||
    !sameStudioProof(operation.corrects, proof) ||
    operation.tasks.length !== 1 ||
    'run' in copy ||
    copy.taskSlug !== proof.taskSlug ||
    copy.stagingId === proof.stagingId ||
    copy.taskChecksum === proof.taskChecksum ||
    (!Array.isArray(edits) && copy.taskChecksum !== edits.proposedChecksum) ||
    !/^stg-[a-f0-9]{24}$/.test(copy.stagingId) ||
    !/^[a-f0-9]{64}$/.test(copy.taskChecksum)
  )
    throw new Error(uncertain);
  return operation;
}

const dispatchPollMs = 3500;
const maxUnchangedReads = 260;
// Dispatch continues on the server. Allow the warehouse's five-minute idle
// window to elapse between background reads without waiting for focus forever.
export const backgroundPollMs = 6 * 60_000;

export async function waitForRun(signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve) => {
    const scheduler = createVisibilityAwareScheduler(() => {
      // Switching Evals views leaves Studio mounted. Check the URL locally
      // so returning to Studio doesn't have to wait for the background timer.
      const search = typeof window === 'undefined' ? '' : window.location?.search;
      if (resolveEvalsHubView(new URLSearchParams(search)) === 'studio') finish();
      else scheduler.schedule(dispatchPollMs);
    });
    const background = setTimeout(finish, backgroundPollMs);
    function finish() {
      scheduler.stop();
      clearTimeout(background);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
    scheduler.schedule(dispatchPollMs);
  });
  signal.throwIfAborted();
}

// Stop waiting even if a transport or a partially delivered response ignores abort.
// Only the read gets a deadline. Never abort the caller or retry a submission.
export async function withStudioReadDeadline<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>) {
  signal.throwIfAborted();
  const deadline = new AbortController();
  const readSignal = AbortSignal.any([signal, deadline.signal]);
  const timeout = setTimeout(() => deadline.abort(new Error(uncertain)), 120_000);
  let stop!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => {
      const cause: unknown = readSignal.reason;
      reject(cause instanceof Error ? cause : new Error(uncertain));
    };
    readSignal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([read(readSignal), interrupted]);
  } finally {
    clearTimeout(timeout);
    readSignal.removeEventListener('abort', stop);
  }
}

function dispatchSnapshot(study: StudySpecRevision, signal: AbortSignal) {
  const path = `/api/cc/studies/${encodeURIComponent(study.study_id)}/experience`;
  return withStudioReadDeadline(signal, (readSignal) => request<StudioExperienceResponse>(path, readSignal));
}

// A correction has a new package identity. It can be reviewed separately
// even while the original selection still has untouched cases. Never infer
// that an unsubmitted package was part of the interrupted request.
export function proofSelection(
  data: StudioExperienceResponse,
  { prepared, submitted }: ReturnType<typeof taskReceipts>,
  tasks: readonly StudioTaskReference[]
) {
  const previous = data.operations.find((op) => op.command === 'prove');
  const waiting = new Set<string>();
  for (const op of data.operations) {
    const event = op.latestEvent;
    if (op.command !== 'prove' || !['cancelled', 'reconcile'].includes(op.status) || event?.category !== 'uncertain')
      continue;
    const current = event.taskSlug && prepared.get(event.taskSlug);
    if (
      !current ||
      event.operationId !== op.operationId ||
      event.version !== op.version ||
      current.ref.stagingId !== event.stagingId ||
      current.ref.taskChecksum !== event.taskChecksum
    )
      throw new Error(uncertain);
    // The Jobs lookup can recover the receipt without rewriting the event.
    if (!submitted.has(current.ref.taskSlug)) waiting.add(current.ref.taskSlug);
  }
  const outstanding = data.resumableProofs === undefined ? [] : data.resumableProofs;
  if (!Array.isArray(outstanding)) throw new Error(uncertain);
  const resumable = new Set<string>();
  for (const ref of outstanding) {
    if (!ref || typeof ref !== 'object') throw new Error(uncertain);
    const current = prepared.get(ref.taskSlug);
    if (
      !previous ||
      !current ||
      !/^stg-[0-9a-f]{24}$/.test(ref.stagingId) ||
      !/^[0-9a-f]{64}$/.test(ref.taskChecksum) ||
      !sameStudioTask(current.ref, ref) ||
      Object.keys(ref).length !== 3 ||
      submitted.has(ref.taskSlug) ||
      waiting.has(ref.taskSlug) ||
      resumable.has(ref.taskSlug)
    )
      throw new Error(uncertain);
    resumable.add(ref.taskSlug);
  }
  const pending = tasks.filter((t) => !submitted.has(t.taskSlug));
  const eligible = pending.filter((t) => !waiting.has(t.taskSlug));
  const corrected = eligible.filter((t) => prepared.get(t.taskSlug)?.op.corrects);
  const selected = corrected.length ? corrected : eligible.filter((t) => !resumable.size || resumable.has(t.taskSlug));
  const deferred = pending.filter((t) => !selected.includes(t));
  if (deferred.length && !selected.length && eligible.length) throw new Error(uncertain);
  // Even a cancelled operation may already have all its receipts. A new
  // package is independent unless it corrects an open interrupted selection.
  const continuing =
    selected.some((t) => resumable.has(t.taskSlug)) ||
    (resumable.size > 0 && corrected.length > 0 && (previous?.status === 'failed' || previous?.status === 'cancelled'));
  const resumeFrom = continuing ? previous?.operationId : undefined;
  return { selected, deferred, waiting, resumeFrom, previous };
}

// The suite validates the entire benchmark, including the cases held for a
// separate click. Pin the displayed group through that preflight. Never send
// this client-only field to the operations API.
export type ReviewedProofTask = StudioTaskReference & {
  proofReview?: { selected: boolean; previous?: string; onAccepted: (op: StudioOperation) => void };
};

export async function proveBatch(
  study: StudySpecRevision,
  tasks: ReviewedProofTask[],
  signal: AbortSignal,
  onProgress?: (count: number) => void,
  onDispatch?: (operation: StudioOperation) => void
) {
  // First reconcile any response lost during a previous submission. Never send
  // a second proof for an input with an unknown outcome.
  const data = await dispatchSnapshot(study, signal);
  const { submitted, prepared } = taskReceipts(study, data);
  if (
    new Set(tasks.map((t) => t.taskSlug)).size !== tasks.length ||
    tasks.some((t) => {
      const current = prepared.get(t.taskSlug);
      const proof = submitted.get(t.taskSlug);
      return (current && !sameStudioTask(current.ref, t)) || (proof && !sameStudioTask(proof, t));
    })
  )
    throw new Error(uncertain);
  const { selected: remaining, deferred, resumeFrom, previous } = proofSelection(data, { submitted, prepared }, tasks);
  if (deferred.length && !remaining.length) throw new Error(uncertain);
  for (const task of tasks) {
    if (
      task.proofReview &&
      (task.proofReview.previous !== previous?.operationId ||
        task.proofReview.selected !== remaining.includes(task) ||
        !prepared.has(task.taskSlug))
    )
      throw new Error(uncertain);
  }
  if (remaining.length) {
    if (
      data.operations.some((op) => op.status === 'running') ||
      (previous && !['failed', 'cancelled', 'submitted'].includes(previous.status))
    )
      throw new Error(uncertain);
    signal.throwIfAborted();
    const inputs = remaining.map(({ taskSlug, stagingId, taskChecksum }) => ({ taskSlug, stagingId, taskChecksum }));
    let op = await startOperation(study, { kind: 'prove', tasks: inputs }, resumeFrom, signal);
    // Pin the accepted claim before the first fallible observation.
    onDispatch?.(op);
    // For a split selection, Studio takes over observation by operation ID.
    // A stale read cannot reopen the original group or authorize the next one.
    if (deferred.length) tasks[0].proofReview?.onAccepted(op);
    // The ordered dispatch can exceed a browser request timeout. Observe the
    // same claim until it finishes. No poll or refresh submits another Job.
    let staleReads = 0;
    let lastProgress = Date.now();
    const deadline = lastProgress + 2 * 60 * 60_000;
    while (op.status === 'running') {
      onProgress?.(op.tasks.length);
      await waitForRun(signal);
      const snapshot = await dispatchSnapshot(study, signal);
      taskReceipts(study, snapshot);
      const observed = snapshot.operations.find((o) => o.operationId === op.operationId);
      if (observed && (observed.command !== 'prove' || !Number.isSafeInteger(observed.version)))
        throw new Error(uncertain);
      const stale = !observed || observed.version < op.version;
      if (observed && !stale) {
        onDispatch?.(observed);
        // Reconciliation can attach the missing receipts without a version bump.
        // A terminal snapshot still has to pass the exact checks below.
        if (observed.status !== 'running') {
          op = observed;
          break;
        }
      }
      if (observed && observed.version > op.version) {
        lastProgress = Date.now();
        staleReads = 0;
      } else {
        // Slower background polling must not extend the 15-minute lease by hours.
        const stalled = Date.now() - lastProgress >= (maxUnchangedReads + 1) * dispatchPollMs;
        if (stalled || ++staleReads > (stale ? 15 : maxUnchangedReads)) throw new Error(uncertain);
      }
      if (observed && !stale) op = observed;
      if (op.status === 'running' && Date.now() >= deadline) throw new Error(uncertain);
    }
    if (op.status !== 'submitted') throw new Error(uncertain);
    for (const ref of op.tasks) if ('run' in ref) submitted.set(ref.taskSlug, ref);
  }
  return tasks
    .filter((task) => !deferred.includes(task))
    .map((task) => {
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

// Only the selected suite has strict proof checks. Keep the other entries
// for collision detection and reject a server that ignored the selector.
export async function readStudioInventory(name: string, read: (url: string) => Promise<BenchmarkSuitesResponse>) {
  const data = await read('/api/cc/benchmarks/suites?studioInventory=' + encodeURIComponent(name));
  if (data?.studioInventory !== name)
    throw new Error('Could not verify the installed benchmark for this study. Refresh and try again.');
  return data;
}

// This is invoked only by the explicit design approval. Reading availability
// on mount must never schedule work or recreate an installed benchmark.
export async function prepareMissingTests(study: StudySpecRevision, signal?: AbortSignal) {
  const rows = study.claims_matrix?.rows;
  if (!rows?.length || !study.claims_matrix?.suite_name) return;
  const name = /^envs\/[a-z][a-z0-9-]{0,31}\/suites\/([a-z0-9][a-z0-9_-]{0,63})\.yaml$/.exec(
    study.claims_matrix.suite_name
  )?.[1];
  if (!name) throw new Error(uncertain);
  const data = await readStudioInventory(name, (url) => request(url, signal));
  const check = installedStudyTasks(study, data);
  if (check.state === 'unavailable') throw new Error(uncertain);
  if (check.state !== 'partial' && check.state !== 'missing') return;
  if (studioDestinationConflict(study, data)) throw new StudioDestinationConflictError();
  const existing = check.installed;
  const remaining = rows.filter((r) => !existing.has(r.task_slug));
  if (
    !remaining.length ||
    remaining.length > 25 ||
    remaining.some((r) => r.origin !== 'uploaded' || r.proof_status || !studyTaskDraftMetrics(r, study.metrics))
  )
    return;
  // Check the caller's staged work before the first charge. A prior draft is
  // never accepted on the user's behalf, even with matching task names.
  const experience = await request<StudioExperienceResponse>(studioApi(study) + '/experience', signal);
  taskReceipts(study, experience);
  if (
    experience.operations.length ||
    experience.draftDiscovery !== 'complete' ||
    experience.savedDraftsUnavailable ||
    experience.savedDrafts?.some((ref) => remaining.some((r) => r.task_slug === ref.taskSlug))
  )
    return;
  return startOperation(
    study,
    existing.size ? { kind: 'prepare', taskSlugs: remaining.map((r) => r.task_slug) } : { kind: 'prepare' },
    undefined,
    signal
  );
}
