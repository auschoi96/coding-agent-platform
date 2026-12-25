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
  StudioOperation,
  StudioOperationEventsResponse,
  StudioOperationProgress,
  StudioTaskReference,
} from '@app/shared/studio-operations';
import type { StudyTaskFilesProposal } from '@app/shared/assistant-types';
import {
  background,
  env,
  fixture,
  id,
  latch,
  prepare,
  prepareBatch,
  proofId,
  resumePreparation,
  user,
} from './studio-operation-fixture';

const submit = 'operations';
const review = 'operations/:op/tasks/:taskSlug';
const prove = (tasks: StudioTaskReference[]) => ({ revision: 4, command: { kind: 'prove', tasks } }) as const;
const marker = 'Synthetic signed charges for account 47';
const hidden = 'Private expected result for account 47';

const currentRepo = studioTaskRepo(id, sha256Hex(id));
const oldRepo = 'study-' + sha256Hex(id).slice(0, 32);
const refresh = (resumeFrom: string, taskSlugs = ['one', 'two']) =>
  ({
    revision: 4,
    command: { kind: 'prepare', refreshTaskNames: true, taskSlugs },
    resumeFrom,
  }) as const;

async function setup(slugs = ['one', 'two']) {
  const f = fixture(true);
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
  // Each paused response requires a fresh POST. A failure always returns to the test.
  async function prepareCases(request = prepare) {
    const steps: StudioOperation[] = [];
    for (;;) {
      const { code, body } = await boot()(submit, request);
      expect(code).toBe(200);
      expect(body.replayed).toBe(false);
      const last = body.operation;
      steps.push(last);
      if (last.status !== 'paused') return { steps, last, tasks: steps.flatMap((op) => op.tasks) };
      expect(last.tasks).toHaveLength(1);
      request = resumePreparation(last);
    }
  }
  async function resumeOnlyUntouched(operation: StudioOperation) {
    const read = boot();
    for (const selection of [['one'], ['one', 'two']])
      expect((await read(submit, resumePreparation(operation, selection))).code).toBe(409);
    const next = await read(submit, resumePreparation(operation, ['two']));
    expect(next.body.operation).toMatchObject({ status: 'ready', tasks: [{ taskSlug: 'two' }] });
  }
  // Pre-upgrade receipts use real caller paths, package bytes and checksums.
  function stage(taskSlug: string, edit = (toml: string) => toml) {
    const stagingId = generateTaskStagingId();
    const { files, taskChecksum } = normalizeUploadedTaskFiles(
      draft(taskSlug).files.map(({ path, content }) => ({
        path,
        bytes: Buffer.from(path === 'task.toml' ? edit(content) : content),
      }))
    );
    for (const { relPath, bytes } of files) staged.set(root + stagingId + '/' + relPath, bytes);
    return { taskSlug, stagingId, taskChecksum };
  }
  function legacy(saved = slugs, edit = (toml: string) => toml, resumeFrom?: string) {
    const progress: StudioOperationProgress[] = [];
    for (const taskSlug of slugs) {
      progress.push({ phase: 'preparing', taskSlug });
      if (saved.includes(taskSlug))
        progress.push({ phase: 'ready', ...stage(taskSlug, (toml) => edit(toml.replace(currentRepo, oldRepo))) });
      else progress.push({ phase: 'failed', category: 'validation', taskSlug });
    }
    return f.seedOperation(progress, saved.length === slugs.length ? 'ready' : 'failed', { resumeFrom });
  }
  return {
    ...f,
    study,
    dispatch,
    prepareCases,
    resumeOnlyUntouched,
    stage,
    legacy,
    boot,
    root,
    staged,
    reads,
    draft,
    draftStudioTask,
    proveForStudio,
  };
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
  expect((await dispatch(submit, refresh(first.operationId), { checkpoint: false })).code).toBe(409);
  expect(files.size).toBe(count);
  expect(staged).toEqual(original);
  const request = refresh(first.operationId);
  const pair = await Promise.all([
    dispatch(submit, request),
    other(submit, refresh(first.operationId, ['two', 'one'])),
  ]);
  expect(pair.map((r) => r.body.replayed).sort()).toEqual([false, true]);
  const next = pair.find((r) => !r.body.replayed)!.body.operation;
  expect(next).toMatchObject({ status: 'ready', version: 6 });
  const page = await other<StudioOperationEventsResponse>('operations/:op/events', undefined, { op: next.operationId });
  expect(page.body.events.map((e) => e.phase)).toEqual([
    'accepted',
    'preparing',
    'ready',
    'preparing',
    'ready',
    'ready',
  ]);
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
  expect((await read(submit, request, { checkpoint: false })).body.replayed).toBe(true);
  expect((await read(submit, refresh(next.operationId))).code).toBe(409);
  expect(draftStudioTask).not.toHaveBeenCalled();
  expect((await read(submit, prove(first.tasks))).code).toBe(409);
  expect(proveForStudio).not.toHaveBeenCalled();
  expect((await read(submit, prove(next.tasks))).body.operation.status).toBe('submitted');
  expect(proveForStudio.mock.calls.map(([, input]) => input.stagingId)).toEqual(next.tasks.map((t) => t.stagingId));
});

