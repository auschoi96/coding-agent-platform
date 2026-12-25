// The inbox is writable by workspace approvers. These are restart hints, never
// authorization, task contents, proof results, or evidence that a Job finished.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_BATCH_IMPORT_TASKS } from '../shared/benchmark-types';
import {
  canResumeStudioDraft,
  sameStudioProof,
  sameStudioTask,
  studioFailureCategories,
} from '../shared/studio-operations';
import type {
  StudioFailureCategory,
  StudioOperation,
  StudioOperationCommand,
  StudioOperationEvent,
  StudioOperationProgress,
  StudioProofReference,
  StudioTaskReference,
} from '../shared/studio-operations';
import { canonicalJsonStringify, STUDY_TASK_SLUG_RE, type StudySpecRevision } from '../shared/study-types';
import type { TaskVolumeReader } from './benchmarks';
import { SHA256_RE, STAGING_ID_RE } from './input-edits';
import { MAX_STAGED_TASKS_PER_USER } from './tasks-staging';

// One create-only file per transition, numbered across *all* commands on one
// revision so even different subsets cannot acquire the same idle slot.
// A bounded snapshot includes older events to make polling one LIST + one GET.
const MAX_EVENTS = 256;
const MAX_REVISIONS = 256;
const MAX_BYTES = 192 * 1024;
const LEASE_MS = 15 * 60 * 1000;
const MAX_BATCH_MS = 60 * 60 * 1000;
const id = z.string().regex(SHA256_RE);
const slug = z.string().regex(STUDY_TASK_SLUG_RE);
const task = z.strictObject({ taskSlug: slug, stagingId: z.string().regex(STAGING_ID_RE), taskChecksum: id });
export const proofReference = task.extend({
  run: z.int().positive(),
  proofId: z.string().regex(/^proof-[a-f0-9]{20}-[a-f0-9]{32}$/),
});
const selection = z.array(slug).min(1).max(MAX_STAGED_TASKS_PER_USER);
// A reviewed batch must fit in a single governed benchmark import.
const batchApproval = z.strictObject({
  criteriaDigest: id,
  maxDrafts: z.int().positive().max(MAX_BATCH_IMPORT_TASKS),
  maxRepairs: z.int().nonnegative().max(MAX_BATCH_IMPORT_TASKS),
  expiresAt: z.iso.datetime().max(32),
  acceptUnknownCost: z.literal(true),
  continueAfterDisconnect: z.literal(true),
  resumeVersion: z.int().positive().max(MAX_EVENTS).optional(),
  retryTaskSlugs: selection.optional(),
});
const commands = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('prepare'),
    taskSlugs: selection.optional(),
    batch: batchApproval.optional(),
    refreshTaskNames: z.literal(true).optional(),
    reuse: z.array(task).min(1).max(MAX_STAGED_TASKS_PER_USER).optional(),
    replaceUnconfirmed: z.literal(true).optional(),
    replaceUnobservable: task.optional(),
  }),
  z.strictObject({ kind: z.literal('prove'), tasks: z.array(task).min(1).max(MAX_STAGED_TASKS_PER_USER) }),
]);
function validBatchSelection(command: StudioOperationCommand, resumeFrom: string | undefined, checkpoint: boolean) {
  if (command.kind !== 'prepare' || !command.batch) return true;
  const { taskSlugs, batch } = command;
  const retries = batch.retryTaskSlugs ?? [];
  return (
    checkpoint &&
    !command.refreshTaskNames &&
    !command.reuse &&
    !command.replaceUnconfirmed &&
    !command.replaceUnobservable &&
    taskSlugs?.length === batch.maxDrafts &&
    new Set(taskSlugs).size === taskSlugs.length &&
    batch.maxRepairs <= batch.maxDrafts &&
    !!resumeFrom === !!batch.resumeVersion &&
    (!!resumeFrom || !retries.length) &&
    retries.length === new Set(retries).size &&
    retries.every((name) => taskSlugs.includes(name))
  );
}
export const operationRequest = z
  .strictObject({
    revision: z.int().positive(),
    command: commands,
    checkpoint: z.literal(1).optional(),
    resumeFrom: id.optional(),
  })
  .refine((r) => validBatchSelection(r.command, r.resumeFrom, r.checkpoint === 1));
const progress = z.union([
  z.strictObject({ phase: z.enum(['preparing', 'repairing', 'proving']), taskSlug: slug }),
  task.extend({ phase: z.literal('staging') }),
  z.strictObject({ phase: z.literal('failed'), taskSlug: slug, category: z.enum(studioFailureCategories).optional() }),
  task.extend({ phase: z.literal('ready') }),
  proofReference.extend({ phase: z.literal('submitted') }),
]);
const transition = z.union([
  progress,
  proofReference.extend({ phase: z.literal('submitted'), recovered: z.literal(true) }),
  z.strictObject({ phase: z.enum(['accepted', 'paused', 'ready', 'submitted', 'failed', 'cancelled', 'reconcile']) }),
]);
const record = z.strictObject({
  operationId: id,
  command: commands,
  // Internal only. The general operations request cannot assert a failed proof.
  corrects: proofReference.optional(),
  checkpoint: z.literal(true).optional(),
  resumeFrom: id.optional(),
  log: z
    .array(z.strictObject({ at: z.iso.datetime(), change: transition }))
    .min(1)
    .max(MAX_EVENTS),
});
const snapshot = z.strictObject({ scope: id, records: z.array(record).max(MAX_EVENTS) });
type Entry = z.infer<typeof record>;
type Change = z.infer<typeof transition>;
export type JournalStore = Pick<TaskVolumeReader, 'listDir' | 'getFile'> & {
  create: (path: string, bytes: Buffer) => Promise<void>;
};
export class JournalError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export const digest = (value: unknown) => createHash('sha256').update(canonicalJsonStringify(value)).digest('hex');
export const slugsOf = (command: StudioOperationCommand) =>
  command.kind === 'prepare' ? (command.taskSlugs ?? []) : command.tasks.map((t) => t.taskSlug);
