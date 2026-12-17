import { expect, it, vi } from 'vitest';
import { studioPreparation } from '@app/server/studio-preparation';
import { stagingUserHashOf } from '@app/server/skills-staging';
import { sha256Hex } from '@app/server/input-edits';
import { generateTaskStagingId, normalizeUploadedTaskFiles } from '@app/server/tasks-staging';
import { studioTaskRepo } from '@app/shared/studio-task-repo';
import { compileStudyTaskFiles } from '@app/server/assistant/study-task-files';
import type { DraftStudioTask } from '@app/server/assistant/routes';
import type { ProveForStudio } from '@app/server/studio-proof';
import type {
  StudioExperienceResponse,
  StudioOperationEventsResponse,
  StudioTaskReference,
} from '@app/shared/studio-operations';
import type { StudyTaskFilesProposal } from '@app/shared/assistant-types';
import { env, fixture, id, latch, prepare, proofId, user } from './studio-operation-fixture';

const submit = 'operations';
const review = 'operations/:op/tasks/:taskSlug';
const prove = (tasks: StudioTaskReference[]) => ({ revision: 4, command: { kind: 'prove', tasks } });
const marker = 'Synthetic signed charges for account 47';
const hidden = 'Private expected result for account 47';

const currentRepo = studioTaskRepo(id, sha256Hex(id));
const oldRepo = 'study-' + sha256Hex(id).slice(0, 32);
const refresh = (resumeFrom: string, taskSlugs = ['one', 'two']) => ({
  revision: 4,
  command: { kind: 'prepare', refreshTaskNames: true, taskSlugs },
  resumeFrom,
});

async function setup(slugs = ['one', 'two']) {
  const f = fixture();
  f.state.slugs = slugs;
  const { study } = (await f.dispatch<StudioExperienceResponse>('experience')).body;
  const staged = new Map<string, Buffer>();
  const reads: string[] = [];
  const root = '/Volumes/' + env.catalog + '/cap_evals/upload_inbox/_tasks_staging/' + stagingUserHashOf(user) + '/';
  const draft = (slug: string) =>
    compileStudyTaskFiles(study, slug, {
      instruction:
        marker + '. For case ' + slug + ', total signed entries in amounts.txt and write the sum to total.txt.',
      starterFiles: [{ path: 'amounts.txt', content: '7\n-2\n' }],
      solution: '#!/bin/bash\necho 5 > total.txt\n',
      weakSolution: '#!/bin/bash\necho 7 > total.txt\n',
      tests:
        '# ' +
        hidden +
        '\nimport unittest\nfrom pathlib import Path\nclass Charges(unittest.TestCase):\n    def test_total(self):\n        self.assertEqual(int(Path("total.txt").read_text()),7-2)\n',
      metricTests: [{ name: 'passes', tests: ['checks.test_task.Charges.test_total'] }],
    });
  const draftStudioTask = vi.fn<DraftStudioTask>((_req, _id, _revision, slug) => Promise.resolve(draft(slug)));
  const proveForStudio = vi.fn<ProveForStudio>((_req, { taskSlug }) =>
    Promise.resolve({ taskSlug, proofId, run: taskSlug === 'one' ? 101 : 102 })
  );
  function boot() {
    const deps = studioPreparation((_req, fn) => f.context.run(true, fn), env, {
      draftStudioTask,
      proveForStudio,
      reader: {
        listDir: (directory) => {
          f.access();
          const children = new Map<string, boolean>();
          for (const path of staged.keys()) {
            if (!path.startsWith(directory + '/')) continue;
            const [name, ...rest] = path.slice(directory.length + 1).split('/');
            children.set(name, rest.length > 0);
          }
          return Promise.resolve(
            [...children.entries()].map(([name, isDirectory]) => ({ path: directory + '/' + name, name, isDirectory }))
          );
        },
        getFile: (path) => {
          f.access();
          reads.push(path);
          return Promise.resolve(staged.get(path) ?? null);
        },
      },
      put: (path, bytes, opts) => {
        f.access();
        if (!path.startsWith(root) || staged.has(path) || opts?.overwrite !== false)
          throw new Error('Invalid staging write.');
        staged.set(path, bytes);
        return Promise.resolve();
      },
    });
    f.execute.mockImplementation(deps.execute);
    f.inspect.mockImplementation(deps.review!);
    return f.register();
  }
  const dispatch = boot();
  // Simulate a pre-upgrade worker. Keep the real journal, checksums, caller
  // paths and readback so the new worker has only the old receipts to go on.
  async function legacy(saved = slugs, edit = (toml: string) => toml, resumeFrom?: string) {
    f.execute.mockImplementationOnce(async ({ emit }) => {
      for (const taskSlug of slugs) {
        await emit({ phase: 'preparing', taskSlug });
        if (!saved.includes(taskSlug)) {
          await emit({ phase: 'failed', category: 'validation', taskSlug });
          continue;
        }
        const stagingId = generateTaskStagingId();
        const { files, taskChecksum } = normalizeUploadedTaskFiles(
          draft(taskSlug).files.map(({ path, content }) => ({
            path,
            bytes: Buffer.from(path === 'task.toml' ? edit(content.replace(currentRepo, oldRepo)) : content),
          }))
        );
        for (const { relPath, bytes } of files) staged.set(root + stagingId + '/' + relPath, bytes);
        await emit({ phase: 'ready', taskSlug, stagingId, taskChecksum });
      }
      return { status: saved.length === slugs.length ? 'ready' : 'failed' };
    });
    return (await dispatch(submit, { ...prepare, resumeFrom })).body.operation;
  }
  return { ...f, dispatch, legacy, boot, root, staged, reads, draft, draftStudioTask, proveForStudio };
}