it('renames five saved tasks for free and requires separate preparation of the three rejected tasks', async () => {
  const slugs = Array.from({ length: 8 }, (_, i) => 'task-' + i);
  const { seedOperation, legacy, boot, prepareCases, draftStudioTask, proveForStudio } = await setup(slugs);
  const interrupted = await seedOperation(
    [
      { phase: 'preparing', taskSlug: slugs[0] },
      { phase: 'failed', taskSlug: slugs[0], category: 'uncertain' },
    ],
    'reconcile'
  );
  expect(interrupted).toMatchObject({ version: 4, status: 'reconcile', tasks: [] });
  const saved = [slugs[1], slugs[3], ...slugs.slice(5)];
  const missing = [slugs[0], slugs[2], slugs[4]];
  const first = await legacy(saved, undefined, interrupted.operationId);
  expect(first).toMatchObject({ version: 18, status: 'failed' });
  expect(first.tasks).toHaveLength(5);
  expect(first.failures?.map((f) => f.category)).toEqual(['draft_invalid', 'draft_invalid', 'draft_invalid']);
  const read = boot();
  expect((await read(submit, { ...prepare, resumeFrom: first.operationId })).code).toBe(409);
  expect((await read(submit, refresh(interrupted.operationId, slugs))).code).toBe(409);
  expect((await read(submit, refresh(first.operationId, saved))).code).toBe(409);
  const result = await read(submit, refresh(first.operationId, slugs));
  expect(result.body.operation).toMatchObject({ status: 'ready', version: 12 });
  expect(result.body.operation.tasks.map((t) => t.taskSlug)).toEqual(saved);
  expect(draftStudioTask).not.toHaveBeenCalled();
  expect((await read(submit, resumePreparation(result.body.operation, slugs))).code).toBe(409);
  const { steps, tasks } = await prepareCases(resumePreparation(result.body.operation, missing));
  expect(steps.map((op) => op.status)).toEqual(['paused', 'paused', 'ready']);
  expect(tasks.map((t) => t.taskSlug)).toEqual(missing);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(missing);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it('continues only the untouched remainder of an existing legacy proof without renaming anything', async () => {
  const slugs = ['a', 'b', 'c', 'd'];
  const { legacy, seedOperation, boot, staged, proveForStudio, draftStudioTask } = await setup(slugs);
  const first = await legacy();
  const [submitted, uncertain, untouched, outside] = first.tasks;
  const size = staged.size;
  // Seed the dispatch window of a worker that predates the namespace check.
  const batch = await seedOperation(
    [
      { phase: 'proving', taskSlug: submitted.taskSlug },
      { phase: 'submitted', ...submitted, proofId, run: 101 },
      { phase: 'proving', taskSlug: uncertain.taskSlug },
    ],
    'reconcile',
    prove([submitted, uncertain, untouched])
  );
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
  const { seedOperation, stage, legacy, boot, draftStudioTask, staged, draft } = await setup(names);
  const first = await legacy(['a', 'c']);
  // Old refreshes could also try to draft missing cases.
  const partial = await seedOperation(
    [
      { phase: 'preparing', taskSlug: 'a' },
      { phase: 'ready', ...stage('a') },
      { phase: 'preparing', taskSlug: 'b' },
      { phase: 'failed', taskSlug: 'b', category: 'rate_limit' },
    ],
    'failed',
    refresh(first.operationId, names)
  );
  expect(partial).toMatchObject({ status: 'failed', tasks: [{ taskSlug: 'a' }] });
  const read = boot();
  expect((await read<StudioExperienceResponse>('experience')).body.refreshTaskNames).toBe(true);
  expect((await read(submit, prove(partial.tasks))).code).toBe(409);
  const next = (await read(submit, refresh(partial.operationId, names))).body.operation;
  expect(next.status).toBe('ready');
  expect(next.tasks.map((t) => t.taskSlug)).toEqual(['c']);
  expect(draftStudioTask).not.toHaveBeenCalled();
  const missing = (await read(submit, resumePreparation(next, ['b']))).body.operation;
  expect(missing).toMatchObject({ status: 'ready', tasks: [{ taskSlug: 'b' }] });
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['b']);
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
  const { prepareCases, boot, files, staged, draft, draftStudioTask, proveForStudio } = await setup();
  const { steps, tasks } = await prepareCases();
  expect(steps.map((op) => op.status)).toEqual(['paused', 'ready']);
  expect(draftStudioTask.mock.calls.map((args) => args.slice(1, 4))).toEqual([
    [id, 4, 'one'],
    [id, 4, 'two'],
  ]);
  expect(staged.size).toBe(draft('one').files.length * 2);
  const read = boot();
  for (const operation of steps) {
    const [task] = operation.tasks;
    const { taskSlug } = task;
    const page = await read<StudioOperationEventsResponse>('operations/:op/events', undefined, {
      op: operation.operationId,
    });
    expect(page.body.events).toMatchObject([
      { phase: 'accepted' },
      { phase: 'preparing', taskSlug },
      { phase: 'staging', ...task },
      { phase: 'ready', ...task },
      { phase: operation.status },
    ]);
    const { body } = await read<StudyTaskFilesProposal>(review, undefined, { op: operation.operationId, taskSlug });
    expect(body.files).toHaveLength(draft(taskSlug).files.length);
    expect(body.files).toEqual(expect.arrayContaining(draft(taskSlug).files));
  }
  expect(proveForStudio).not.toHaveBeenCalled();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(2);
  const proof = await read(submit, prove(tasks), { checkpoint: false });
  expect(proof.body.operation).toMatchObject({ status: 'submitted', pendingRuns: [101, 102] });
  expect(proveForStudio.mock.calls.map((c) => c[1])).toEqual(
    tasks.map((task) => ({ ...task, operationId: proof.body.operation.operationId }))
  );
  expect((await boot()(submit, prove(tasks))).body.replayed).toBe(true);
  expect(proveForStudio).toHaveBeenCalledTimes(2);
  for (const bytes of files.values()) {
    expect(bytes.toString()).not.toContain(marker);
    expect(bytes.toString()).not.toContain(hidden);
    expect(bytes.toString()).not.toContain('test_total');
  }
});

it('keeps successful tasks across a partial draft failure and resumes only the missing work', async () => {
  const { prepareCases, boot, draft, draftStudioTask, files } = await setup();
  draftStudioTask.mockResolvedValueOnce(draft('one')).mockRejectedValueOnce(new Error(hidden));
  const { last, tasks } = await prepareCases();
  expect(last).toMatchObject({ status: 'failed', tasks: [], failures: [{ taskSlug: 'two', category: 'generation' }] });
  expect(tasks.map((t) => t.taskSlug)).toEqual(['one']);
  expect((await boot()(submit, resumePreparation(last, ['one', 'two']))).code).toBe(409);
  const resumed = (await boot()(submit, resumePreparation(last, ['two']))).body.operation;
  expect(resumed.status).toBe('ready');
  expect(resumed.tasks.map((t) => t.taskSlug)).toEqual(['two']);
  expect(draftStudioTask.mock.calls.map((c) => c[3])).toEqual(['one', 'two', 'two']);
  for (const bytes of files.values()) expect(bytes.toString()).not.toContain(hidden);
});

it.each(['z--last', 'z-last-'])('recovers %s on the locked revision after 13 cases were saved', async (taskSlug) => {
  const saved = Array.from({ length: 13 }, (_, i) => 'case-' + String(i + 1).padStart(2, '0'));
  const f = await setup([...saved, taskSlug]);
  // An older compiler rejected the final proposal before staging it.
  const history: StudioOperationProgress[] = [];
  for (const slug of saved) {
    history.push({ phase: 'preparing', taskSlug: slug }, { phase: 'ready', ...f.stage(slug) });
  }
  history.push({ phase: 'preparing', taskSlug }, { phase: 'failed', taskSlug, category: 'validation' });
  const prior = await f.seedOperation(history, 'failed');
  expect(prior.failures).toEqual([{ taskSlug, category: 'draft_invalid' }]);
  const original = new Map(f.staged);

  const resumed = await f.runBatch(prepareBatch(f.study, [taskSlug], f.state.now, prior));
  expect(resumed).toMatchObject({ status: 'ready', revision: prior.revision, tasks: [{ taskSlug }] });
  expect(f.draftStudioTask.mock.calls.map((args) => args[3])).toEqual([taskSlug]);
  for (const [path, bytes] of original) expect(f.staged.get(path)).toEqual(bytes);
  const read = f.boot();
  const { operations } = (await read<StudioExperienceResponse>('experience')).body;
  expect(operations.flatMap((op) => op.tasks)).toEqual([...resumed.tasks, ...prior.tasks]);
  const { body } = await read<StudyTaskFilesProposal>(review, undefined, { op: resumed.operationId, taskSlug });
  expect(body.files.find((file) => file.path === 'task.toml')?.content).toContain(
    `name = "${currentRepo}/${taskSlug}"`
  );
  expect(body).toEqual(f.draft(taskSlug));
  expect(f.proveForStudio).not.toHaveBeenCalled();
});

it('allows explicit proof retry when authorization expires after proving is recorded but before dispatch', async () => {
  const { dispatch, boot, state, files, proveForStudio } = await setup(['one']);
  const request = prove((await dispatch(submit, prepare)).body.operation.tasks);
  const put = files.set.bind(files);
  const write = vi.spyOn(files, 'set').mockImplementation((path, bytes) => {
    const saved = put(path, bytes);
    if (bytes.includes('"phase":"proving"')) state.user = '';
    return saved;
  });
  const { operation } = (await dispatch(submit, request)).body;
  write.mockRestore();
  state.user = user;
  const read = boot();
  const page = await read<StudioOperationEventsResponse>('operations/:op/events', undefined, {
    op: operation.operationId,
  });
  expect(page.body.events.slice(1, 3)).toMatchObject([
    { phase: 'proving', taskSlug: 'one' },
    { phase: 'failed', taskSlug: 'one', category: 'authorization' },
  ]);
  expect((await read(submit, request)).body.replayed).toBe(true);
  expect(proveForStudio).not.toHaveBeenCalled();
  const retry = { ...request, resumeFrom: operation.operationId };
  expect((await read(submit, retry)).body.operation).toMatchObject({ status: 'submitted', pendingRuns: [101] });
  expect((await read(submit, retry)).body.replayed).toBe(true);
  expect(proveForStudio).toHaveBeenCalledTimes(1);
});

it('blocks explicit proof retry when the dispatch response was lost', async () => {
  const { dispatch, boot, proveForStudio } = await setup(['one']);
  const request = prove((await dispatch(submit, prepare)).body.operation.tasks);
  proveForStudio.mockRejectedValueOnce(new TypeError('Lost dispatch response'));
  const { operation } = (await dispatch(submit, request)).body;
  expect(operation.status).toBe('reconcile');
  const read = boot();
  expect((await read(submit, request)).body.replayed).toBe(true);
  expect((await read(submit, { ...request, resumeFrom: operation.operationId })).code).toBe(409);
  expect(proveForStudio).toHaveBeenCalledTimes(1);
});

it('rechecks every staged file before submitting even the first proof', async () => {
  const { dispatch, prepareCases, staged, root, proveForStudio } = await setup();
  const { tasks, last } = await prepareCases();
  staged.set(root + tasks[1].stagingId + '/instruction.md', Buffer.from('Changed after review.'));
  expect((await dispatch(review, undefined, { op: last.operationId, taskSlug: 'two' })).code).toBe(503);
  const reply = await dispatch(submit, prove(tasks));
  expect(reply.code).toBe(409);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it('rejects a cross-study draft and allows only untouched cases on resume', async () => {
  const { dispatch, resumeOnlyUntouched, draftStudioTask, draft, staged } = await setup();
  draftStudioTask.mockResolvedValueOnce({ ...draft('one'), studyId: 'another-study' });
  const failed = (await dispatch(submit, prepare)).body.operation;
  expect(failed).toMatchObject({ status: 'failed', failures: [{ taskSlug: 'one', category: 'identity' }] });
  expect(staged.size).toBe(0);
  await resumeOnlyUntouched(failed);
  expect(draftStudioTask.mock.calls.map((c) => c[3])).toEqual(['one', 'two']);
});

it('refuses unreviewed checksums before starting proof', async () => {
  const { dispatch, prepareCases, proveForStudio } = await setup();
  const { tasks } = await prepareCases();
  expect(tasks).toHaveLength(2);
  const reply = await dispatch(submit, prove(tasks.map((t) => ({ ...t, taskChecksum: '0'.repeat(64) }))));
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
  const first = (await dispatch(submit, prepare)).body.operation;
  expect(first).toMatchObject({ status: 'paused', tasks: [{ taskSlug: 'one' }] });
  const result = await dispatch(submit, resumePreparation(first));
  expect(result.body.operation).toMatchObject({
    status: 'failed',
    tasks: [],
    failures: [{ taskSlug: 'two', category: 'rate_limit' }],
  });
  expect(draftStudioTask.mock.calls.map((c) => c[3])).toEqual(['one', 'one', 'two']);
});

const invalidDraft = () => Object.assign(new Error(hidden), { repairableDraft: true });

it('shares one approved repair across the selection and completes independent cases without extra turns', async () => {
  const names = ['case-a', 'case-b', 'case-c'];
  const f = await setup(names);
  f.draftStudioTask
    .mockRejectedValueOnce(invalidDraft())
    .mockResolvedValueOnce(f.draft(names[0]))
    .mockRejectedValueOnce(invalidDraft());
  const op = await f.runBatch(prepareBatch(f.study, names, f.state.now, undefined, { maxRepairs: 1 }));
  expect(op).toMatchObject({
    status: 'failed',
    batch: { draftIntents: 3, repairIntents: 1, maxRepairs: 1 },
    remainingTaskSlugs: ['case-b'],
    failures: [{ taskSlug: 'case-b', category: 'draft_invalid' }],
  });
  expect(op.tasks.map((task) => task.taskSlug)).toEqual(['case-a', 'case-c']);
  expect(f.draftStudioTask.mock.calls.map((call) => [call[3], call[5]])).toEqual([
    ['case-a', false],
    ['case-a', true],
    ['case-b', false],
    ['case-c', false],
  ]);
  f.draftStudioTask.mockRejectedValueOnce(invalidDraft());
  const retry = await f.runBatch(prepareBatch(f.study, ['case-b'], f.state.now, op));
  expect(retry).toMatchObject({ status: 'failed', batch: { draftIntents: 1, repairIntents: 0 } });
  expect(f.draftStudioTask).toHaveBeenCalledTimes(5);
  expect(f.proveForStudio).not.toHaveBeenCalled();
});

it('requires a separate retry decision for the exact case after an ambiguous batch charge', async () => {
  const f = await setup();
  f.draftStudioTask.mockRejectedValueOnce(new Error(hidden));
  const request = prepareBatch(f.study, f.state.slugs, f.state.now);
  const op = await f.runBatch(request);
  expect(op).toMatchObject({
    status: 'reconcile',
    batch: { draftIntents: 1, repairIntents: 0 },
    failures: [{ taskSlug: 'one', category: 'draft_interrupted' }],
    remainingTaskSlugs: ['one', 'two'],
  });
  const post = (body: ReturnType<typeof prepareBatch>) => f.boot()(submit, body, background);
  expect((await post(request)).body).toEqual({ replayed: true, operation: op });
  for (const retryTaskSlugs of [undefined, ['two'], ['one', 'two']]) {
    const fresh = prepareBatch(f.study, f.state.slugs, f.state.now, op, { retryTaskSlugs });
    expect((await post(fresh)).code).toBe(409);
  }
  expect(f.draftStudioTask).toHaveBeenCalledTimes(1);
  expect(f.staged.size).toBe(0);
  const sibling = await f.runBatch(prepareBatch(f.study, ['two'], f.state.now, op));
  expect(sibling.status).toBe('ready');
  expect((await post(prepareBatch(f.study, ['one'], f.state.now, sibling))).code).toBe(409);
  const reviewed = prepareBatch(f.study, ['one'], f.state.now, sibling, { retryTaskSlugs: ['one'] });
  expect((await f.runBatch(reviewed)).status).toBe('ready');
  expect((await post(reviewed)).body.replayed).toBe(true);
  expect(f.draftStudioTask.mock.calls.map((call) => call[3])).toEqual(['one', 'two', 'one']);
  for (const bytes of f.files.values()) expect(bytes.toString()).not.toContain(hidden);
});

it('does not reset a spent repair on fresh batch authorization', async () => {
  const f = await setup();
  f.draftStudioTask.mockRejectedValueOnce(invalidDraft()).mockRejectedValueOnce(new TypeError(hidden));
  const op = await f.runBatch(prepareBatch(f.study, f.state.slugs, f.state.now, undefined, { maxRepairs: 1 }));
  expect(op).toMatchObject({
    status: 'reconcile',
    batch: { draftIntents: 1, repairIntents: 1 },
    failures: [{ taskSlug: 'one', category: 'uncertain' }],
  });
  for (const retryTaskSlugs of [undefined, ['one']]) {
    const fresh = prepareBatch(f.study, ['one'], f.state.now, op, { retryTaskSlugs, maxRepairs: 1 });
    expect((await f.boot()(submit, fresh, background)).code).toBe(409);
  }
  expect((await f.runBatch(prepareBatch(f.study, ['two'], f.state.now, op))).status).toBe('ready');
  expect(f.draftStudioTask.mock.calls.map((call) => call[3])).toEqual(['one', 'one', 'two']);
});

it('preserves an explicit retry decision if the worker stops after logging an uncertain turn', async () => {
  const f = await setup();
  const put = f.deps.putVolumeFile!;
  f.deps.putVolumeFile = async (...args) => {
    await put(...args);
    if (f.files.size === 3) f.state.now += 16 * 60_000;
  };
  f.draftStudioTask.mockRejectedValueOnce(new TypeError(hidden));
  const op = await f.runBatch(prepareBatch(f.study, f.state.slugs, f.state.now));
  expect(op).toMatchObject({
    status: 'reconcile',
    version: 3,
    failures: [{ taskSlug: 'one', category: 'draft_interrupted' }],
  });
  const retry = prepareBatch(f.study, f.state.slugs, f.state.now, op, { retryTaskSlugs: ['one'] });
  expect((await f.runBatch(retry)).status).toBe('ready');
  expect(f.draftStudioTask.mock.calls.map((call) => call[3])).toEqual(['one', 'one', 'two']);
});

it.each([
  { status: 429, retryAfterSec: 1 },
  { status: 429, beforeStudioTurn: true, retryAfterSec: 66 },
])('stops the entire batch at a rate limit without an authorized local wait %j', async (refusal) => {
  const f = await setup();
  f.draftStudioTask.mockRejectedValueOnce(Object.assign(invalidDraft(), refusal));
  const op = await f.runBatch(prepareBatch(f.study, f.state.slugs, f.state.now, undefined, { maxRepairs: 2 }));
  expect(op).toMatchObject({
    status: 'failed',
    failures: [{ taskSlug: 'one', category: 'rate_limit' }],
    batch: { draftIntents: 1, repairIntents: 0 },
  });
  expect(f.draftStudioTask).toHaveBeenCalledTimes(1);
  expect(f.staged.size).toBe(0);
});

it('checks for a remote cancellation before leaving a local limiter wait', async () => {
  const f = await setup();
  const waiting = latch();
  f.draftStudioTask.mockImplementationOnce(() => {
    waiting.release();
    return Promise.reject(Object.assign(new Error(hidden), { status: 429, beforeStudioTurn: true, retryAfterSec: 1 }));
  });
  const request = prepareBatch(f.study, f.state.slugs, f.state.now);
  const accepted = await f.dispatch(submit, request, background);
  expect(accepted.code).toBe(202);
  await waiting.wait;
  const other = f.boot();
  const [running] = (await other<StudioExperienceResponse>('experience')).body.operations;
  const stopped = await other(
    'operations/:op/cancel',
    { revision: running.revision, version: running.version },
    { op: running.operationId }
  );
  expect(stopped.body.operation.status).toBe('cancelled');
  await Promise.allSettled([f.execute.mock.results[0].value]);
  expect(f.draftStudioTask).toHaveBeenCalledTimes(1);
  expect(f.staged.size).toBe(0);
});

it('stops on a same-version journal rewrite while a batch draft is in flight', async () => {
  const f = await setup();
  f.draftStudioTask.mockImplementationOnce(() => {
    const [path, bytes] = [...f.files.entries()][1];
    const snapshot = JSON.parse(bytes.toString()) as { records: { log: { at: string }[] }[] };
    snapshot.records[0].log[0].at = new Date(f.state.now - 1).toISOString();
    f.files.set(path, Buffer.from(JSON.stringify(snapshot)));
    return Promise.resolve(f.draft('one'));
  });
  const op = await f.runBatch(prepareBatch(f.study, f.state.slugs, f.state.now));
  expect(op).toMatchObject({ status: 'reconcile', tasks: [], remainingTaskSlugs: f.state.slugs });
  expect(f.draftStudioTask).toHaveBeenCalledTimes(1);
  expect(f.staged.size).toBe(0);
});

it('stops on approval expiry during drafting even while the worker lease would otherwise be valid', async () => {
  const f = await setup();
  const expiresAt = new Date(f.state.now + 60_000).toISOString();
  f.draftStudioTask.mockImplementationOnce(() => {
    f.state.now += 60_000;
    return Promise.resolve(f.draft('one'));
  });
  const request = prepareBatch(f.study, f.state.slugs, f.state.now, undefined, { expiresAt });
  const op = await f.runBatch(request);
  expect(op).toMatchObject({
    status: 'reconcile',
    leaseExpiresAt: null,
    latestEvent: { phase: 'preparing' },
    failures: [{ taskSlug: 'one', category: 'draft_interrupted' }],
  });
  expect((await f.boot()(submit, request, background)).body.replayed).toBe(true);
  expect(f.staged.size).toBe(0);
  expect(f.draftStudioTask).toHaveBeenCalledTimes(1);
});

it.each([2, 30])('aborts an in-flight turn at the earlier of its lease or %i minute approval', async (minutes) => {
  const f = await setup();
  const started = latch();
  const expiresAt = new Date(f.state.now + minutes * 60_000).toISOString();
  const limit = Math.min(minutes, 15) * 60_000;
  f.draftStudioTask.mockImplementationOnce((_req, _id, _revision, _slug, signal) => {
    started.release();
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    });
  });
  vi.useFakeTimers();
  try {
    const request = prepareBatch(f.study, f.state.slugs, f.state.now, undefined, { expiresAt });
    expect((await f.dispatch(submit, request, background)).code).toBe(202);
    await started.wait;
    const signal = f.draftStudioTask.mock.calls[0][4];
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(signal.aborted).toBe(false);
    f.state.now += limit;
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const [op] = (await f.boot()<StudioExperienceResponse>('experience')).body.operations;
    expect(op).toMatchObject({ status: 'reconcile', remainingTaskSlugs: ['one', 'two'] });
    expect(f.staged.size).toBe(0);
    expect(f.draftStudioTask).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { allowed: false },
  { user: 'other@example.invalid' },
  { goal: 'Return the total before refunds.' },
  { revision: 5 },
  { ambiguous: true },
])('rechecks authorization and exact study after recording model intent %j', async (change) => {
  const f = await setup();
  const put = f.deps.putVolumeFile!;
  const saved = { ...f.state };
  f.deps.putVolumeFile = async (...args) => {
    await put(...args);
    if (f.files.size === 2) Object.assign(f.state, change);
  };
  const request = prepareBatch(f.study, f.state.slugs, f.state.now);
  const accepted = await f.boot()(submit, request, background);
  expect(accepted.code).toBe(202);
  await vi.waitFor(() => expect(f.files.size).toBe(3));
  Object.assign(f.state, saved);
  const [op] = (await f.boot()<StudioExperienceResponse>('experience')).body.operations;
  expect(op).toMatchObject({ status: 'reconcile', remainingTaskSlugs: ['one', 'two'] });
  expect(f.draftStudioTask).not.toHaveBeenCalled();
  expect(f.staged.size).toBe(0);
});

it('recovers an old lost checkpoint after the untouched subset finished, without overwriting any files', async () => {
  const { seedOperation, stage, prepareCases, boot, draftStudioTask, staged, proveForStudio } = await setup([
    'one',
    'two',
    'three',
    'z',
  ]);
  // Old worker lost all further user-scoped writes during the second draft.
  const first = await seedOperation(
    [
      { phase: 'preparing', taskSlug: 'one' },
      { phase: 'ready', ...stage('one') },
      { phase: 'preparing', taskSlug: 'three' },
    ],
    'expired'
  );
  expect(first.status).toBe('reconcile');
  expect(first.failures).toEqual([{ taskSlug: 'three', category: 'uncertain' }]);
  const { last: latest } = await prepareCases(resumePreparation(first, ['two', 'z']));
  const snapshot = (await boot()<StudioExperienceResponse>('experience')).body;
  expect(snapshot.replaceableDrafts).toEqual(['three']);
  expect(snapshot.operations[0].status).toBe('ready');
  const before = new Map(staged);
  const request = {
    revision: 4,
    command: { kind: 'prepare', taskSlugs: ['three'], replaceUnconfirmed: true },
    resumeFrom: latest.operationId,
  };
  for (const wrong of [
    resumePreparation(latest, ['three']),
    { ...request, resumeFrom: first.operationId },
    { ...request, command: { ...request.command, taskSlugs: ['two'] } },
    { ...request, command: { ...request.command, taskSlugs: ['three', 'z'] } },
    { ...request, command: { ...request.command, refreshTaskNames: true } },
    { ...request, resumeFrom: undefined },
  ])
    expect((await boot()(submit, wrong)).code).toBe(409);
  expect((await boot()(submit, request, { checkpoint: false })).code).toBe(409);
  expect(staged).toEqual(before);
  const pair = await Promise.all([boot()(submit, request), boot()(submit, request)]);
  expect(pair.filter((x) => x.body.replayed === false)).toHaveLength(1);
  expect((await boot()(submit, request)).body.replayed).toBe(true);
  expect(draftStudioTask.mock.calls.map((c) => c[3])).toEqual(['two', 'z', 'three']);
  const result = (await boot()<StudioExperienceResponse>('experience')).body;
  expect(result.replaceableDrafts).toBeUndefined();
  expect(result.operations[0]).toMatchObject({ replacedDraft: 'three', status: 'ready' });
  expect(
    result.operations
      .flatMap((o) => o.tasks)
      .map((t) => t.taskSlug)
      .sort()
  ).toEqual(['one', 'three', 'two', 'z']);
  expect(proveForStudio).not.toHaveBeenCalled();
  for (const [p, b] of before) expect(staged.get(p)).toEqual(b);
});

it('repairs only a confirmed validation failure and checkpoints the repair before dispatch', async () => {
  const { dispatch, prepareCases, draftStudioTask, staged, files, draft, proveForStudio } = await setup();
  draftStudioTask.mockRejectedValueOnce(invalidDraft()).mockImplementationOnce(() => {
    expect(staged.size).toBe(0);
    expect([...files.values()][files.size - 1].toString()).toContain('"phase":"repairing"');
    return Promise.resolve(draft('one'));
  });
  const { steps, tasks } = await prepareCases();
  const page = await dispatch<StudioOperationEventsResponse>('operations/:op/events', undefined, {
    op: steps[0].operationId,
  });
  expect(page.body.events).toMatchObject([
    { phase: 'accepted' },
    { phase: 'preparing', taskSlug: 'one' },
    { phase: 'repairing', taskSlug: 'one' },
    { phase: 'staging', ...tasks[0] },
    { phase: 'ready', ...tasks[0] },
    { phase: 'paused' },
  ]);
  expect(draftStudioTask.mock.calls.map((args) => [args[3], args[5]])).toEqual([
    ['one', false],
    ['one', true],
    ['two', false],
  ]);
  expect(tasks).toHaveLength(2);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it('retains independent tasks, redacts validation failures and never resets the repair budget on resume', async () => {
  const { dispatch, boot, resumeOnlyUntouched, draftStudioTask, files, staged, draft } = await setup();
  draftStudioTask.mockRejectedValueOnce(invalidDraft()).mockRejectedValueOnce(invalidDraft());
  const { operation } = (await dispatch(submit, prepare)).body;
  const failures = [{ taskSlug: 'one', category: 'validation' }];
  expect(operation).toMatchObject({ status: 'failed', tasks: [], failures });
  const read = boot();
  const page = await read<StudioOperationEventsResponse>('operations/:op/events', undefined, {
    op: operation.operationId,
  });
  expect(page.body.events.filter((e) => e.category)).toMatchObject(failures);
  await resumeOnlyUntouched(operation);
  expect((await read<StudioExperienceResponse>('experience')).body.operations[1].failures).toEqual(failures);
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
    tasks: [],
  });
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  expect((await dispatch(submit, resumePreparation(operation, ['two']))).body.operation.status).toBe('ready');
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
    tasks: [],
    failures: [{ taskSlug: 'one', category: 'draft_invalid' }],
  });
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  const read = boot();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  const second = (await read(submit, resumePreparation(operation, ['two']))).body.operation;
  expect(second.tasks).toMatchObject([{ taskSlug: 'two' }]);
  const resume = resumePreparation(second, ['one']);
  expect((await read(submit, resume)).body.operation.status).toBe('ready');
  expect((await read(submit, resume)).body.replayed).toBe(true);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two', 'one']);
});