const count = (records: Entry[]) => records.reduce((n, r) => n + r.log.length, 0);
const filename = (n: number) => String(n).padStart(4, '0') + '.json';
const unavailable = () =>
  new JournalError(503, 'Could not verify saved study activity. Check the existing work before continuing.');
const batchOf = (command: StudioOperationCommand) => (command.kind === 'prepare' ? command.batch : undefined);
function withinWindow(expiresAt: string, now: number) {
  const remaining = Date.parse(expiresAt) - now;
  return remaining > 0 && remaining <= MAX_BATCH_MS;
}
function leaseEnd(entry: Entry) {
  const lease = Date.parse(entry.log[entry.log.length - 1].at) + LEASE_MS;
  const batch = batchOf(entry.command);
  return batch ? Math.min(lease, Date.parse(batch.expiresAt)) : lease;
}
const expired = (entry: Entry, now: number) => leaseEnd(entry) <= now;

function taskRef({ taskSlug, stagingId, taskChecksum }: StudioTaskReference): StudioTaskReference {
  return { taskSlug, stagingId, taskChecksum };
}

function replacementOf(command: StudioOperationCommand) {
  return command.kind === 'prepare' ? command.replaceUnobservable : undefined;
}

// A reviewed, saved case may have needed a repair of its own. A fresh
// replacement has its own single repair, bound to that exact prior upload.
const repairKey = (command: StudioOperationCommand, slug: string) =>
  slug + ':' + (replacementOf(command)?.stagingId ?? '');

function eventAt(entry: Entry, index: number): StudioOperationEvent {
  const { at, change } = entry.log[index];
  const prior = entry.log[index - 1]?.change;
  // A stop can win between proof intent and receipt. Preserve the exact
  // package on the stop event so it can't be mistaken for fresh work. A
  // later receipt supersedes this hint. Never change the persisted history.
  const inFlight =
    entry.command.kind === 'prove' &&
    (change.phase === 'cancelled' || change.phase === 'reconcile') &&
    prior?.phase === 'proving'
      ? entry.command.tasks.find((t) => t.taskSlug === prior.taskSlug)
      : undefined;
  return {
    operationId: entry.operationId,
    version: index + 1,
    at,
    ...change,
    ...(inFlight && { ...taskRef(inFlight), category: 'uncertain' }),
  };
}

export function eventsOf(entry: Entry): StudioOperationEvent[] {
  return entry.log.map((_, i) => eventAt(entry, i));
}

function summarize(entry: Entry, study: StudySpecRevision, now: number): StudioOperation {
  const { log } = entry;
  const latest = log[log.length - 1];
  const batch = batchOf(entry.command);
  // Reuse is an explicit, prevalidated, create-only attachment. The claim itself
  // records all references together. No model or proof runs during attachment.
  const reuse = entry.command.kind === 'prepare' ? entry.command.reuse : undefined;
  const tasks: StudioOperation['tasks'] = [...(reuse ?? [])];
  const failures: NonNullable<StudioOperation['failures']> = [];
  const repaired = new Set<string>();
  let pendingDraft: string | undefined;
  const pendingRuns: number[] = [];
  let status: StudioOperation['status'] = 'running';
  for (const { change } of log) {
    if (!('taskSlug' in change)) {
      if (change.phase !== 'accepted') status = change.phase;
    } else if (change.phase === 'preparing' || change.phase === 'repairing') {
      pendingDraft = change.taskSlug;
      if (change.phase === 'repairing') repaired.add(change.taskSlug);
    } else if (change.phase === 'failed' && entry.command.kind === 'prepare') {
      // Keep the original cause in the event log, including for older snapshots.
      // Once repair was checkpointed, even a refusal cannot start another draft.
      const { taskSlug, category = 'uncertain' } = change;
      // A recorded failure while awaiting a read-only draft precedes file
      // staging. Older workers recorded a model timeout as "uncertain".
      // A batch logs every staging intent separately, even when the process
      // dies before closing the operation. Only a fresh retry decision can
      // repeat a possibly charged turn. Never retry a repair or upload here.
      const hasUpload = log.some((e) => e.change.phase === 'staging' && e.change.taskSlug === taskSlug);
      const interrupted =
        pendingDraft === taskSlug &&
        change.category === 'uncertain' &&
        !repaired.has(taskSlug) &&
        (batch ? !hasUpload : latest.change.phase === 'reconcile' && log[log.length - 2]?.change === change) &&
        !tasks.some((task) => task.taskSlug === taskSlug);
      // Validation before the first staging call has no side effects beyond
      // drafting. Allow a fresh proposal from the locked brief on explicit
      // resume, including older workers' fixed "validation" failure codes.
      // Never replay rejected content, a repair, or an uncertain upload.
      let failure = category;
      if (entry.checkpoint && category === 'staging' && !hasUpload)
        failure = repaired.has(taskSlug) ? 'repair_exhausted' : 'draft_interrupted';
      else if (interrupted) failure = 'draft_interrupted';
      else if (repaired.has(taskSlug) && canResumeStudioDraft(category)) failure = 'repair_exhausted';
      else if (category === 'validation' && pendingDraft === taskSlug && !repaired.has(taskSlug))
        failure = 'draft_invalid';
      failures.push({ taskSlug, category: failure });
      pendingDraft = undefined;
    } else if (change.phase === 'ready') {
      pendingDraft = undefined;
      tasks.push(taskRef(change));
    } else if (change.phase === 'submitted') {
      tasks.push({ ...taskRef(change), run: change.run, proofId: change.proofId });
      pendingRuns.push(change.run);
    }
  }
  const remaining = () => slugsOf(entry.command).filter((slug) => !tasks.some((t) => t.taskSlug === slug));
  if (reuse) status = remaining().length ? 'paused' : 'ready';
  if ('recovered' in latest.change && status !== 'cancelled') status = remaining().length ? 'failed' : 'submitted';
  if (status === 'running' && expired(entry, now)) status = 'reconcile';
  if (pendingDraft && status !== 'running') {
    // Only the checkpoint protocol guarantees that a separate create-only
    // staging transition MUST win before the first upload. Old workers did
    // not make that guarantee. Never replay a repair or a possible dispatch.
    const beforeUpload =
      entry.checkpoint &&
      (status === 'reconcile' || status === 'cancelled') &&
      !repaired.has(pendingDraft) &&
      [...log].reverse().find(({ change }) => 'taskSlug' in change)?.change.phase === 'preparing';
    failures.push({ taskSlug: pendingDraft, category: beforeUpload ? 'draft_interrupted' : 'uncertain' });
  }
  const replacing = replacementOf(entry.command);
  const retryReplacement =
    replacing &&
    (status === 'failed' || status === 'cancelled' || status === 'reconcile') &&
    !tasks.length &&
    !repaired.size &&
    !log.some(({ change }) => change.phase === 'staging') &&
    failures.every(({ category }) => canResumeStudioDraft(category));
  return {
    operationId: entry.operationId,
    studyId: study.study_id,
    revision: study.revision_num,
    command: entry.command.kind,
    status,
    version: log.length,
    leaseExpiresAt: status === 'running' ? new Date(leaseEnd(entry)).toISOString() : null,
    startedAt: log[0].at,
    updatedAt: latest.at,
    tasks,
    ...(entry.corrects && { corrects: entry.corrects }),
    ...(failures.length ? { failures } : {}),
    pendingRuns,
    ...(batch && {
      batch: {
        ...batch,
        taskSlugs: slugsOf(entry.command),
        draftIntents: log.filter(({ change }) => change.phase === 'preparing').length,
        repairIntents: repaired.size,
      },
    }),
    ...((status === 'paused' || batch) && { remainingTaskSlugs: remaining() }),
    ...(entry.command.kind === 'prepare' &&
      entry.command.replaceUnconfirmed && { replacedDraft: slugsOf(entry.command)[0] }),
    ...(replacing && { replacingUnobservable: replacing.taskSlug }),
    ...(retryReplacement && { canRetryReplacement: true }),
    latestEvent: eventAt(entry, log.length - 1),
  };
}