it('renames a ready suite once, preserves the old bytes and proves only the newest receipts', async () => {
  const { dispatch, boot, legacy, staged, files, reads, root, draftStudioTask, proveForStudio } = await setup();
  const first = await legacy();
  const original = new Map(staged);
  const count = files.size;
  const other = boot();
  expect((await other<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBe(true);
  expect(reads.filter((path) => path.endsWith('/instruction.md'))).toHaveLength(1);
  expect((await dispatch(submit, prove(first.tasks))).code).toBe(409);
  expect((await dispatch(submit, refresh(first.operationId, ['one']))).code).toBe(409);
  expect(files.size).toBe(count);
  expect(staged).toEqual(original);
  const request = refresh(first.operationId);
  const pair = await Promise.all([
    dispatch(submit, request),
    other(submit, refresh(first.operationId, ['two', 'one'])),
  ]);
  expect(pair.map((r) => r.body.replayed).sort()).toEqual([false, true]);
  const next = pair.find((r) => !r.body.replayed)!.body.operation;
  expect(next.status).toBe('ready');
  expect(next.tasks).toHaveLength(2);
  expect(staged.size).toBe(original.size * 2);
  for (const [i, old] of first.tasks.entries()) {
    const replacement = next.tasks[i];
    expect(replacement.stagingId).not.toBe(old.stagingId);
    expect(replacement.taskChecksum).not.toBe(old.taskChecksum);
    for (const [path, bytes] of original) {
      if (!path.startsWith(root + old.stagingId + '/')) continue;
      expect(staged.get(path)).toEqual(bytes);
      expect(staged.get(path.replace(old.stagingId, replacement.stagingId))).toEqual(
        path.endsWith('/task.toml') ? Buffer.from(bytes.toString().replace(oldRepo, currentRepo)) : bytes
      );
    }
    expect((await other(review, undefined, { op: first.operationId, taskSlug: old.taskSlug })).code).toBe(200);
  }
  const read = boot();
  reads.length = 0;
  expect((await read<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBeUndefined();
  expect(reads).toEqual(next.tasks.map((t) => root + t.stagingId + '/task.toml'));
  expect((await read(submit, request)).body.replayed).toBe(true);
  expect((await read(submit, refresh(next.operationId))).code).toBe(409);
  expect(draftStudioTask).not.toHaveBeenCalled();
  expect((await read(submit, prove(first.tasks))).code).toBe(409);
  expect(proveForStudio).not.toHaveBeenCalled();
  expect((await read(submit, prove(next.tasks))).body.operation.status).toBe('submitted');
  expect(proveForStudio.mock.calls.map(([, input]) => input.stagingId)).toEqual(next.tasks.map((t) => t.stagingId));
});

it('refreshes five saved tasks and drafts only the three rejected tasks after an interrupted attempt', async () => {
  const slugs = Array.from({ length: 8 }, (_, i) => 'task-' + i);
  const { dispatch, legacy, boot, draftStudioTask, proveForStudio } = await setup(slugs);
  draftStudioTask.mockRejectedValueOnce(Object.assign(new Error(hidden), { timedOut: true }));
  const interrupted = (await dispatch(submit, prepare)).body.operation;
  expect(interrupted).toMatchObject({ version: 4, status: 'reconcile', tasks: [] });
  const first = await legacy([slugs[1], slugs[3], ...slugs.slice(5)], undefined, interrupted.operationId);
  expect(first).toMatchObject({ version: 18, status: 'failed' });
  expect(first.tasks).toHaveLength(5);
  expect(first.failures?.map((f) => f.category)).toEqual(['draft_invalid', 'draft_invalid', 'draft_invalid']);
  draftStudioTask.mockClear();
  const read = boot();
  expect((await read(submit, { ...prepare, resumeFrom: first.operationId })).code).toBe(409);
  expect((await read(submit, refresh(interrupted.operationId, slugs))).code).toBe(409);
  const result = await read(submit, refresh(first.operationId, slugs));
  expect(result.body.operation.status).toBe('ready');
  expect(result.body.operation.tasks.map((t) => t.taskSlug)).toEqual(slugs);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual([slugs[0], slugs[2], slugs[4]]);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it('continues only the untouched remainder of an existing legacy proof without renaming anything', async () => {
  const slugs = ['a', 'b', 'c', 'd'];
  const { legacy, inspect, execute, dispatch, boot, staged, draft, proveForStudio, draftStudioTask } =
    await setup(slugs);
  const first = await legacy();
  const [submitted, uncertain, untouched, outside] = first.tasks;
  const size = staged.size;
  // Seed the dispatch window of a worker that predates the namespace check.
  for (const ref of first.tasks) inspect.mockResolvedValueOnce(draft(ref.taskSlug));
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'proving', taskSlug: submitted.taskSlug });
    await emit({ phase: 'submitted', ...submitted, proofId, run: 101 });
    await emit({ phase: 'proving', taskSlug: uncertain.taskSlug });
    throw new Error('interrupted');
  });
  const batch = (await dispatch(submit, prove([submitted, uncertain, untouched]))).body.operation;
  expect(batch.status).toBe('reconcile');
  const read = boot();
  expect((await read<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBeUndefined();
  expect((await read(submit, refresh(first.operationId, slugs))).code).toBe(409);
  expect((await read(submit, prove([outside]))).code).toBe(409);
  for (const task of [submitted, uncertain, outside, { ...untouched, stagingId: generateTaskStagingId() }])
    expect((await read(submit, { ...prove([task]), resumeFrom: batch.operationId })).code).toBe(409);
  const resume = { ...prove([untouched]), resumeFrom: batch.operationId };
  const result = (await read(submit, resume)).body.operation;
  expect(result.status).toBe('submitted');
  expect((await read(submit, resume)).body.replayed).toBe(true);
  expect(proveForStudio.mock.calls.map(([, task]) => task)).toEqual([
    { ...untouched, operationId: result.operationId },
  ]);
  expect(draftStudioTask).not.toHaveBeenCalled();
  expect(staged.size).toBe(size);
});

it.each(['changed bytes', 'wrong namespace', 'extra metadata', 'duplicate name'])(
  'does not offer or execute a refresh for %s',
  async (reason) => {
    const { legacy, dispatch, root, files, staged, draftStudioTask } = await setup(['one']);
    const first = await legacy(['one'], (toml) => {
      if (reason === 'wrong namespace') return toml.replace(oldRepo, 'study-' + 'f'.repeat(32));
      if (reason === 'extra metadata') return toml + '# another setting\n';
      if (reason === 'duplicate name') return toml.replace('[task]', '[task]\nname = "' + oldRepo + '/one"');
      return toml;
    });
    if (reason === 'changed bytes') {
      expect((await dispatch<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBe(true);
      staged.set(root + first.tasks[0].stagingId + '/instruction.md', Buffer.from('different'));
    }
    const size = files.size;
    const old = new Map(staged);
    expect((await dispatch<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBeUndefined();
    expect((await dispatch(submit, refresh(first.operationId, ['one']))).code).toBe(409);
    expect(staged).toEqual(old);
    expect(files.size).toBe(size);
    expect(draftStudioTask).not.toHaveBeenCalled();
  }
);

it('resumes a partial refresh without copying the already upgraded package again', async () => {
  const names = ['a', 'b', 'c'];
  const { dispatch, legacy, boot, draftStudioTask, staged, draft } = await setup(names);
  const first = await legacy(['a', 'c']);
  draftStudioTask.mockRejectedValueOnce(Object.assign(new Error(hidden), { status: 429 }));
  const partial = (await dispatch(submit, refresh(first.operationId, names))).body.operation;
  expect(partial).toMatchObject({ status: 'failed', tasks: [{ taskSlug: 'a' }] });
  const read = boot();
  expect((await read<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBe(true);
  expect((await read(submit, prove(partial.tasks))).code).toBe(409);
  const next = (await read(submit, refresh(partial.operationId, names))).body.operation;
  expect(next.status).toBe('ready');
  expect(next.tasks.map((t) => t.taskSlug)).toEqual(['b', 'c']);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['b', 'b']);
  expect(staged.size).toBe(draft('a').files.length * 5);
});

it('offers recovery on any verified legacy task but checks the complete set before claiming', async () => {
  const { dispatch, legacy, staged, files, root, draftStudioTask } = await setup();
  const first = await legacy();
  staged.delete(root + first.tasks[0].stagingId + '/tests/test.sh');
  const size = files.size;
  expect((await dispatch<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBe(true);
  expect((await dispatch(submit, refresh(first.operationId))).code).toBe(409);
  expect(files.size).toBe(size);
  expect(draftStudioTask).not.toHaveBeenCalled();
});

it('does not publish or restage a replacement whose upload failed readback', async () => {
  const { dispatch, legacy, boot, staged, draftStudioTask } = await setup();
  const first = await legacy();
  const put = staged.set.bind(staged);
  vi.spyOn(staged, 'set').mockImplementation((key, bytes) =>
    put(key, key.endsWith('/instruction.md') ? Buffer.from('changed during upload') : bytes)
  );
  const failed = (await dispatch(submit, refresh(first.operationId))).body.operation;
  expect(failed).toMatchObject({ status: 'failed', tasks: [], failures: [{ taskSlug: 'one', category: 'staging' }] });
  const count = staged.size;
  const read = boot();
  expect((await read(submit, refresh(first.operationId))).body.replayed).toBe(true);
  expect((await read(submit, refresh(failed.operationId))).code).toBe(409);
  expect(staged.size).toBe(count);
  expect(draftStudioTask).not.toHaveBeenCalled();
});

it('stages verified outputs and recovers from a new app process without embedding drafts in activity', async () => {
  const { dispatch, boot, files, staged, draft, draftStudioTask, proveForStudio } = await setup();
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation.status).toBe('ready');
  expect(draftStudioTask.mock.calls.map((args) => args.slice(1, 4))).toEqual([
    [id, 4, 'one'],
    [id, 4, 'two'],
  ]);
  expect(staged.size).toBe(draft('one').files.length * 2);
  const read = boot();
  for (const taskSlug of ['one', 'two']) {
    const { body } = await read<StudyTaskFilesProposal>(review, undefined, { op: operation.operationId, taskSlug });
    expect(body.files).toHaveLength(draft(taskSlug).files.length);
    expect(body.files).toEqual(expect.arrayContaining(draft(taskSlug).files));
  }
  expect(proveForStudio).not.toHaveBeenCalled();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(2);
  const proof = await read(submit, prove(operation.tasks));
  expect(proof.body.operation).toMatchObject({ status: 'submitted', pendingRuns: [101, 102] });
  expect(proveForStudio.mock.calls.map((c) => c[1])).toEqual(
    operation.tasks.map((task) => ({ ...task, operationId: proof.body.operation.operationId }))
  );
  expect((await boot()(submit, prove(operation.tasks))).body.replayed).toBe(true);
  expect(proveForStudio).toHaveBeenCalledTimes(2);
  for (const bytes of files.values()) {
    expect(bytes.toString()).not.toContain(marker);
    expect(bytes.toString()).not.toContain(hidden);
    expect(bytes.toString()).not.toContain('test_total');
  }
});

it('keeps successful tasks across a partial draft failure and resumes only the missing work', async () => {
  const { dispatch, boot, draft, draftStudioTask, files } = await setup();
  draftStudioTask.mockResolvedValueOnce(draft('one')).mockRejectedValueOnce(new Error(hidden));
  const partial = (await dispatch(submit, prepare)).body.operation;
  expect(partial.status).toBe('failed');
  expect(partial.tasks.map((t) => t.taskSlug)).toEqual(['one']);
  const resumed = (await boot()(submit, { ...prepare, resumeFrom: partial.operationId })).body.operation;
  expect(resumed.status).toBe('ready');
  expect(resumed.tasks.map((t) => t.taskSlug)).toEqual(['two']);
  expect(draftStudioTask.mock.calls.map((c) => c[3])).toEqual(['one', 'two', 'two']);
  for (const bytes of files.values()) expect(bytes.toString()).not.toContain(hidden);
});

it('rechecks every staged file before submitting even the first proof', async () => {
  const { dispatch, staged, root, proveForStudio } = await setup();
  const { tasks, operationId } = (await dispatch(submit, prepare)).body.operation;
  staged.set(root + tasks[1].stagingId + '/instruction.md', Buffer.from('Changed after review.'));
  expect((await dispatch(review, undefined, { op: operationId, taskSlug: 'two' })).code).toBe(503);
  const reply = await dispatch(submit, prove(tasks));
  expect(reply.code).toBe(409);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it('refuses unreviewed checksums and does not trust stale or cross-study draft identities', async () => {
  const { dispatch, proveForStudio, draftStudioTask, draft, staged } = await setup();
  draftStudioTask.mockResolvedValueOnce({ ...draft('one'), studyId: 'another-study' });
  const failed = (await dispatch(submit, prepare)).body.operation;
  expect(failed.status).toBe('failed');
  expect(staged.size).toBe(0);
  const completed = (await dispatch(submit, { ...prepare, resumeFrom: failed.operationId })).body.operation;
  const reply = await dispatch(submit, prove(completed.tasks.map((t) => ({ ...t, taskChecksum: '0'.repeat(64) }))));
  expect(reply.code).toBe(409);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it('never stages output after the saved revision changes during a long draft', async () => {
  const { dispatch, state, draftStudioTask, staged, draft } = await setup();
  draftStudioTask.mockImplementationOnce(() => {
    state.revision++;
    return Promise.resolve(draft('one'));
  });
  const reply = await dispatch(submit, prepare);
  expect(reply.body.operation.status).not.toBe('ready');
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  expect(staged.size).toBe(0);
});

it('does not stage a long draft after a second app process cancels it', async () => {
  const { dispatch, register, draft, draftStudioTask, staged } = await setup();
  const start = latch(),
    resume = latch();
  draftStudioTask.mockImplementationOnce(async () => {
    start.release();
    await resume.wait;
    return draft('one');
  });
  const pending = dispatch(submit, prepare);
  await start.wait;
  const other = register();
  const [op] = (await other<StudioExperienceResponse>('experience')).body.operations;
  await other('operations/:op/cancel', { revision: 4, version: op.version }, { op: op.operationId });
  resume.release();
  expect((await pending).body.operation.status).toBe('cancelled');
  expect(staged.size).toBe(0);
});

it('waits for a locally refused slot, but never retries an upstream rate error or a dispatched turn', async () => {
  const { dispatch, draftStudioTask, draft } = await setup();
  const refusal = { status: 429, retryAfterSec: 1 };
  draftStudioTask
    .mockRejectedValueOnce(Object.assign(new Error('local'), refusal, { beforeStudioTurn: true }))
    .mockResolvedValueOnce(draft('one'))
    .mockRejectedValueOnce(Object.assign(new Error('upstream'), refusal));
  const result = await dispatch(submit, prepare);
  expect(result.body.operation.status).toBe('failed');
  expect(result.body.operation.tasks.map((t) => t.taskSlug)).toEqual(['one']);
  expect(draftStudioTask.mock.calls.map((c) => c[3])).toEqual(['one', 'one', 'two']);
});

const invalidDraft = () => Object.assign(new Error(hidden), { repairableDraft: true });

it('repairs only a confirmed validation failure and checkpoints the repair before dispatch', async () => {
  const { dispatch, draftStudioTask, staged, files, draft, proveForStudio } = await setup();
  draftStudioTask.mockRejectedValueOnce(invalidDraft()).mockImplementationOnce(() => {
    expect(staged.size).toBe(0);
    expect([...files.values()][files.size - 1].toString()).toContain('"phase":"repairing"');
    return Promise.resolve(draft('one'));
  });
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation.status).toBe('ready');
  expect(draftStudioTask.mock.calls.map((args) => [args[3], args[5]])).toEqual([
    ['one', false],
    ['one', true],
    ['two', false],
  ]);
  expect(operation.tasks).toHaveLength(2);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it('retains independent tasks, redacts validation failures and never resets the repair budget on resume', async () => {
  const { dispatch, boot, draftStudioTask, files, staged, draft } = await setup();
  draftStudioTask.mockRejectedValueOnce(invalidDraft()).mockRejectedValueOnce(invalidDraft());
  const { operation } = (await dispatch(submit, prepare)).body;
  const failures = [{ taskSlug: 'one', category: 'validation' }];
  expect(operation).toMatchObject({ status: 'failed', tasks: [{ taskSlug: 'two' }], failures });
  const read = boot();
  const page = await read<StudioOperationEventsResponse>('operations/:op/events', undefined, {
    op: operation.operationId,
  });
  expect(page.body.events.filter((e) => e.category)).toMatchObject(failures);
  const next = (await read(submit, { ...prepare, resumeFrom: operation.operationId })).body;
  expect(next.operation).toMatchObject({ status: 'failed', failures, tasks: [] });
  expect(draftStudioTask).toHaveBeenCalledTimes(3);
  expect(staged.size).toBe(draft('two').files.length);
  for (const bytes of files.values()) expect(bytes.toString()).not.toContain(hidden);
});

it('continues after a rejected draft without treating error text as permission to repair', async () => {
  const { dispatch, draftStudioTask } = await setup();
  draftStudioTask.mockRejectedValueOnce(new Error('repairableDraft: true'));
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation).toMatchObject({
    status: 'failed',
    failures: [{ taskSlug: 'one', category: 'generation' }],
    tasks: [{ taskSlug: 'two' }],
  });
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two']);
});

it('continues independent work after a confirmed file validation refusal and resumes only on explicit request', async () => {
  const { dispatch, draftStudioTask, boot } = await setup();
  draftStudioTask.mockRejectedValueOnce(
    Object.assign(new Error('No validated task proposal.'), { validationRejected: true })
  );
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation).toMatchObject({
    status: 'failed',
    tasks: [{ taskSlug: 'two' }],
    failures: [{ taskSlug: 'one', category: 'draft_invalid' }],
  });
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two']);
  const read = boot();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  const resume = { ...prepare, resumeFrom: operation.operationId };
  expect((await read(submit, resume)).body.operation.status).toBe('ready');
  expect((await read(submit, resume)).body.replayed).toBe(true);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two', 'one']);
});

it('can resume an earlier invalid draft after a different subset finished, without rerunning a saved case', async () => {
  const { dispatch, boot, draftStudioTask } = await setup();
  const invalid = () => Object.assign(new Error('No validated task proposal.'), { validationRejected: true });
  draftStudioTask.mockRejectedValueOnce(invalid()).mockRejectedValueOnce(invalid());
  const first = (await dispatch(submit, prepare)).body.operation;
  const oneCase = (name: string, resumeFrom: string) => ({
    ...prepare,
    command: { kind: 'prepare', taskSlugs: [name] },
    resumeFrom,
  });
  const second = (await boot()(submit, oneCase('two', first.operationId))).body.operation;
  expect(second.status).toBe('ready');
  const read = boot();
  expect((await read(submit, oneCase('one', first.operationId))).code).toBe(409);
  expect((await read(submit, oneCase('two', second.operationId))).code).toBe(409);
  const finish = oneCase('one', second.operationId);
  expect((await read(submit, finish)).body.operation.status).toBe('ready');
  expect((await read(submit, finish)).body.replayed).toBe(true);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two', 'two', 'one']);
});

it('never reuses a screened draft on resume', async () => {
  const { dispatch, boot, draftStudioTask } = await setup();
  draftStudioTask.mockRejectedValueOnce(
    Object.assign(new Error(hidden), { validationRejected: true, refusalKind: 'screening' })
  );
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation.failures).toEqual([{ taskSlug: 'one', category: 'screening' }]);
  await boot()(submit, { ...prepare, resumeFrom: operation.operationId });
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two']);
});

it('does not dispatch on an ambiguous repair write, even after restart', async () => {
  const { dispatch, boot, state, draftStudioTask } = await setup();
  state.lose = 3;
  draftStudioTask.mockRejectedValueOnce(invalidDraft());
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation).toMatchObject({ status: 'reconcile', failures: [{ taskSlug: 'one', category: 'uncertain' }] });
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  const next = await boot()(submit, { ...prepare, resumeFrom: operation.operationId });
  expect(next.body.operation).toMatchObject({ status: 'failed', tasks: [{ taskSlug: 'two' }] });
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two']);
});

it.each([
  [401, 'authorization'],
  [403, 'authorization'],
  [429, 'rate_limit'],
  [504, 'draft_interrupted'],
] as const)('stops on status %i even if a repair marker is present', async (status, category) => {
  const { dispatch, draftStudioTask, staged } = await setup();
  draftStudioTask.mockRejectedValueOnce(Object.assign(invalidDraft(), { status }));
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation.failures).toEqual([{ taskSlug: 'one', category }]);
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  expect(staged.size).toBe(0);
});

it('resumes the interrupted pre-staging task only on explicit continuation', async () => {
  const { dispatch, boot, draftStudioTask, staged } = await setup();
  draftStudioTask.mockRejectedValueOnce(Object.assign(new Error('No validated task proposal.'), { timedOut: true }));
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation).toMatchObject({
    status: 'reconcile',
    tasks: [],
    failures: [{ taskSlug: 'one', category: 'draft_interrupted' }],
  });
  expect(staged.size).toBe(0);
  const read = boot();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  const resume = { ...prepare, resumeFrom: operation.operationId };
  expect((await read(submit, resume)).body.operation.status).toBe('ready');
  expect((await read(submit, resume)).body.replayed).toBe(true);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'one', 'two']);
});

it('preserves saved cases and finishes untouched cases after an incomplete read-only draft', async () => {
  const slugs = Array.from({ length: 12 }, (_, i) => `case-${String(i + 1).padStart(2, '0')}`);
  const { dispatch, boot, draft, draftStudioTask, proveForStudio } = await setup(slugs);
  draftStudioTask.mockImplementation((_req, _id, _rev, slug) =>
    slug !== slugs[5]
      ? Promise.resolve(draft(slug))
      : Promise.reject(Object.assign(new Error('A draft was not proposed.'), { noTaskProposal: true }))
  );
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation).toMatchObject({
    status: 'failed',
    failures: [{ taskSlug: slugs[5], category: 'generation' }],
  });
  expect(operation.tasks.map((t: StudioTaskReference) => t.taskSlug)).toEqual(slugs.filter((s) => s !== slugs[5]));
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(slugs);
  expect((await boot()(submit, prepare)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(12);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it.each([401, 403, 429])('allows explicit continuation after a confirmed %i refusal', async (status) => {
  const { dispatch, boot, draftStudioTask } = await setup();
  draftStudioTask.mockRejectedValueOnce(Object.assign(new Error(hidden), { status }));
  const { operation } = (await dispatch(submit, prepare)).body;
  const read = boot();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  const next = await read(submit, { ...prepare, resumeFrom: operation.operationId });
  expect(next.body.operation.status).toBe('ready');
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'one', 'two']);
});

it.each([401, 403, 429, undefined])('keeps a failed repair blocked after restart (%s)', async (status) => {
  const { dispatch, boot, draftStudioTask } = await setup();
  draftStudioTask
    .mockRejectedValueOnce(invalidDraft())
    .mockRejectedValueOnce(Object.assign(new Error(hidden), { status }));
  const { operation } = (await dispatch(submit, prepare)).body;
  const failures = [{ taskSlug: 'one', category: 'repair_exhausted' }];
  expect(operation.failures).toEqual(failures);
  const read = boot();
  expect((await read<StudioExperienceResponse>('experience')).body.operations[0].failures).toEqual(failures);
  const next = await read(submit, { ...prepare, resumeFrom: operation.operationId });
  expect(next.body.operation.failures).toEqual(failures);
  expect(draftStudioTask.mock.calls.map((args) => [args[3], args[5]])).toEqual([
    ['one', false],
    ['one', true],
    ['two', false],
  ]);
});

it('rechecks authorization before a repair and stops if it has been withdrawn', async () => {
  const { dispatch, state, draftStudioTask, staged } = await setup();
  draftStudioTask.mockImplementationOnce(() => {
    state.allowed = false;
    return Promise.reject(invalidDraft());
  });
  expect((await dispatch(submit, prepare)).body.operation.status).toBe('reconcile');
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  expect(staged.size).toBe(0);
});

it('shares the local wait budget across the first draft and repair without falling back to a new turn', async () => {
  const { dispatch, draftStudioTask, staged } = await setup();
  const local = (retryAfterSec: number) =>
    Object.assign(new Error(hidden), { status: 429, beforeStudioTurn: true, retryAfterSec });
  draftStudioTask
    .mockRejectedValueOnce(local(1))
    .mockRejectedValueOnce(invalidDraft())
    .mockRejectedValueOnce(local(65));
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation.failures).toEqual([{ taskSlug: 'one', category: 'repair_exhausted' }]);
  expect(draftStudioTask.mock.calls.map((args) => args[5])).toEqual([false, false, true]);
  expect(staged.size).toBe(0);
});

it('honors cancellation during repair and resumes only untouched tasks on another process', async () => {
  const { dispatch, boot, draftStudioTask, draft, staged } = await setup();
  const start = latch();
  const resume = latch();
  draftStudioTask.mockRejectedValueOnce(invalidDraft()).mockImplementationOnce(async () => {
    start.release();
    await resume.wait;
    return draft('one');
  });
  const pending = dispatch(submit, prepare);
  await start.wait;
  const other = boot();
  const [op] = (await other<StudioExperienceResponse>('experience')).body.operations;
  expect(op.latestEvent.phase).toBe('repairing');
  await other('operations/:op/cancel', { revision: 4, version: op.version }, { op: op.operationId });
  resume.release();
  expect((await pending).body.operation.status).toBe('cancelled');
  expect(staged.size).toBe(0);
  const next = await other(submit, { ...prepare, resumeFrom: op.operationId });
  expect(next.body.operation).toMatchObject({
    status: 'failed',
    failures: [{ taskSlug: 'one', category: 'uncertain' }],
    tasks: [{ taskSlug: 'two' }],
  });
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'one', 'two']);
});