it('can resume an earlier invalid draft after a different subset finished, without rerunning a saved case', async () => {
  const { dispatch, boot, draftStudioTask } = await setup();
  const invalid = () => Object.assign(new Error('No validated task proposal.'), { validationRejected: true });
  draftStudioTask.mockRejectedValueOnce(invalid()).mockRejectedValueOnce(invalid());
  const first = (await dispatch(submit, prepare)).body.operation;
  const failed = (await boot()(submit, resumePreparation(first, ['two']))).body.operation;
  expect(failed.failures).toEqual([{ taskSlug: 'two', category: 'draft_invalid' }]);
  const second = (await boot()(submit, resumePreparation(failed, ['two']))).body.operation;
  expect(second.status).toBe('ready');
  const read = boot();
  expect((await read(submit, resumePreparation(first, ['one']))).code).toBe(409);
  expect((await read(submit, resumePreparation(second, ['two']))).code).toBe(409);
  const finish = resumePreparation(second, ['one']);
  expect((await read(submit, finish)).body.operation.status).toBe('ready');
  expect((await read(submit, finish)).body.replayed).toBe(true);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two', 'two', 'one']);
});

it('never reuses a screened draft on resume', async () => {
  const { dispatch, resumeOnlyUntouched, draftStudioTask } = await setup();
  draftStudioTask.mockRejectedValueOnce(
    Object.assign(new Error(hidden), { validationRejected: true, refusalKind: 'screening' })
  );
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation.failures).toEqual([{ taskSlug: 'one', category: 'screening' }]);
  await resumeOnlyUntouched(operation);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'two']);
});