// Never use a failed replacement as a reason to forget an existing receipt.
// A retry needs a fresh click on the latest operation, no possible upload,
// and no spent repair or proof intent. Actual file contents are re-read
// separately when claiming work.
function canReplaceSaved(
  command: StudioOperationCommand,
  resumeFrom: string | undefined,
  checkpoint: boolean,
  operations: StudioOperation[]
) {
  if (command.kind !== 'prepare' || !command.replaceUnobservable) return false;
  const source = command.replaceUnobservable;
  const saved = operations.flatMap((op) => op.tasks).find((t) => t.taskSlug === source.taskSlug);
  const prior = operations.find((op) => op.replacingUnobservable === source.taskSlug);
  return (
    checkpoint &&
    !command.refreshTaskNames &&
    !command.replaceUnconfirmed &&
    !command.reuse &&
    command.taskSlugs?.length === 1 &&
    command.taskSlugs[0] === source.taskSlug &&
    operations[0]?.operationId === resumeFrom &&
    !operations.some((op) => op.command === 'prove' || op.status === 'running') &&
    (!prior || prior.canRetryReplacement === true) &&
    !!saved &&
    sameStudioTask(saved, source)
  );
}

// A proof in the dispatch window may already exist. A missing response or
// expired lease does not make it safe to submit again under a different key.
function attemptedProofs(entry: Entry) {
  const attempts = new Set<string>();
  for (const { change } of entry.log) {
    if (change.phase === 'proving' || (change.phase === 'submitted' && 'taskSlug' in change))
      attempts.add(change.taskSlug);
    if (change.phase === 'failed' && 'taskSlug' in change) attempts.delete(change.taskSlug);
  }
  return attempts;
}

// Validate batch snapshots on both write and reload. In particular, a receipt
// must match the exact upload intent. No later intent may pass an unresolved
// dispatch, a stop, or a spent repair budget.
function checkBatchLog(entry: Entry) {
  const batch = batchOf(entry.command);
  if (!batch) return;
  const { log } = entry;
  const names = slugsOf(entry.command);
  let index = 0;
  let repairs = 0;
  let failed = false;
  for (let i = 1; i < log.length; i++) {
    const { change } = log[i];
    const last = log[i - 1].change;
    if (!('taskSlug' in change)) {
      const next = log[i + 1]?.change;
      const lateReceipt =
        change.phase === 'cancelled' && i === log.length - 2 && next.phase === 'ready' && 'taskSlug' in next;
      if (
        (i !== log.length - 1 && !lateReceipt) ||
        change.phase === 'accepted' ||
        change.phase === 'submitted' ||
        change.phase === 'paused' ||
        (change.phase === 'ready' && (failed || index !== names.length))
      )
        throw unavailable();
      continue;
    }
    if (change.taskSlug !== names[index]) throw unavailable();
    const drafting = last.phase === 'preparing' || last.phase === 'repairing';
    switch (change.phase) {
      case 'preparing':
        if (
          last.phase !== 'accepted' &&
          last.phase !== 'ready' &&
          !(
            last.phase === 'failed' &&
            'taskSlug' in last &&
            (last.category === 'generation' || last.category === 'validation')
          )
        )
          throw unavailable();
        break;
      case 'repairing':
        if (last.phase !== 'preparing' || ++repairs > batch.maxRepairs) throw unavailable();
        break;
      case 'staging':
        if (!drafting) throw unavailable();
        break;
      case 'ready': {
        const intent = last.phase === 'cancelled' ? log[i - 2]?.change : last;
        if (intent?.phase !== 'staging' || !sameStudioTask(intent, change)) throw unavailable();
        index++;
        break;
      }
      case 'failed':
        if (last.phase === 'staging' ? change.category !== 'staging' : !drafting) throw unavailable();
        failed = true;
        index++;
        break;
      default:
        throw unavailable();
    }
  }
}

export class StudioJournal {
  private records: Entry[] = [];
  constructor(
    private readonly files: JournalStore,
    private readonly root: string,
    private readonly scope: string,
    private readonly study: StudySpecRevision,
    private readonly now: () => number
  ) {}

  key(command: StudioOperationCommand, resumeFrom?: string, corrects?: StudioProofReference) {
    return digest({ scope: this.scope, command, resumeFrom, ...(corrects && { corrects }) });
  }

