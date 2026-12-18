// The inbox is writable by workspace approvers. These are restart hints, never
// authorization, task contents, proof results, or evidence that a Job finished.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canResumeStudioDraft, studioFailureCategories } from '../shared/studio-operations';
import type {
  StudioFailureCategory,
  StudioOperation,
  StudioOperationCommand,
  StudioOperationEvent,
  StudioOperationProgress,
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
const selection = z.array(slug).min(1).max(MAX_STAGED_TASKS_PER_USER);
const commands = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('prepare'),
    taskSlugs: selection.optional(),
    refreshTaskNames: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal('prove'), tasks: z.array(task).min(1).max(MAX_STAGED_TASKS_PER_USER) }),
]);
export const operationRequest = z.strictObject({
  revision: z.int().positive(),
  command: commands,
  resumeFrom: id.optional(),
});
const progress = z.union([
  z.strictObject({ phase: z.enum(['preparing', 'repairing', 'proving']), taskSlug: slug }),
  z.strictObject({ phase: z.literal('failed'), taskSlug: slug, category: z.enum(studioFailureCategories).optional() }),
  task.extend({ phase: z.literal('ready') }),
  task.extend({
    phase: z.literal('submitted'),
    run: z.int().positive(),
    proofId: z.string().regex(/^proof-[a-f0-9]{20}-[a-f0-9]{32}$/),
  }),
]);
const transition = z.union([
  progress,
  z.strictObject({ phase: z.enum(['accepted', 'ready', 'submitted', 'failed', 'cancelled', 'reconcile']) }),
]);
const record = z.strictObject({
  operationId: id,
  command: commands,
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
  const tasks: StudioOperation['tasks'] = [];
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
      if (interrupted) failure = 'draft_interrupted';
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
  if (status === 'running' && expired(entry, now)) status = 'reconcile';
  if (pendingDraft && status !== 'running') failures.push({ taskSlug: pendingDraft, category: 'uncertain' });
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
    ...(failures.length ? { failures } : {}),
    pendingRuns,
    latestEvent: { operationId: entry.operationId, version: log.length, at: latest.at, ...latest.change },
  };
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

  key(command: StudioOperationCommand, resumeFrom?: string) {
    return digest({ scope: this.scope, command, resumeFrom });
  }

  async load() {
    const entries = (await this.files.listDir(this.root)) ?? [];
    const n = entries.length;
    if (!n) {
      this.records = [];
      return;
    }
    if (n > MAX_EVENTS) throw unavailable();
    const names = new Set(entries.map((e) => e.name));
    if (
      entries.some(
        (e, i) => e.isDirectory || e.isSymlink || e.path !== this.root + '/' + e.name || !names.has(filename(i + 1))
      )
    )
      throw unavailable();
    const bytes = await this.files.getFile(this.root + '/' + filename(n), { maxBytes: MAX_BYTES });
    if (!bytes || bytes.byteLength > MAX_BYTES) throw unavailable();
    const saved = snapshot.parse(JSON.parse(bytes.toString('utf8')));
    if (saved.scope !== this.scope || count(saved.records) !== n) throw unavailable();
    const seen = new Set<string>();
    const repaired = new Set<string>();
    for (const entry of saved.records) {
      if (
        seen.has(entry.operationId) ||
        entry.operationId !== this.key(entry.command, entry.resumeFrom) ||
        entry.log[0].change.phase !== 'accepted'
      )
        throw unavailable();
      seen.add(entry.operationId);
      const names = slugsOf(entry.command);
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
          receipts.add(change.taskSlug);
        }
        if (change.phase === 'repairing') {
          const prior = entry.log[index - 1]?.change;
          if (
            entry.command.kind !== 'prepare' ||
            prior?.phase !== 'preparing' ||
            prior.taskSlug !== change.taskSlug ||
            repaired.has(change.taskSlug)
          )
            throw unavailable();
          repaired.add(change.taskSlug);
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

  // A single-case retry can succeed before the rest of a previously requested
  // batch even starts. A later continuation still binds to the newest receipt.
  unstartedDrafts() {
    const requested = new Set<string>();
    const touched = new Set<string>();
    for (const entry of this.records) {
      if (entry.command.kind === 'prepare' && !entry.command.refreshTaskNames) {
        for (const slug of slugsOf(entry.command)) requested.add(slug);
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
      for (const { taskSlug, category } of summarize(entry, this.study, this.now()).failures ?? []) {
        if (
          category === 'uncertain' ||
          category === 'staging' ||
          category === 'screening' ||
          category === 'validation' ||
          category === 'repair_exhausted' ||
          entry.log.some(({ change }) => change.phase === 'repairing' && change.taskSlug === taskSlug)
        )
          blocked.set(taskSlug, category);
      }
    }
    return blocked;
  }

  async claim(command: StudioOperationCommand, resumeFrom: string | undefined, checkNames: () => Promise<void>) {
    const operationId = this.key(command, resumeFrom);
    if (this.records.some((r) => r.operationId === operationId)) return false;
    const operations = this.operations();
    if (operations.some((op) => op.status === 'running'))
      throw new JournalError(409, 'This study is already busy. Check its activity.');
    const previous = operations.find((op) => op.command === command.kind);
    const requested = slugsOf(command);
    const refresh = command.kind === 'prepare' && command.refreshTaskNames;
    if (refresh && (!resumeFrom || operations.some((op) => op.command === 'prove')))
      throw new JournalError(409, 'Only unsubmitted tests can be renamed. Review the saved activity.');
    if (resumeFrom) {
      if (!previous || previous.operationId !== resumeFrom)
        throw new JournalError(409, 'The work changed. Refresh before continuing.');
      const interrupted = ['failed', 'cancelled', 'reconcile'].includes(previous.status);
      if (!interrupted && !(command.kind === 'prepare' && previous.status === 'ready'))
        throw new JournalError(409, 'The work changed. Refresh before continuing.');
      const prior = this.entry(resumeFrom).command;
      const eligible = new Set(interrupted ? slugsOf(prior) : []);
      if (command.kind === 'prove' && prior.kind === 'prove') {
        for (const task of command.tasks) {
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
    for (const entry of this.records) {
      if (entry.command.kind !== command.kind) continue;
      if (!resumeFrom && slugsOf(entry.command).some((s) => requested.includes(s)))
        throw new JournalError(409, 'Some selected work was already requested. Check its activity before continuing.');
      if (command.kind === 'prove' && requested.some((s) => attemptedProofs(entry).has(s)))
        throw new JournalError(409, 'A verification may already be running. Check its result before continuing.');
    }
    // Reserve a repair checkpoint per draft as well as dispatch, receipt and outcome.
    const perTask = command.kind === 'prepare' ? 3 : 2;
    if (count(this.records) + requested.length * perTask + 3 > MAX_EVENTS)
      throw new JournalError(409, 'Activity history is full for this version. Review the saved work.');
    await checkNames();
    const entry: Entry = {
      operationId,
      command,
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
    const { command, log } = this.entry(operationId);
    if (!slugsOf(command).includes(change.taskSlug)) throw unavailable();
    const last = log[log.length - 1].change;
    const isDispatch = change.phase === 'preparing' || change.phase === 'repairing' || change.phase === 'proving';
    const start = command.kind === 'prepare' ? 'preparing' : 'proving';
    if (change.phase === 'repairing') {
      if (
        command.kind !== 'prepare' ||
        last.phase !== 'preparing' ||
        last.taskSlug !== change.taskSlug ||
        this.records.some((r) =>
          r.log.some((e) => e.change.phase === 'repairing' && e.change.taskSlug === change.taskSlug)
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
        (last.phase !== start && last.phase !== 'repairing') ||
        !('taskSlug' in last) ||
        last.taskSlug !== change.taskSlug
      )
        throw unavailable();
      if (change.phase === 'ready' && command.kind !== 'prepare') throw unavailable();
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
      (isDispatch || (command.kind === 'prepare' && change.phase === 'failed')) &&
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