it('does not dispatch on an ambiguous repair write, even after restart', async () => {
  const { dispatch, resumeOnlyUntouched, state, draftStudioTask } = await setup();
  state.lose = 3;
  draftStudioTask.mockRejectedValueOnce(invalidDraft());
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(operation).toMatchObject({ status: 'reconcile', failures: [{ taskSlug: 'one', category: 'uncertain' }] });
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  await resumeOnlyUntouched(operation);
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

it('requires explicit resume when the staging intent write fails before any upload', async () => {
  const { dispatch, boot, files, staged, draftStudioTask } = await setup(['one']);
  const put = files.set.bind(files);
  const write = vi.spyOn(files, 'set').mockImplementation((path, bytes) => {
    if (bytes.includes('"phase":"staging"')) throw new Error(hidden);
    return put(path, bytes);
  });
  const { operation } = (await dispatch(submit, prepare)).body;
  expect(write.mock.calls.some(([, bytes]) => bytes.includes('"phase":"staging"'))).toBe(true);
  write.mockRestore();
  expect(operation.failures).toEqual([{ taskSlug: 'one', category: 'draft_interrupted' }]);
  const read = boot();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  expect((await read<StudioExperienceResponse>('experience')).body.pendingUploads).toBeUndefined();
  expect(staged.size).toBe(0);
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  const retry = resumePreparation(operation, ['one']);
  expect((await read(submit, retry)).body.operation).toMatchObject({ status: 'ready', tasks: [{ taskSlug: 'one' }] });
  expect((await read(submit, retry)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(2);
});

it('resumes the interrupted pre-staging task only on explicit continuation', async () => {
  const { dispatch, boot, prepareCases, draftStudioTask, staged } = await setup();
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
  const resume = resumePreparation(operation, ['one', 'two']);
  expect((await prepareCases(resume)).last.status).toBe('ready');
  expect((await read(submit, resume)).body.replayed).toBe(true);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'one', 'two']);
});

it('preserves saved cases and finishes untouched cases after an incomplete read-only draft', async () => {
  const slugs = Array.from({ length: 12 }, (_, i) => `case-${String(i + 1).padStart(2, '0')}`);
  const { prepareCases, boot, draft, draftStudioTask, proveForStudio } = await setup(slugs);
  draftStudioTask.mockImplementation((_req, _id, _rev, slug) =>
    slug !== slugs[5]
      ? Promise.resolve(draft(slug))
      : Promise.reject(Object.assign(new Error('A draft was not proposed.'), { noTaskProposal: true }))
  );
  const { last, tasks } = await prepareCases();
  expect(last).toMatchObject({
    status: 'failed',
    tasks: [],
    failures: [{ taskSlug: slugs[5], category: 'generation' }],
  });
  expect(draftStudioTask).toHaveBeenCalledTimes(6);
  const snapshot = (await boot()<StudioExperienceResponse>('experience')).body;
  expect(snapshot.unstartedDrafts).toEqual(slugs.slice(6));
  const rest = await prepareCases(resumePreparation(last, snapshot.unstartedDrafts));
  expect([...tasks, ...rest.tasks].map((t) => t.taskSlug)).toEqual(slugs.filter((s) => s !== slugs[5]));
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(slugs);
  expect((await boot()(submit, prepare)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(12);
  expect(proveForStudio).not.toHaveBeenCalled();
});

it.each([401, 403, 429])('allows explicit continuation after a confirmed %i refusal', async (status) => {
  const { dispatch, boot, prepareCases, draftStudioTask } = await setup();
  draftStudioTask.mockRejectedValueOnce(Object.assign(new Error(hidden), { status }));
  const { operation } = (await dispatch(submit, prepare)).body;
  const read = boot();
  expect((await read(submit, prepare)).body.replayed).toBe(true);
  expect(draftStudioTask).toHaveBeenCalledTimes(1);
  const next = await prepareCases(resumePreparation(operation, ['one', 'two']));
  expect(next.last.status).toBe('ready');
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'one', 'two']);
});

it.each([401, 403, 429, undefined])('keeps a failed repair blocked after restart (%s)', async (status) => {
  const { dispatch, boot, resumeOnlyUntouched, draftStudioTask } = await setup();
  draftStudioTask
    .mockRejectedValueOnce(invalidDraft())
    .mockRejectedValueOnce(Object.assign(new Error(hidden), { status }));
  const { operation } = (await dispatch(submit, prepare)).body;
  const failures = [{ taskSlug: 'one', category: 'repair_exhausted' }];
  expect(operation.failures).toEqual(failures);
  const read = boot();
  expect((await read<StudioExperienceResponse>('experience')).body.operations[0].failures).toEqual(failures);
  await resumeOnlyUntouched(operation);
  expect((await read<StudioExperienceResponse>('experience')).body.operations[1].failures).toEqual(failures);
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
  const { dispatch, boot, resumeOnlyUntouched, draftStudioTask, draft, staged } = await setup();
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
  const activity = (await pending).body.operation;
  expect(activity).toMatchObject({ status: 'cancelled', failures: [{ taskSlug: 'one', category: 'uncertain' }] });
  expect(staged.size).toBe(0);
  await resumeOnlyUntouched(activity);
  expect(draftStudioTask.mock.calls.map((args) => args[3])).toEqual(['one', 'one', 'two']);
});