  private async readSnapshot(root: string) {
    const entries = (await this.files.listDir(root)) ?? [];
    const n = entries.length;
    if (!n) return null;
    if (n > MAX_EVENTS) throw unavailable();
    const names = new Set(entries.map((e) => e.name));
    if (
      entries.some(
        (e, i) => e.isDirectory || e.isSymlink || e.path !== root + '/' + e.name || !names.has(filename(i + 1))
      )
    )
      throw unavailable();
    const bytes = await this.files.getFile(root + '/' + filename(n), { maxBytes: MAX_BYTES });
    if (!bytes || bytes.byteLength > MAX_BYTES) throw unavailable();
    const saved = snapshot.parse(JSON.parse(bytes.toString('utf8')));
    if (count(saved.records) !== n) throw unavailable();
    return saved;
  }

  private async revisionDirectories() {
    const parent = this.root.slice(0, this.root.lastIndexOf('/'));
    const dirs = (await this.files.listDir(parent)) ?? [];
    if (dirs.length > MAX_REVISIONS) throw unavailable();
    for (const dir of dirs) {
      const path = parent + '/' + dir.name;
      if (
        dir.isSymlink ||
        !dir.isDirectory ||
        !/^[1-9][0-9]{0,9}$/.test(dir.name) ||
        (dir.path !== path && dir.path !== path + '/')
      )
        throw unavailable();
    }
    return dirs;
  }

  // Reuse must not turn an old, possibly submitted proof into a new Job
  // under a new operation ID. Prior journals can only exclude a package.
  // No old receipt, authorization or score is imported.
  async priorProofUploads() {
    const blocked = new Set<string>();
    if (this.study.revision_num < 2) return blocked;
    for (const dir of await this.revisionDirectories()) {
      if (Number(dir.name) >= this.study.revision_num) continue;
      const previous = await this.readSnapshot(dir.path.replace(/\/$/, ''));
      if (!previous) throw unavailable();
      for (const entry of previous.records) {
        if (entry.command.kind !== 'prove') continue;
        for (const task of entry.command.tasks) blocked.add(task.stagingId);
      }
    }
    return blocked;
  }

  async load() {
    const saved = await this.readSnapshot(this.root);
    if (!saved) {
      this.records = [];
      return;
    }
    if (saved.scope !== this.scope) throw unavailable();
    const seen = new Set<string>();
    const repaired = new Set<string>();
    for (const entry of saved.records) {
      if (
        seen.has(entry.operationId) ||
        entry.operationId !== this.key(entry.command, entry.resumeFrom, entry.corrects) ||
        entry.log[0].change.phase !== 'accepted'
      )
        throw unavailable();
      seen.add(entry.operationId);
      const names = slugsOf(entry.command);
      const batch = batchOf(entry.command);
      if (batch) {
        const previous = saved.records[seen.size - 2];
        if (
          !validBatchSelection(entry.command, entry.resumeFrom, !!entry.checkpoint) ||
          !withinWindow(batch.expiresAt, Date.parse(entry.log[0].at)) ||
          batch.criteriaDigest !== this.study.value_card_digest ||
          (entry.resumeFrom &&
            (previous?.operationId !== entry.resumeFrom || previous.log.length !== batch.resumeVersion))
        )
          throw unavailable();
        checkBatchLog(entry);
      }
      const replacing = replacementOf(entry.command);
      if (replacing) {
        const before = saved.records
          .slice(0, seen.size - 1)
          .map((r) => summarize(r, this.study, this.now()))
          .reverse();
        if (!canReplaceSaved(entry.command, entry.resumeFrom, !!entry.checkpoint, before)) throw unavailable();
      }
      if (entry.corrects) {
        const ref = entry.command.kind === 'prepare' && entry.command.reuse?.[0];
        const before = saved.records.slice(0, seen.size - 1);
        if (
          !ref ||
          !entry.resumeFrom ||
          ref.taskSlug !== entry.corrects.taskSlug ||
          this.correctionSource(entry.corrects, before) !== entry.resumeFrom ||
          !this.freshCopy(ref, before)
        )
          throw unavailable();
      }
      if (entry.command.kind === 'prepare' && entry.command.reuse) {
        const refs = entry.command.reuse;
        if (
          entry.log.length !== 1 ||
          !entry.checkpoint ||
          entry.command.replaceUnconfirmed ||
          entry.command.refreshTaskNames ||
          (entry.resumeFrom ? refs.length !== 1 || names.length !== 1 : saved.records[0] !== entry) ||
          refs.some((r) => !names.includes(r.taskSlug)) ||
          new Set(refs.map((r) => r.taskSlug)).size !== refs.length ||
          new Set(refs.map((r) => r.stagingId)).size !== refs.length
        )
          throw unavailable();
      }
      if (
        !names.length ||
        new Set(names).size !== names.length ||
        names.some((s) => !this.study.claims_matrix?.rows.some((r) => r.task_slug === s))
      )
        throw unavailable();
      const receipts = new Set<string>();
      for (const [index, { change }] of entry.log.entries()) {
        if ('taskSlug' in change && !names.includes(change.taskSlug)) throw unavailable();
        if (change.phase === 'proving' && entry.command.kind !== 'prove') throw unavailable();
        if (change.phase === 'ready' && 'taskSlug' in change) {
          if (entry.command.kind !== 'prepare' || receipts.has(change.taskSlug)) throw unavailable();
          if (replacing) {
            // An in-flight upload may finish just after a cancellation. As
            // on write, only the exact recorded destination can become ready.
            const prior = entry.log[index - 1]?.change;
            const stage = prior?.phase === 'cancelled' ? entry.log[index - 2]?.change : prior;
            if (
              stage?.phase !== 'staging' ||
              !sameStudioTask(stage, change) ||
              replacing.stagingId === change.stagingId ||
              replacing.taskChecksum === change.taskChecksum
            )
              throw unavailable();
          }
          receipts.add(change.taskSlug);
        }
        if (change.phase === 'repairing') {
          const prior = entry.log[index - 1]?.change;
          if (
            entry.command.kind !== 'prepare' ||
            prior?.phase !== 'preparing' ||
            prior.taskSlug !== change.taskSlug ||
            repaired.has(repairKey(entry.command, change.taskSlug))
          )
            throw unavailable();
          repaired.add(repairKey(entry.command, change.taskSlug));
        }
        if (change.phase === 'submitted' && 'taskSlug' in change) {
          if (
            entry.command.kind !== 'prove' ||
            !entry.command.tasks.some(
              (t) =>
                t.taskSlug === change.taskSlug &&
                t.stagingId === change.stagingId &&
                t.taskChecksum === change.taskChecksum
            )
          )
            throw unavailable();
        }
      }
    }
    this.records = saved.records;
  }
  // A new file or a same-version rewrite may stop this process. Neither can
  // supply it with a new selection, grant, budget or authorization window.
  async checkRunning(operationId: string) {
    const before = digest(this.records);
    await this.load();
    if (
      before !== digest(this.records) ||
      this.records[this.records.length - 1]?.operationId !== operationId ||
      this.operation(operationId).status !== 'running'
    )
      throw new JournalError(409, 'The activity changed. Check its progress before continuing.');
  }
  operations() {
    return this.records.map((r) => summarize(r, this.study, this.now())).reverse();
  }
  entry(operationId: string) {
    const entry = this.records.find((r) => r.operationId === operationId);
    if (!entry) throw new JournalError(404, 'Could not find this activity on the current study.');
    return entry;
  }
  operation(operationId: string) {
    return summarize(this.entry(operationId), this.study, this.now());
  }
  previousTasks(): StudioTaskReference[] {
    const ready = new Map<string, StudioTaskReference>();
    for (const op of this.operations()) {
      if (op.command === 'prepare')
        for (const task of op.tasks) {
          if (!ready.has(task.taskSlug)) ready.set(task.taskSlug, taskRef(task));
        }
    }
    return Array.from(ready.values());
  }

