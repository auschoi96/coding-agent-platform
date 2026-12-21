// The inbox is writable by workspace approvers. These are restart hints, never
// authorization, task contents, proof results, or evidence that a Job finished.
import { createHash } from 'node:crypto';
import { z } from 'zod';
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
const MAX_BYTES = 192 * 1024;
const LEASE_MS = 15 * 60 * 1000;
const id = z.string().regex(SHA256_RE);
const slug = z.string().regex(STUDY_TASK_SLUG_RE);
const task = z.strictObject({ taskSlug: slug, stagingId: z.string().regex(STAGING_ID_RE), taskChecksum: id });
export const proofReference = task.extend({
  run: z.int().positive(),
  proofId: z.string().regex(/^proof-[a-f0-9]{20}-[a-f0-9]{32}$/),
});
const selection = z.array(slug).min(1).max(MAX_STAGED_TASKS_PER_USER);
const commands = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('prepare'),
    taskSlugs: selection.optional(),
    refreshTaskNames: z.literal(true).optional(),
    reuse: z.array(task).min(1).max(MAX_STAGED_TASKS_PER_USER).optional(),
    replaceUnconfirmed: z.literal(true).optional(),
    replaceUnobservable: task.optional(),
  }),
  z.strictObject({ kind: z.literal('prove'), tasks: z.array(task).min(1).max(MAX_STAGED_TASKS_PER_USER) }),
]);
export const operationRequest = z.strictObject({
  revision: z.int().positive(),
  command: commands,
  checkpoint: z.literal(1).optional(),
  resumeFrom: id.optional(),
});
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
const expired = (entry: Entry, now: number) => Date.parse(entry.log[entry.log.length - 1].at) + LEASE_MS <= now;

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

export function eventsOf(entry: Entry): StudioOperationEvent[] {
  return entry.log.map(({ at, change }, index) => ({
    operationId: entry.operationId,
    version: index + 1,
    at,
    ...change,
  }));
}

function summarize(entry: Entry, study: StudySpecRevision, now: number): StudioOperation {
  const { log } = entry;
  const latest = log[log.length - 1];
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
      // Only an explicit continuation may retry this case. A lost checkpoint,
      // failed repair, possible upload or proof dispatch is still ambiguous.
      const interrupted =
        pendingDraft === taskSlug &&
        change.category === 'uncertain' &&
        !repaired.has(taskSlug) &&
        latest.change.phase === 'reconcile' &&
        log[log.length - 2]?.change === change &&
        !tasks.some((task) => task.taskSlug === taskSlug);
      // Validation before the first staging call has no side effects beyond
      // drafting. Allow a fresh proposal from the locked brief on explicit
      // resume, including older workers' fixed "validation" failure codes.
      // Never replay rejected content, a repair, or an uncertain upload.
      let failure = category;
      if (
        entry.checkpoint &&
        category === 'staging' &&
        !log.some((e) => e.change.phase === 'staging' && e.change.taskSlug === taskSlug)
      )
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
    leaseExpiresAt: status === 'running' ? new Date(Date.parse(latest.at) + LEASE_MS).toISOString() : null,
    startedAt: log[0].at,
    updatedAt: latest.at,
    tasks,
    ...(entry.corrects && { corrects: entry.corrects }),
    ...(failures.length ? { failures } : {}),
    pendingRuns,
    ...(status === 'paused' && { remainingTaskSlugs: remaining() }),
    ...(entry.command.kind === 'prepare' &&
      entry.command.replaceUnconfirmed && { replacedDraft: slugsOf(entry.command)[0] }),
    ...(replacing && { replacingUnobservable: replacing.taskSlug }),
    ...(retryReplacement && { canRetryReplacement: true }),
    latestEvent: { operationId: entry.operationId, version: log.length, at: latest.at, ...latest.change },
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

  // Reuse must not turn an old, possibly submitted proof into a new Job
  // under a new operation ID. Prior journals can only exclude a package.
  // No old receipt, authorization or score is imported.
  async priorProofUploads() {
    const blocked = new Set<string>();
    if (this.study.revision_num < 2) return blocked;
    const parent = this.root.slice(0, this.root.lastIndexOf('/'));
    const dirs = (await this.files.listDir(parent)) ?? [];
    if (dirs.length > MAX_EVENTS) throw unavailable();
    for (const dir of dirs) {
      const path = parent + '/' + dir.name;
      if (
        dir.isSymlink ||
        !dir.isDirectory ||
        !/^[1-9][0-9]{0,9}$/.test(dir.name) ||
        (dir.path !== path && dir.path !== path + '/')
      )
        throw unavailable();
      if (Number(dir.name) >= this.study.revision_num) continue;
      const previous = await this.readSnapshot(path);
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

  // A GET can discover a lost receipt in Jobs. Only the explicit correction
  // POST may persist it, after confirming a terminal failure for these bytes.
  lostDispatch(proof: StudioProofReference) {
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
      const paused = command.kind === 'prepare' && previous.status === 'paused';
      if (!interrupted && !paused && !(command.kind === 'prepare' && previous.status === 'ready'))
        throw new JournalError(409, 'The work changed. Refresh before continuing.');
      const prior = this.entry(resumeFrom).command;
      const eligible = new Set(interrupted && command.kind === 'prove' ? slugsOf(prior) : []);
      if (replace || reconcile || replacing) eligible.add(requested[0]);
      if (command.kind === 'prove' && prior.kind === 'prove') {
        for (const task of command.tasks) {
          // A confirmation can cover a corrected case and the untouched
          // remainder. checkNames also rechecks the predecessor's failed Job.
          if (this.correctionFor(task)) {
            eligible.add(task.taskSlug);
            continue;
          }
          const original = prior.tasks.find((t) => t.taskSlug === task.taskSlug);
          if (!original || original.stagingId !== task.stagingId || original.taskChecksum !== task.taskChecksum)
            throw new JournalError(409, 'The proof inputs changed. Review the saved tests again.');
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
    if (count(this.records) + requested.length * perTask + 3 > MAX_EVENTS)
      throw new JournalError(409, 'Activity history is full for this version. Review the saved work.');
    await checkNames();
    const entry: Entry = {
      operationId,
      command,
      ...(checkpoint && { checkpoint: true as const }),
      resumeFrom,
      log: [{ at: new Date(this.now()).toISOString(), change: { phase: 'accepted' } }],
    };
    return this.write([...this.records, entry]);
  }

  // Any PUT error (including an ambiguous success or a concurrent cancel)
  // loses the claim. A read-back can report what won, never grant execution.
  private async write(records: Entry[]) {
    const n = count(records);
    const bytes = Buffer.from(JSON.stringify({ scope: this.scope, records }));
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
    const records = this.records.map((r) =>
      r === entry ? { ...r, log: [...r.log, { at: new Date(this.now()).toISOString(), change }] } : r
    );
    return this.write(records);
  }

  async progress(operationId: string, raw: StudioOperationProgress) {
    const change = progress.parse(raw);
    const { command, log, checkpoint } = this.entry(operationId);
    if (!slugsOf(command).includes(change.taskSlug)) throw unavailable();
    const last = log[log.length - 1].change;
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