  // Match both the most recent files and their latest dispatch. A historical
  // failure cannot displace an in-flight, corrected or already successful case.
  correctionSource(proof: StudioProofReference, records = this.records) {
    const ops = records.map((r) => summarize(r, this.study, this.now())).reverse();
    if (ops.some((o) => o.status === 'running')) return;
    const current = ops
      .flatMap((op) => (op.command === 'prepare' ? op.tasks : []))
      .find((task) => task.taskSlug === proof.taskSlug);
    if (!current || !sameStudioTask(current, proof)) return;
    const submission = ops.find((o) => o.command === 'prove' && o.tasks.some((t) => t.taskSlug === proof.taskSlug));
    const receipt = submission?.tasks.find((t) => t.taskSlug === proof.taskSlug);
    return receipt && 'run' in receipt && sameStudioProof(receipt, proof) ? submission?.operationId : undefined;
  }

  correctionFor(task: StudioTaskReference) {
    return this.operations().find((op) => op.command === 'prepare' && op.tasks.some((t) => sameStudioTask(t, task)))
      ?.corrects;
  }

  missingDispatches(operationId: string) {
    const entry = this.entry(operationId);
    if (entry.command.kind !== 'prove') return [];
    const attempted = attemptedProofs(entry);
    const saved = this.operation(operationId).tasks;
    return entry.command.tasks.filter(
      (task) => attempted.has(task.taskSlug) && !saved.some((ref) => ref.taskSlug === task.taskSlug)
    );
  }

  // Bind a continuation to the newest proof operation, even when a later
  // selection covered only a correction. Keep the earlier exact packages
  // eligible across restarts, excluding any dispatch without a definite refusal.
  resumableProofs() {
    const current = this.previousTasks();
    const pending = new Set<string>();
    const attempted = new Set<string>();
    for (const entry of this.records) {
      if (entry.command.kind !== 'prove') continue;
      const sent = attemptedProofs(entry);
      const interrupted = ['failed', 'cancelled', 'reconcile'].includes(this.operation(entry.operationId).status);
      for (const task of entry.command.tasks) {
        if (!current.some((ref) => sameStudioTask(ref, task))) continue;
        if (sent.has(task.taskSlug)) attempted.add(task.taskSlug);
        else if (interrupted) pending.add(task.taskSlug);
      }
    }
    return current.filter((t) => pending.has(t.taskSlug) && !attempted.has(t.taskSlug));
  }

  // An attempt is only a hint. A correction needs an authoritative failed
  // Job, and releasing a revision needs the matching installed receipt.
  lostDispatch(proof: StudioTaskReference) {
    if (!this.previousTasks().some((t) => sameStudioTask(t, proof))) return;
    const ops = this.operations();
    if (ops.some((o) => o.status === 'running')) return;
    return ops.find((op) => {
      if (
        op.command !== 'prove' ||
        !['reconcile', 'cancelled'].includes(op.status) ||
        op.tasks.some((t) => t.taskSlug === proof.taskSlug)
      )
        return false;
      const entry = this.entry(op.operationId);
      return (
        entry.command.kind === 'prove' &&
        entry.command.tasks.some((t) => sameStudioTask(t, proof)) &&
        attemptedProofs(entry).has(proof.taskSlug)
      );
    })?.operationId;
  }

  private freshCopy(ref: StudioTaskReference, records: Entry[]) {
    return !records.some(
      (r) =>
        r.command.kind === 'prove' &&
        r.command.tasks.some(
          (t) => t.stagingId === ref.stagingId || (t.taskSlug === ref.taskSlug && t.taskChecksum === ref.taskChecksum)
        )
    );
  }

  // Publish one complete copy in a single create-only transition, after
  // re-reading both packages. Never carry a verdict or launch permission over.
  async attachCorrection(
    proof: StudioProofReference,
    ref: StudioTaskReference
  ): Promise<{ operation: StudioOperation; replayed: boolean }> {
    const conflict = () => new JournalError(409, 'This case changed. Check the latest saved files.');
    const resumeFrom = this.correctionSource(proof);
    if (!resumeFrom || ref.taskSlug !== proof.taskSlug || !this.freshCopy(ref, this.records)) throw conflict();
    const command: StudioOperationCommand = { kind: 'prepare', taskSlugs: [ref.taskSlug], reuse: [taskRef(ref)] };
    const operationId = this.key(command, resumeFrom, proof);
    // One attachment plus the proof reservation (two per case and three for
    // the operation) must fit, or the copy could never be verified.
    if (count(this.records) + 6 > MAX_EVENTS) throw new JournalError(409, 'Activity history is full for this version.');
    const added = await this.write([
      ...this.records,
      {
        command,
        operationId,
        resumeFrom,
        checkpoint: true,
        corrects: proof,
        log: [{ at: new Date(this.now()).toISOString(), change: { phase: 'accepted' } }],
      },
    ]);
    const operation = this.operations().find((op) => op.operationId === operationId);
    if (!operation || !this.previousTasks().some((t) => sameStudioTask(t, ref))) throw conflict();
    return { operation, replayed: !added };
  }

  // A single-case retry can succeed before the rest of a previously requested
  // batch even starts. A later continuation still binds to the newest receipt.
  unstartedDrafts() {
    const requested = new Set<string>();
    const touched = new Set<string>();
    for (const entry of this.records) {
      if (entry.command.kind === 'prepare' && !entry.command.refreshTaskNames) {
        for (const slug of slugsOf(entry.command)) requested.add(slug);
        for (const ref of entry.command.reuse ?? []) touched.add(ref.taskSlug);
        // A replacement claim supersedes the old interrupted attempt. If
        // drafting never began, it remains eligible for explicit continuation.
        if (entry.command.replaceUnconfirmed) touched.delete(slugsOf(entry.command)[0]);
      }
      for (const { change } of entry.log) {
        if ('taskSlug' in change) touched.add(change.taskSlug);
      }
    }
    return [...requested].filter((slug) => !touched.has(slug));
  }

  blockedDrafts() {
    const blocked = new Map<string, StudioFailureCategory>();
    for (const entry of this.records) {
      if (entry.command.kind !== 'prepare') continue;
      if (entry.command.replaceUnconfirmed) blocked.delete(slugsOf(entry.command)[0]);
      for (const task of entry.command.reuse ?? []) blocked.delete(task.taskSlug);
      for (const { taskSlug, category } of summarize(entry, this.study, this.now()).failures ?? []) {
        if (
          !canResumeStudioDraft(category) ||
          entry.log.some(({ change }) => change.phase === 'repairing' && change.taskSlug === taskSlug)
        )
          blocked.set(taskSlug, category);
      }
    }
    return blocked;
  }

  // A lost ready receipt is different from a missing draft. The recorded
  // destination is the only candidate, even if another file has the same name.
  pendingUploads() {
    const operations = this.operations();
    if (operations.some((op) => op.command === 'prove' || op.status === 'running')) return [];
    const pending = new Map<string, StudioTaskReference>();
    for (const entry of this.records) {
      if (entry.command.kind !== 'prepare') continue;
      if (entry.command.replaceUnconfirmed) pending.delete(slugsOf(entry.command)[0]);
      for (const { change } of entry.log) {
        if (change.phase === 'preparing') pending.delete(change.taskSlug);
        if (entry.checkpoint && change.phase === 'staging') pending.set(change.taskSlug, taskRef(change));
        if (change.phase === 'failed' && 'taskSlug' in change && change.category !== 'staging')
          pending.delete(change.taskSlug);
      }
    }
    for (const t of this.previousTasks()) pending.delete(t.taskSlug);
    return [...pending.values()];
  }

  // Old versions could lose the connection after the final "preparing"
  // event. No proof, cancellation, exhausted repair or rejected content
  // can be reset here. A new draft writes to a different staging ID.
  replaceableDrafts() {
    const ops = this.operations();
    if (ops.some((o) => o.status === 'running' || o.command === 'prove')) return [];
    const candidates = new Set<string>();
    const excluded = new Set(this.previousTasks().map((t) => t.taskSlug));
    const pending = new Set(this.pendingUploads().map((t) => t.taskSlug));
    for (const entry of this.records) {
      const activity = summarize(entry, this.study, this.now());
      for (const { change } of entry.log) {
        if (!('taskSlug' in change)) continue;
        if (
          change.phase === 'repairing' ||
          (change.phase === 'failed' &&
            change.category !== 'staging' &&
            !activity.failures?.some((f) => f.taskSlug === change.taskSlug && canResumeStudioDraft(f.category))) ||
          (activity.status === 'cancelled' && change.phase === 'staging')
        )
          excluded.add(change.taskSlug);
        candidates.delete(change.taskSlug);
      }
      const last = entry.log[entry.log.length - 1]?.change;
      if (activity.status === 'failed' || activity.status === 'reconcile')
        for (const { taskSlug, category } of activity.failures ?? [])
          if (category === 'staging' && pending.has(taskSlug)) candidates.add(taskSlug);
      if (
        activity.status === 'reconcile' &&
        expired(entry, this.now()) &&
        (last?.phase === 'preparing' || last?.phase === 'staging') &&
        activity.failures?.some((f) => f.taskSlug === last.taskSlug && f.category === 'uncertain')
      )
        candidates.add(last.taskSlug);
    }
    return [...candidates].filter((slug) => !excluded.has(slug));
  }

  async claim(
    command: StudioOperationCommand,
    resumeFrom: string | undefined,
    checkNames: () => Promise<void>,
    checkpoint = false
  ) {
    const operationId = this.key(command, resumeFrom);
    if (this.records.some((r) => r.operationId === operationId)) return false;
    const operations = this.operations();
    const reconcile = command.kind === 'prepare' && !!command.reuse && !!resumeFrom;
    if (command.kind === 'prepare' && command.reuse) {
      if (reconcile) {
        const [ref] = command.reuse;
        if (
          !checkpoint ||
          command.reuse.length !== 1 ||
          slugsOf(command).length !== 1 ||
          !this.pendingUploads().some(
            (t) => t.taskSlug === ref.taskSlug && t.stagingId === ref.stagingId && t.taskChecksum === ref.taskChecksum
          )
        )
          throw new JournalError(409, 'These files do not match the pending save.');
      } else if (operations.length)
        throw new JournalError(409, 'Preparation has already started. Check saved activity.');
    }
    if (operations.some((op) => op.status === 'running'))
      throw new JournalError(409, 'This study is already busy. Check its activity.');
    const previous = operations.find((op) => op.command === command.kind);
    const requested = slugsOf(command);
    const batch = batchOf(command);
    if (batch) {
      if (
        !validBatchSelection(command, resumeFrom, checkpoint) ||
        batch.criteriaDigest !== this.study.value_card_digest ||
        !withinWindow(batch.expiresAt, this.now()) ||
        operations.some((op) => op.command === 'prove') ||
        (resumeFrom && (previous?.operationId !== resumeFrom || previous.version !== batch.resumeVersion))
      )
        throw new JournalError(409, 'Review the current preparation, locked criteria and expiry before continuing.');
      // A missing draft receipt can still represent a paid model turn. Require
      // a fresh decision for exactly those selected cases, including when a
      // later operation finished a different subset.
      const retries = new Set(batch.retryTaskSlugs);
      const failures = operations.flatMap((o) => o.failures ?? []);
      for (const name of requested) {
        const failure = failures.find((f) => f.taskSlug === name);
        if ((failure?.category === 'draft_interrupted') !== retries.has(name))
          throw new JournalError(409, 'Review possible charges before retrying an interrupted draft.');
      }
    }
    const replacing = replacementOf(command);
    if (replacing && !canReplaceSaved(command, resumeFrom, checkpoint, operations))
      throw new JournalError(409, 'This saved case cannot be replaced. Check its latest activity.');
    const replace = command.kind === 'prepare' && command.replaceUnconfirmed;
    if (
      replace &&
      (!checkpoint ||
        !resumeFrom ||
        requested.length !== 1 ||
        command.refreshTaskNames ||
        command.reuse ||
        !this.replaceableDrafts().includes(requested[0]))
    )
      throw new JournalError(409, 'This case cannot be replaced. Review saved work.');
    const refresh = command.kind === 'prepare' && command.refreshTaskNames;
    if (refresh && (!resumeFrom || operations.some((op) => op.command === 'prove')))
      throw new JournalError(409, 'Only unsubmitted tests can be renamed. Review the saved activity.');
    if (resumeFrom) {
      if (!previous || previous.operationId !== resumeFrom)
        throw new JournalError(409, 'The work changed. Refresh before continuing.');
      const interrupted = ['failed', 'cancelled', 'reconcile'].includes(previous.status);
      const outstanding = command.kind === 'prove' ? this.resumableProofs() : [];
      const continuing =
        command.kind === 'prepare'
          ? previous.status === 'paused' || previous.status === 'ready'
          : previous.status === 'submitted' &&
            command.tasks.some((task) => outstanding.some((t) => sameStudioTask(t, task)));
      if (!interrupted && !continuing) throw new JournalError(409, 'The work changed. Refresh before continuing.');
      const eligible = new Set<string>();
      if (replace || reconcile || replacing) eligible.add(requested[0]);
      if (command.kind === 'prove') {
        for (const task of command.tasks) {
          // A confirmation can cover a corrected case and the untouched
          // remainder. checkNames also rechecks the predecessor's failed Job.
          if (!this.correctionFor(task) && !outstanding.some((t) => sameStudioTask(t, task)))
            throw new JournalError(409, 'The proof inputs changed. Review the saved tests again.');
          eligible.add(task.taskSlug);
        }
      }
      if (refresh) {
        // Cover the whole previously requested set, including earlier subsets
        // and any already refreshed cases. Never expand it to unrelated rows.
        for (const entry of this.records) for (const slug of slugsOf(entry.command)) eligible.add(slug);
        if (eligible.size !== requested.length || this.blockedDrafts().size)
          throw new JournalError(409, 'Review the saved tests and resolve uncertain work before continuing.');
      } else if (command.kind === 'prepare') {
        // A later partial preparation can save other cases while an earlier
        // draft is still missing. The latest operation is the concurrency
        // check, not the complete list of failures on this revision.
        const saved = new Set(this.previousTasks().map((t) => t.taskSlug));
        const blocked = this.blockedDrafts();
        if (checkpoint && !replace && !reconcile && !replacing && requested.some((s) => blocked.has(s) || saved.has(s)))
          throw new JournalError(409, 'Review the saved cases before requesting more work.');
        for (const slug of this.unstartedDrafts()) eligible.add(slug);
        for (const op of operations) {
          if (op.command !== 'prepare') continue;
          for (const { taskSlug, category } of op.failures ?? [])
            if (!saved.has(taskSlug) && !blocked.has(taskSlug) && canResumeStudioDraft(category))
              eligible.add(taskSlug);
        }
      }
      if (requested.some((s) => !eligible.has(s)))
        throw new JournalError(409, 'The selection changed. Review it again.');
    }
    const corrections = new Map(
      command.kind === 'prove'
        ? command.tasks.filter((t) => this.correctionFor(t)).map((t) => [t.taskSlug, t] as const)
        : []
    );
    for (const entry of this.records) {
      if (entry.command.kind !== command.kind) continue;
      if (!resumeFrom && slugsOf(entry.command).some((s) => requested.includes(s) && !corrections.has(s)))
        throw new JournalError(409, 'Some selected work was already requested. Check its activity before continuing.');
      if (
        entry.command.kind === 'prove' &&
        entry.command.tasks.some((task) => {
          const next = corrections.get(task.taskSlug);
          if (next && next.stagingId !== task.stagingId && next.taskChecksum !== task.taskChecksum) return false;
          return requested.includes(task.taskSlug) && attemptedProofs(entry).has(task.taskSlug);
        })
      )
        throw new JournalError(409, 'A verification may already be running. Check its result before continuing.');
    }
    // Reserve a repair checkpoint per draft as well as dispatch, receipt and outcome.
    const perTask = command.kind === 'prepare' ? (checkpoint ? 4 : 3) : 2;
    const reserve = (batch ? batch.maxDrafts * 3 + batch.maxRepairs : requested.length * perTask) + 3;
    if (count(this.records) + reserve > MAX_EVENTS)
      throw new JournalError(409, 'Activity history is full for this version. Review the saved work.');
    if (batch && !this.records.length) {
      // A new directory must remain discoverable within the same bound used
      // to exclude previously submitted packages on later revisions.
      const dirs = await this.revisionDirectories();
      const revision = String(this.study.revision_num);
      if (
        !/^[1-9][0-9]{0,9}$/.test(revision) ||
        (dirs.length === MAX_REVISIONS && !dirs.some((d) => d.name === revision))
      )
        throw new JournalError(409, 'There is no room for another version of this study.');
    }
    await checkNames();
    const now = this.now();
    if (batch && !withinWindow(batch.expiresAt, now))
      throw new JournalError(409, 'Preparation approval expired. Review the selection again.');
    const entry: Entry = {
      operationId,
      command,
      ...(checkpoint && { checkpoint: true as const }),
      resumeFrom,
      log: [{ at: new Date(now).toISOString(), change: { phase: 'accepted' } }],
    };
    const records = [...this.records, entry];
    // With bounded slugs, IDs and timestamps, even a full staging event fits
    // in 320 UTF-8 bytes. Reserve receipt space before spending any turns.
    if (batch && this.encode(records).byteLength + (reserve - 1) * 320 > MAX_BYTES)
      throw new JournalError(409, 'Activity history is full for this version. Review the saved work.');
    return this.write(records);
  }

  private encode(records: Entry[]) {
    return Buffer.from(JSON.stringify({ scope: this.scope, records }));
  }

  // Any PUT error (including an ambiguous success or a concurrent cancel)
  // loses the claim. A read-back can report what won, never grant execution.
  private async write(records: Entry[]) {
    const n = count(records);
    const bytes = this.encode(records);
    if (n > MAX_EVENTS || bytes.byteLength > MAX_BYTES) throw unavailable();
    try {
      await this.files.create(this.root + '/' + filename(n), bytes);
    } catch (error) {
      await this.load();
      if (count(this.records) < n) throw error;
      return false;
    }
    this.records = records;
    return true;
  }

  async append(operationId: string, change: Change) {
    const entry = this.entry(operationId);
    const now = this.now();
    const next = { ...entry, log: [...entry.log, { at: new Date(now).toISOString(), change }] };
    if (batchOf(entry.command)) {
      if (this.records[this.records.length - 1] !== entry || expired(entry, now)) throw unavailable();
      checkBatchLog(next);
    }
    return this.write(this.records.map((r) => (r === entry ? next : r)));
  }

  async progress(operationId: string, raw: StudioOperationProgress) {
    const change = progress.parse(raw);
    const { command, log, checkpoint } = this.entry(operationId);
    if (!slugsOf(command).includes(change.taskSlug)) throw unavailable();
    const latest = log[log.length - 1].change;
    // The worker re-reads the journal after recording proof intent. A stop
    // can win then, before Jobs is called. Only the worker's definitive
    // non-dispatch may release that exact case for a fresh confirmation.
    const last =
      command.kind === 'prove' && latest.phase === 'cancelled' && change.phase === 'failed'
        ? log[log.length - 2].change
        : latest;
    const isDispatch = change.phase === 'preparing' || change.phase === 'repairing' || change.phase === 'proving';
    const start = command.kind === 'prepare' ? 'preparing' : 'proving';
    if (change.phase === 'staging') {
      const replacing = replacementOf(command);
      if (
        !checkpoint ||
        command.kind !== 'prepare' ||
        (replacing && (replacing.stagingId === change.stagingId || replacing.taskChecksum === change.taskChecksum)) ||
        (last.phase !== 'preparing' && last.phase !== 'repairing') ||
        last.taskSlug !== change.taskSlug
      )
        throw unavailable();
    } else if (change.phase === 'repairing') {
      if (
        command.kind !== 'prepare' ||
        last.phase !== 'preparing' ||
        last.taskSlug !== change.taskSlug ||
        this.records.some((r) =>
          r.log.some(
            (e) =>
              e.change.phase === 'repairing' &&
              repairKey(r.command, e.change.taskSlug) === repairKey(command, change.taskSlug)
          )
        )
      )
        throw unavailable();
    } else if (
      isDispatch ||
      (command.kind === 'prepare' &&
        change.phase === 'failed' &&
        change.category !== undefined &&
        this.blockedDrafts().get(change.taskSlug) === change.category)
    ) {
      // A continuation can carry an existing failure forward without a dispatch.
      if (
        (isDispatch && change.phase !== start) ||
        last.phase === start ||
        last.phase === 'repairing' ||
        log.some((e) => 'taskSlug' in e.change && e.change.taskSlug === change.taskSlug)
      )
        throw unavailable();
    } else {
      if (
        (last.phase !== start && last.phase !== 'repairing' && last.phase !== 'staging') ||
        !('taskSlug' in last) ||
        last.taskSlug !== change.taskSlug
      )
        throw unavailable();
      if (change.phase === 'ready' && command.kind !== 'prepare') throw unavailable();
      if (
        change.phase === 'ready' &&
        checkpoint &&
        (last.phase !== 'staging' || last.stagingId !== change.stagingId || last.taskChecksum !== change.taskChecksum)
      )
        throw unavailable();
      if (
        change.phase === 'submitted' &&
        (command.kind !== 'prove' ||
          !command.tasks.some(
            (t) =>
              t.taskSlug === change.taskSlug &&
              t.stagingId === change.stagingId &&
              t.taskChecksum === change.taskChecksum
          ))
      )
        throw unavailable();
    }
    if (
      (isDispatch || change.phase === 'staging' || (command.kind === 'prepare' && change.phase === 'failed')) &&
      this.operation(operationId).status !== 'running'
    )
      throw unavailable();
    if (await this.append(operationId, change)) return;
    // Cancellation can win while a Job is being submitted. Preserve the
    // returned receipt but never issue the next dispatch.
    if (
      !isDispatch &&
      (command.kind === 'prove' || change.phase === 'ready') &&
      this.operation(operationId).status === 'cancelled' &&
      !this.operation(operationId).tasks.some((t) => t.taskSlug === change.taskSlug)
    )
      await this.append(operationId, change);
    throw unavailable();
  }
}
