import { isDeepStrictEqual } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { DraftStudioTask } from '@app/server/assistant/routes';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { questionDigest } from '@app/server/assistant/question-contract';
import { compileStudyTaskFiles } from '@app/server/assistant/study-task-files';
import { stagingUserHashOf } from '@app/server/skills-staging';
import { computeValueCardDigest } from '@app/server/studies';
import { digest } from '@app/server/studio-journal';
import { studioPreparation } from '@app/server/studio-preparation';
import {
  ProofNotStarted,
  studioProofId,
  type CheckFailedStudioProof,
  type ProveForStudio,
} from '@app/server/studio-proof';
import {
  generateTaskStagingId,
  type makeDefaultTaskVolumePutter,
  normalizeUploadedTaskFiles,
  taskStagingVolumePath,
} from '@app/server/tasks-staging';
import type { StudyTaskFilesProposal } from '@app/shared/assistant-types';
import type {
  StudioDraftPreview,
  StudioExperienceResponse,
  StudioOperation,
  StudioOperationEventsResponse,
  StudioOperationResponse,
  StudioProofReference,
  StudioTaskReference,
} from '@app/shared/studio-operations';
import { STUDY_SPECS_EXPLICIT_COLUMNS } from '@app/shared/study-types';
import { background, env, fixture, id, latch, prepare, prepareBatch, ref, user } from './studio-operation-fixture';

const slugs = Array.from({ length: 14 }, (_, i) => 'case-' + String(i + 1).padStart(2, '0'));
const checkpoint = { checkpoint: true };
const leaseMs = 15 * 60_000;
const select = (taskSlugs: string[], resumeFrom?: string) => ({
  revision: prepare.revision,
  command: { kind: 'prepare' as const, taskSlugs: [...taskSlugs] },
  ...(resumeFrom && { resumeFrom }),
});
const prove = (tasks: StudioTaskReference[]) => ({ revision: prepare.revision, command: { kind: 'prove', tasks } });

function next(op: StudioOperation) {
  expect(op.status).toBe('paused');
  return select(op.remainingTaskSlugs!, op.operationId);
}

async function setup(cases = slugs) {
  const f = fixture();
  f.state.slugs = [...cases];
  const view = async () => (await f.register()<StudioExperienceResponse>('experience')).body;
  const { study } = await view();
  const proposal = (slug: string) =>
    compileStudyTaskFiles(study, slug, {
      instruction: 'For synthetic ' + slug + ', sum signed entries in amounts.txt and write the integer to total.txt.',
      starterFiles: [{ path: 'amounts.txt', content: '8\n-3\n' }],
      solution: '#!/bin/bash\necho 5 > total.txt\n',
      weakSolution: '#!/bin/bash\necho 8 > total.txt\n',
      tests: [
        'import unittest',
        'from pathlib import Path',
        'class Totals(unittest.TestCase):',
        '    def test_sum(self):',
        '        self.assertEqual(int(Path("total.txt").read_text()), 8 - 3)',
      ].join('\n'),
      metricTests: [{ name: 'passes', tests: ['checks.test_task.Totals.test_sum'] }],
    });
  const draft = vi.fn<DraftStudioTask>((_req, _id, _revision, slug) => Promise.resolve(proposal(slug)));
  const drafted = () => draft.mock.calls.map((call) => call[3]);
  const root = '/Volumes/' + env.catalog + '/cap_evals/upload_inbox/_tasks_staging/' + stagingUserHashOf(user) + '/';
  const staged = new Map<string, Buffer>();
  const put = vi.fn<ReturnType<typeof makeDefaultTaskVolumePutter>>((path, bytes, opts) => {
    f.access();
    if (!path.startsWith(root) || staged.has(path) || opts?.overwrite !== false) throw new Error('Invalid upload');
    staged.set(path, bytes);
    return Promise.resolve();
  });
  let nextRun = 101;
  const submitProof = vi.fn<ProveForStudio>((_req, input) =>
    Promise.resolve({
      taskSlug: input.taskSlug,
      run: nextRun++,
      proofId: studioProofId(input.operationId.slice(0, 20), root + input.stagingId, input),
    })
  );
  const denylist: string[] = [];
  const checkFailedStudioProof = vi.fn<CheckFailedStudioProof>().mockResolvedValue(false);
  const deps = studioPreparation((_req, fn) => f.context.run(true, fn), env, {
    draftStudioTask: draft,
    proveForStudio: submitProof,
    readDenylist: () => Promise.resolve(denylist),
    put,
    reader: {
      listDir(dir) {
        f.access();
        const names = new Set<string>();
        for (const path of staged.keys()) {
          if (path.startsWith(dir + '/')) names.add(path.slice(dir.length + 1).split('/')[0]);
        }
        const entries = [...names].map((name) => {
          const path = dir + '/' + name;
          // UC Files lists directories with a trailing slash, unlike file entries.
          return { name, path: staged.has(path) ? path : path + '/', isDirectory: !staged.has(path) };
        });
        return Promise.resolve(entries);
      },
      getFile(path) {
        f.access();
        return Promise.resolve(staged.get(path) ?? null);
      },
    },
  });
  f.execute.mockImplementation(deps.execute);
  f.inspect.mockImplementation(deps.review!);
  f.deps.discover = deps.discover;
  f.deps.preview = deps.preview;
  f.deps.saveCopy = deps.saveCopy;
  f.deps.prepareCorrection = deps.prepareCorrection;
  f.deps.checkFailedStudioProof = checkFailedStudioProof;
  f.deps.refreshQuestion = deps.refreshQuestion;

  // Re-register routes so the next request cannot depend on the prior handler's active operations.
  const post = (input: ReturnType<typeof select>) => f.register()('operations', input, checkpoint);
  async function step(input: ReturnType<typeof select>) {
    const { code, body } = await post(input);
    expect(code).toBe(200);
    expect(body.replayed).toBe(false);
    const [slug, ...remaining] = input.command.taskSlugs;
    const op = body.operation;
    expect(op.command).toBe('prepare');
    expect(op.status).toBe(remaining.length ? 'paused' : 'ready');
    expect(op.remainingTaskSlugs ?? []).toEqual(remaining);
    expect(op.tasks.map((t) => t.taskSlug)).toEqual([slug]);
    return op;
  }
  return {
    ...f,
    view,
    study,
    proposal,
    draft,
    drafted,
    staged,
    put,
    submitProof,
    post,
    step,
    denylist,
    checkFailedStudioProof,
  };
}

it('prepares 14 cases one per POST and submits each proof once after explicit approval', async () => {
  const { step, calls, view, post, register, draft, drafted, staged, proposal, submitProof } = await setup();
  const original = select(slugs);
  let op = await step(original);
  const first = await view();
  expect(first.operations).toEqual([op]);
  expect(first.unstartedDrafts).toEqual(slugs.slice(1));
  expect((await post(original)).body).toMatchObject({ replayed: true, operation: op });
  expect(drafted()).toEqual([slugs[0]]);

  for (let i = 1; i < slugs.length; i++) op = await step(next(op));
  expect(op.status).toBe('ready');
  expect(drafted()).toEqual(slugs);
  expect(new Set(draft.mock.calls.map(([req]) => req)).size).toBe(14);
  expect(new Set(calls).size).toBe(14);
  const saved = await view();
  expect(saved.unstartedDrafts).toBeUndefined();
  const tasks = [...saved.operations].reverse().flatMap((entry) => entry.tasks);
  expect(tasks.map((t) => t.taskSlug)).toEqual(slugs);
  expect(new Set(tasks.map((t) => t.stagingId)).size).toBe(14);
  expect(staged.size).toBe(14 * proposal(slugs[0]).files.length);
  expect(submitProof).not.toHaveBeenCalled();

  const proof = (await register()('operations', prove(tasks))).body.operation;
  expect(proof.status).toBe('submitted');
  expect((await register()('operations', prove(tasks))).body.replayed).toBe(true);
  expect(submitProof.mock.calls.map(([, input]) => input)).toEqual(
    tasks.map((task) => ({ ...task, operationId: proof.operationId }))
  );
});

it('records the full selection before acknowledging a background request and pauses after one case', async () => {
  const { register, files, draft, proposal, drafted, view } = await setup();
  const finish = latch();
  draft.mockImplementationOnce(async (_req, _id, _revision, slug) => {
    await finish.wait;
    return proposal(slug);
  });
  try {
    const accepted = await register()('operations', prepare, { ...checkpoint, background: true });
    expect(accepted.code).toBe(202);
    const { operationId } = accepted.body.operation;
    expect(accepted.body.operation.status).toBe('running');
    const claim: unknown = JSON.parse([...files.values()][0].toString());
    expect(claim).toMatchObject({ records: [{ operationId, command: { kind: 'prepare', taskSlugs: slugs } }] });
    finish.release();
    await vi.waitFor(async () => {
      expect((await view()).operations).toMatchObject([
        { operationId, status: 'paused', tasks: [{ taskSlug: slugs[0] }], remainingTaskSlugs: slugs.slice(1) },
      ]);
    });
    expect(drafted()).toEqual([slugs[0]]);
  } finally {
    finish.release();
  }
});

it('runs a single reviewed 14-case selection sequentially with both clients closed and stops before proof', async () => {
  const f = await setup();
  const request = prepareBatch(f.study, [...slugs].reverse(), f.state.now);
  const release = latch();
  const fifth = latch();
  let inFlight = 0;
  let peak = 0;
  f.draft.mockImplementation(async (_req, _studyId, _revision, slug) => {
    peak = Math.max(peak, ++inFlight);
    if (slug === slugs[4]) {
      fifth.release();
      await release.wait;
    }
    inFlight--;
    return f.proposal(slug);
  });
  try {
    const accepted = await f.register()('operations', request, background);
    expect(accepted).toMatchObject({
      code: 202,
      body: {
        replayed: false,
        operation: {
          status: 'running',
          version: 1,
          tasks: [],
          remainingTaskSlugs: slugs,
          batch: { ...request.command.batch, taskSlugs: slugs, draftIntents: 0, repairIntents: 0 },
        },
      },
    });
    await fifth.wait;
    expect(f.drafted()).toEqual(slugs.slice(0, 5));
    expect(f.staged.size).toBe(4 * f.proposal(slugs[0]).files.length);
    release.release();
    // No GET, continuation POST or other source of authority after acceptance.
    await vi.waitFor(() => expect(f.files.size).toBe(44), { timeout: 4000 });
    const [op] = (await f.view()).operations;
    expect(op).toMatchObject({
      operationId: accepted.body.operation.operationId,
      status: 'ready',
      version: 44,
      remainingTaskSlugs: [],
      batch: { taskSlugs: slugs, draftIntents: 14, repairIntents: 0 },
    });
    expect(op.tasks.map((t) => t.taskSlug)).toEqual(slugs);
    expect(new Set(op.tasks.map((t) => t.stagingId)).size).toBe(14);
    expect(f.drafted()).toEqual(slugs);
    expect(peak).toBe(1);
    expect(new Set(f.draft.mock.calls.map(([req]) => req)).size).toBe(1);
    const read = f.register();
    const page = (after: string) =>
      read<StudioOperationEventsResponse>('operations/:op/events', undefined, { op: op.operationId, after });
    expect((await page('0')).body).toMatchObject({ nextCursor: 32, hasMore: true });
    expect((await page('32')).body).toMatchObject({ nextCursor: 44, hasMore: false });
    const replay = await read('operations', prepareBatch(f.study, slugs, f.state.now), background);
    expect(replay).toEqual({ code: 200, body: { operation: op, replayed: true } });
    expect(f.calls).toEqual([op.operationId]);
    expect(f.submitProof).not.toHaveBeenCalled();
    for (const bytes of f.files.values()) {
      expect(bytes.toString()).not.toMatch(/synthetic-obo-header|owner@example|instruction\.md|test_sum|total\.txt/);
    }
  } finally {
    release.release();
  }
});

it('fits a full governed import with one repair per case and refuses a larger batch before any charge', async () => {
  const names = Array.from({ length: 26 }, (_, i) => 'case-' + String(i + 1).padStart(2, '0'));
  const f = await setup(names);
  expect((await f.register()('operations', prepareBatch(f.study, names, f.state.now), background)).code).toBe(400);
  expect(f.drafted()).toEqual([]);
  expect(f.files.size).toBe(0);
  const selected = names.slice(0, 25);
  f.draft.mockImplementation((_req, _studyId, _revision, slug, _signal, repair) =>
    repair
      ? Promise.resolve(f.proposal(slug))
      : Promise.reject(Object.assign(new Error('invalid'), { repairableDraft: true }))
  );
  const op = await f.runBatch(prepareBatch(f.study, selected, f.state.now, undefined, { maxRepairs: 25 }));
  expect(op).toMatchObject({ status: 'ready', version: 102, batch: { draftIntents: 25, repairIntents: 25 } });
  expect(f.drafted()).toEqual(selected.flatMap((name) => [name, name]));
  expect(op.tasks.map((task) => task.taskSlug)).toEqual(selected);
  expect(f.submitProof).not.toHaveBeenCalled();
});

it('loses the client and worker after five receipts, then admits one fresh authorization for the other nine', async () => {
  const f = await setup();
  const request = prepareBatch(f.study, slugs, f.state.now);
  const failed = slugs[7];
  f.draft.mockImplementation((_req, _id, _revision, slug) => {
    const proposal = f.proposal(slug);
    if (slug === failed)
      proposal.files.find((file) => file.path === solvePath)!.content = '#!/bin/bash\necho 4 > total.txt\n';
    return Promise.resolve(proposal);
  });
  const saved = latch();
  const stalled = latch();
  const put = f.deps.putVolumeFile!;
  f.deps.putVolumeFile = async (...args) => {
    await put(...args);
    if (f.files.size === 16) {
      saved.release();
      await stalled.wait;
    }
  };
  try {
    const accepted = await f.register()('operations', request, { ...background, disconnected: true });
    expect(accepted).toEqual({ code: 202, body: undefined });
    await saved.wait;
    expect(f.drafted()).toEqual(slugs.slice(0, 5));
    const fresh = f.register();
    const post = (input: ReturnType<typeof prepareBatch>) => fresh('operations', input, background);
    const [running] = (await f.view()).operations;
    const remaining = slugs.slice(5);
    expect(running).toMatchObject({ status: 'running', version: 16, remainingTaskSlugs: remaining });
    expect((await post(prepareBatch(f.study, remaining, f.state.now, running))).code).toBe(409);
    f.state.now += leaseMs + 1;
    const [expired] = (await f.view()).operations;
    expect(expired).toMatchObject({ status: 'reconcile', tasks: running.tasks, remainingTaskSlugs: remaining });
    expect((await post(request)).body).toEqual({ replayed: true, operation: expired });
    const resume = prepareBatch(f.study, remaining, f.state.now, expired);
    expect((await post(prepareBatch(f.study, slugs, f.state.now, expired))).code).toBe(409);
    expect((await post(prepareBatch(f.study, remaining, f.state.now))).code).toBe(409);
    expect((await post(prepareBatch(f.study, remaining, f.state.now, expired, { resumeVersion: 15 }))).code).toBe(409);
    // The resume must re-read all five actual packages, including the last one.
    const path = savedPath(expired.tasks[4].stagingId, 'solution/solve.sh');
    const bytes = f.staged.get(path)!;
    f.staged.set(path, Buffer.from('unexpected edit'));
    expect((await post(resume)).code).toBe(409);
    f.staged.set(path, bytes);
    const uploads = new Map(f.staged);
    expect(f.files.size).toBe(16);
    expect(f.draft).toHaveBeenCalledTimes(5);

    const responses = await Promise.all([post(resume), f.register()('operations', resume, background)]);
    expect(responses.map((r) => r.code).sort()).toEqual([200, 202]);
    expect(responses.map((r) => r.body.replayed).sort()).toEqual([false, true]);
    expect(new Set(responses.map((r) => r.body.operation.operationId)).size).toBe(1);
    // Even if the old process returns after takeover, it must not dispatch.
    stalled.release();
    await vi.waitFor(() => expect(f.files.size).toBe(45), { timeout: 4000 });
    const [finished, earlier] = (await f.view()).operations;
    expect(earlier).toEqual(expired);
    expect(finished).toMatchObject({
      status: 'ready',
      remainingTaskSlugs: [],
      batch: { taskSlugs: remaining, draftIntents: 9, resumeVersion: expired.version },
    });
    const tasks = [...earlier.tasks, ...finished.tasks];
    expect(tasks.map((t) => t.taskSlug)).toEqual(slugs);
    expect((await post(resume)).body).toEqual({ replayed: true, operation: finished });
    expect(f.drafted()).toEqual(slugs);
    expect(f.draft.mock.calls[4][0]).not.toBe(f.draft.mock.calls[5][0]);
    expect(new Set(f.draft.mock.calls.map(([req]) => req)).size).toBe(2);
    for (const [key, value] of uploads) expect(f.staged.get(key)).toEqual(value);
    expect(f.submitProof).not.toHaveBeenCalled();

    // Proof and correction each require their own explicit request. Keep all
    // thirteen successful proofs, including the cases saved before restart.
    const first = (await fresh('operations', prove(tasks))).body.operation;
    expect(first.status).toBe('submitted');
    const proof = first.tasks.find((t) => t.taskSlug === failed)!;
    f.checkFailedStudioProof.mockImplementation((_req, receipt) => Promise.resolve(isDeepStrictEqual(receipt, proof)));
    const correction = await f.register()('corrections', { revision: first.revision, proof, edits: [fix] });
    expect(correction.body.operation).toMatchObject({ status: 'ready', corrects: proof });
    const [copy] = correction.body.operation.tasks;
    expect(copy.taskChecksum).not.toBe(proof.taskChecksum);
    expect(f.submitProof).toHaveBeenCalledTimes(14);
    const corrected = await f.register()('operations', prove([copy]));
    expect(corrected.body.operation).toMatchObject({ status: 'submitted', tasks: [copy] });
    expect(f.submitProof).toHaveBeenCalledTimes(15);
    expect(f.drafted()).toEqual(slugs);
    expect((await f.view()).operations[2]).toEqual(first);
  } finally {
    stalled.release();
  }
});

it('stops a 14-case batch when delegated access expires and reauthorizes only unsaved cases', async () => {
  const f = await setup();
  f.draft.mockImplementation((_req, _studyId, _revision, slug) =>
    slug === slugs[5]
      ? Promise.reject(Object.assign(new Error('Sign in to continue.'), { status: 401 }))
      : Promise.resolve(f.proposal(slug))
  );
  const request = prepareBatch(f.study, slugs, f.state.now);
  const stopped = await f.runBatch(request);
  expect(stopped).toMatchObject({
    status: 'failed',
    batch: { draftIntents: 6 },
    remainingTaskSlugs: slugs.slice(5),
    failures: [{ taskSlug: slugs[5], category: 'authorization' }],
  });
  expect(stopped.tasks.map((task) => task.taskSlug)).toEqual(slugs.slice(0, 5));
  const writes = f.files.size;
  const post = f.register();
  const resume = prepareBatch(f.study, slugs.slice(5), f.state.now, stopped);
  expect((await post('operations', request, background)).body.replayed).toBe(true);
  expect((await post('operations', resume, { ...background, delegated: false })).code).toBe(401);
  f.state.allowed = false;
  expect((await post('operations', resume, background)).code).toBe(403);
  f.state.allowed = true;
  expect((await f.view()).unstartedDrafts).toEqual(slugs.slice(6));
  expect(f.drafted()).toEqual(slugs.slice(0, 6));
  expect(f.files.size).toBe(writes);
  f.draft.mockImplementation((_req, _studyId, _revision, slug) => Promise.resolve(f.proposal(slug)));
  const finished = await f.runBatch(resume);
  expect(finished.status).toBe('ready');
  expect([...stopped.tasks, ...finished.tasks].map((t) => t.taskSlug)).toEqual(slugs);
  expect(f.drafted()).toEqual([...slugs.slice(0, 6), ...slugs.slice(5)]);
  expect(f.draft.mock.calls[5][0]).not.toBe(f.draft.mock.calls[6][0]);
  expect(f.submitProof).not.toHaveBeenCalled();
});

it.each(['preparing', 'repairing', 'staging'])(
  'honors cross-process cancellation while saving %s intent',
  async (phase) => {
    const names = slugs.slice(0, 2);
    const f = await setup(names);
    const saved = latch();
    const release = latch();
    const put = f.deps.putVolumeFile!;
    const version = phase === 'preparing' ? 2 : 3;
    f.deps.putVolumeFile = async (...args) => {
      await put(...args);
      if (f.files.size === version) {
        saved.release();
        await release.wait;
      }
    };
    if (phase === 'repairing')
      f.draft.mockRejectedValueOnce(Object.assign(new Error('not valid'), { repairableDraft: true }));
    const request = prepareBatch(f.study, names, f.state.now, undefined, { maxRepairs: 1 });
    try {
      const { operation } = (await f.register()('operations', request, background)).body;
      await saved.wait;
      const other = f.register();
      const [running] = (await f.view()).operations;
      expect(running.latestEvent.phase).toBe(phase);
      const cancel = (version: number) =>
        other('operations/:op/cancel', { revision: operation.revision, version }, { op: operation.operationId });
      expect((await cancel(version - 1)).code).toBe(409);
      const cancelled = (await cancel(version)).body.operation;
      expect(cancelled.status).toBe('cancelled');
      release.release();
      await Promise.allSettled([f.execute.mock.results[0].value]);
      expect((await f.view()).operations).toEqual([cancelled]);
      expect((await other('operations', request, background)).body).toEqual({ operation: cancelled, replayed: true });
      expect(f.drafted()).toEqual(phase === 'preparing' ? [] : [names[0]]);
      expect(f.put).not.toHaveBeenCalled();
    } finally {
      release.release();
    }
  }
);

it('keeps a late, checksum-verified receipt after cancellation without dispatching the next case', async () => {
  const names = slugs.slice(0, 2);
  const f = await setup(names);
  const sent = latch();
  const finish = latch();
  const upload = f.put.getMockImplementation()!;
  f.put.mockImplementation(async (...args) => {
    await upload(...args);
    if (f.staged.size === f.proposal(names[0]).files.length) {
      sent.release();
      await finish.wait;
    }
  });
  try {
    await f.register()('operations', prepareBatch(f.study, names, f.state.now), background);
    await sent.wait;
    const [running] = (await f.view()).operations;
    const cancelled = await f.register()(
      'operations/:op/cancel',
      { revision: running.revision, version: running.version },
      { op: running.operationId }
    );
    expect(cancelled.body.operation.status).toBe('cancelled');
    finish.release();
    await vi.waitFor(() => expect(f.files.size).toBe(5));
    const [saved] = (await f.view()).operations;
    expect(saved).toMatchObject({
      status: 'cancelled',
      tasks: [{ taskSlug: names[0] }],
      remainingTaskSlugs: [names[1]],
    });
    const stale = prepareBatch(f.study, [names[1]], f.state.now, cancelled.body.operation);
    expect((await f.register()('operations', stale, background)).code).toBe(409);
    expect(f.drafted()).toEqual([names[0]]);
  } finally {
    finish.release();
  }
});

it('recovers a lost caller drafting case 12 only on explicit resume and admits one of two racing clicks', async () => {
  const { step, post, register, view, files, state, draft, drafted, put, staged, submitProof } = await setup();
  let op = await step(select(slugs));
  for (let i = 1; i < 11; i++) op = await step(next(op));
  const before = await view();
  const uploaded = staged.size;
  const request = next(op);
  expect(request.command.taskSlugs).toEqual(slugs.slice(11));
  put.mockClear();

  const preparing = latch();
  const lost = latch();
  draft.mockImplementationOnce(async () => {
    preparing.release();
    await lost.wait;
    throw new Error('Caller lost before staging');
  });
  const pending = register()('operations', request, { ...checkpoint, disconnected: true });
  await preparing.wait;
  const [running] = (await view()).operations;
  const writes = files.size;
  const expiresAt = new Date(state.now + leaseMs).toISOString();
  state.now += leaseMs + 1;
  lost.release();
  await pending;
  expect(running).toMatchObject({
    status: 'running',
    leaseExpiresAt: expiresAt,
    latestEvent: { phase: 'preparing', taskSlug: slugs[11] },
  });

  const recovered = await view();
  const [interrupted, ...previous] = recovered.operations;
  expect(previous).toEqual(before.operations);
  expect(interrupted).toMatchObject({
    operationId: running.operationId,
    status: 'reconcile',
    tasks: [],
    failures: [{ taskSlug: slugs[11], category: 'draft_interrupted' }],
  });
  expect(recovered.unstartedDrafts).toEqual(slugs.slice(12));
  const events = await register()<StudioOperationEventsResponse>('operations/:op/events', undefined, {
    op: interrupted.operationId,
  });
  expect(events.body.events.map((event) => event.phase)).toEqual(['accepted', 'preparing']);
  expect((await post(request)).body).toEqual({ replayed: true, operation: interrupted });
  expect((await view()).operations).toEqual(recovered.operations);
  expect(files.size).toBe(writes);
  expect(drafted()).toEqual(slugs.slice(0, 12));
  expect(staged.size).toBe(uploaded);
  expect(put).not.toHaveBeenCalled();

  // Reconstruct the selection from the new caller's GET, including the interrupted case.
  const resume = select([interrupted.failures![0].taskSlug, ...recovered.unstartedDrafts!], interrupted.operationId);
  const winner = raceWinner(await Promise.all([post(resume), post(resume)]));
  expect(winner.tasks.map((t) => t.taskSlug)).toEqual([slugs[11]]);
  expect(winner.remainingTaskSlugs).toEqual(slugs.slice(12));
  expect(draft.mock.calls[12][0]).not.toBe(draft.mock.calls[11][0]);
  const thirteenth = await step(next(winner));
  const final = await step(next(thirteenth));
  expect(final.status).toBe('ready');
  expect(drafted()).toEqual([...slugs.slice(0, 12), ...slugs.slice(11)]);
  const tasks = (await view()).operations.flatMap((entry) => entry.tasks);
  expect(tasks.map((t) => t.taskSlug).sort()).toEqual(slugs);
  expect(submitProof).not.toHaveBeenCalled();
});

it('binds a paused selection to the study owner, revision and originally requested cases', async () => {
  const { state, register, files, step, post, drafted } = await setup(slugs.slice(0, 4));
  const first = await step(select(slugs.slice(0, 3)));
  const resume = next(first);
  const writes = files.size;
  state.user = 'other@example.invalid';
  expect((await register()('experience')).code).toBe(403);
  expect((await post(resume)).code).toBe(403);
  state.user = user;
  expect((await register('456')('operations', resume, checkpoint)).code).toBe(409);
  expect((await post({ ...resume, revision: first.revision + 1 })).code).toBe(409);
  expect((await post(select([slugs[3]], first.operationId))).code).toBe(409);
  expect((await post(select(resume.command.taskSlugs))).code).toBe(409);
  expect(files.size).toBe(writes);
  expect(drafted()).toEqual([slugs[0]]);
  const second = await step(resume);
  expect((await post(select([slugs[2]], first.operationId))).code).toBe(409);
  expect((await step(next(second))).status).toBe('ready');
  expect(drafted()).toEqual(slugs.slice(0, 3));
});

it('honors cancellation from another process before a resumed draft can upload', async () => {
  const cases = slugs.slice(0, 3);
  const { step, post, register, view, proposal, draft, drafted, put, submitProof } = await setup(cases);
  const first = await step(select(cases));
  const request = next(first);
  const started = latch();
  const finishDraft = latch();
  put.mockClear();
  draft.mockImplementationOnce(async (_req, _id, _revision, slug) => {
    started.release();
    await finishDraft.wait;
    return proposal(slug);
  });
  const pending = post(request);
  await started.wait;
  const [running] = (await view()).operations;
  const cancelled = await register()(
    'operations/:op/cancel',
    { revision: running.revision, version: running.version },
    { op: running.operationId }
  );
  finishDraft.release();
  expect((await pending).body.operation.status).toBe('cancelled');
  expect(cancelled.body.operation.status).toBe('cancelled');
  expect((await post(request)).body.replayed).toBe(true);
  expect((await view()).operations).toEqual([cancelled.body.operation, first]);
  expect(drafted()).toEqual(cases.slice(0, 2));
  expect(put).not.toHaveBeenCalled();
  expect(submitProof).not.toHaveBeenCalled();
});

it('refuses direct resume without an explicit replacement after a staging lease expires', async () => {
  const taskSlug = slugs[0];
  const { access, state, post, view, draft, put, staged, files, execute, submitProof } = await setup([taskSlug]);
  put.mockImplementationOnce((path, bytes) => {
    access();
    staged.set(path, bytes);
    state.now += leaseMs + 1;
    return Promise.reject(new Error('Upload acknowledgment lost'));
  });
  await post(select([taskSlug]));
  const before = await view();
  const [op] = before.operations;
  const failures = [{ taskSlug, category: 'uncertain' }];
  expect(op).toMatchObject({ status: 'reconcile', latestEvent: { phase: 'staging', taskSlug }, tasks: [], failures });
  expect(before.replaceableDrafts).toEqual([taskSlug]);
  expect(draft).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledTimes(1);
  expect(staged.size).toBe(1);
  const journal = new Map(files);
  const uploads = new Map(staged);
  execute.mockClear();
  draft.mockClear();
  put.mockClear();

  const retry = await post(select([taskSlug], op.operationId));
  expect(retry.code).toBe(409);
  expect(await view()).toEqual(before);
  expect(files).toEqual(journal);
  expect(staged).toEqual(uploads);
  expect(execute).not.toHaveBeenCalled();
  expect(draft).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
  expect(submitProof).not.toHaveBeenCalled();
});

it('fails proof of a partially prepared selection before dispatching even the saved case', async () => {
  const cases = slugs.slice(0, 2);
  const { step, register, view, drafted, submitProof } = await setup(cases);
  const first = await step(select(cases));
  const request = prove([...first.tasks, ref(cases[1])]);
  expect((await register()('operations', request)).code).toBe(409);
  expect((await register()('operations', request)).code).toBe(409);
  expect((await view()).operations).toEqual([first]);
  expect(drafted()).toEqual([cases[0]]);
  expect(submitProof).not.toHaveBeenCalled();
});

it('acknowledges an explicitly approved proof batch before the first Job result without replaying it', async () => {
  const { register, step, view, submitProof } = await setup(slugs.slice(0, 2));
  const first = await step(select(slugs.slice(0, 2)));
  const second = await step(next(first));
  const request = prove([...first.tasks, ...second.tasks]);
  const blocked = latch();
  const entered = latch();
  const proveOne = submitProof.getMockImplementation()!;
  submitProof.mockImplementationOnce(async (req, input) => {
    entered.release();
    await blocked.wait;
    return proveOne(req, input);
  });
  try {
    const reply = await register()('operations', request, { background: true });
    expect(reply.code).toBe(202);
    expect(reply.body.operation.status).toBe('running');
    await entered.wait;
    const current = await view();
    expect(current.operations[0].latestEvent.phase).toBe('proving');
    expect((await register()('operations', request, { background: true })).body.replayed).toBe(true);
    expect(submitProof).toHaveBeenCalledTimes(1);
  } finally {
    blocked.release();
  }
  await vi.waitFor(async () => expect((await view()).operations[0].status).toBe('submitted'));
  expect(submitProof).toHaveBeenCalledTimes(2);
});

async function cancelDuringProof(f: Awaited<ReturnType<typeof setup>>, selected: StudioTaskReference[], lost = false) {
  const sent = latch();
  const release = latch();
  const submit = f.submitProof.getMockImplementation()!;
  f.submitProof.mockImplementationOnce(async (req, input) => {
    sent.release();
    await release.wait;
    if (lost) throw new Error('No receipt');
    return submit(req, input);
  });
  const pending = f.register()('operations', prove(selected));
  try {
    await sent.wait;
    const [running] = (await f.view()).operations;
    const stop = await f.register()(
      'operations/:op/cancel',
      { revision: running.revision, version: running.version },
      { op: running.operationId }
    );
    expect(stop.body.operation).toMatchObject({ status: 'cancelled', tasks: [] });
    expect(stop.body.operation.latestEvent).toMatchObject({
      phase: 'cancelled',
      category: 'uncertain',
      ...selected[0],
    });
    const duplicate = { ...prove([selected[0]]), resumeFrom: running.operationId };
    expect((await f.register()('operations', duplicate)).code).toBe(409);
    expect(f.submitProof).toHaveBeenCalledTimes(1);
  } finally {
    release.release();
  }
  return (await pending).body.operation;
}

it.each([1, 5])(
  'separates the untouched part of a cancelled %i-case selection from new proofs after a late receipt',
  async (count) => {
    const f = await setup();
    const { tasks } = await f.runBatch(prepareBatch(f.study, slugs, f.state.now));
    const cancelled = await cancelDuringProof(f, tasks.slice(0, count));
    expect(cancelled).toMatchObject({ status: 'cancelled', tasks: [tasks[0]], pendingRuns: [101] });
    expect(cancelled.latestEvent).toMatchObject({ phase: 'submitted', ...tasks[0] });
    expect(cancelled.latestEvent.category).toBeUndefined();
    const restored = await f.view();
    expect(restored.operations[0]).toEqual(cancelled);
    expect(restored.resumableProofs ?? []).toEqual(tasks.slice(1, count));
    const fresh = tasks.slice(count);
    const resumeFrom = cancelled.operationId;
    const send = (body: object) => f.register()('operations', body);
    expect((await send({ ...prove(fresh), resumeFrom })).code).toBe(409);
    expect((await send({ ...prove(tasks.slice(1)), resumeFrom })).code).toBe(409);
    expect((await send(prove([tasks[0], fresh[0]]))).code).toBe(409);
    expect(f.submitProof).toHaveBeenCalledTimes(1);
    if (count > 1) {
      const resume = { ...prove(tasks.slice(1, count)), resumeFrom };
      expect((await send(prove(tasks.slice(1, count)))).code).toBe(409);
      expect((await send(resume)).body.operation.status).toBe('submitted');
      expect((await send(resume)).body.replayed).toBe(true);
      expect((await f.view()).resumableProofs).toBeUndefined();
    }
    const next = await send(prove(fresh));
    expect(next.body.operation).toMatchObject({ status: 'submitted', tasks: fresh });
    expect((await send(prove(fresh))).body.replayed).toBe(true);
    expect(f.submitProof.mock.calls.map(([, task]) => task.stagingId)).toEqual(tasks.map((task) => task.stagingId));
  }
);

it.each(['same', 'other'])(
  'resumes a proof cancelled on the %s server between intent and Jobs submission',
  async (server) => {
    const f = await setup([slugs[0]]);
    const { tasks } = await f.step(select(f.state.slugs));
    const entered = latch();
    const release = latch();
    const sql = f.deps.oboRunSql!;
    let waiting = true;
    f.deps.oboRunSql = async (statement, params) => {
      const latest = [...f.files.values()].pop();
      if (waiting && latest?.toString().includes('"phase":"proving"')) {
        waiting = false;
        entered.release();
        await release.wait;
      }
      return sql(statement, params);
    };
    const dispatch = f.register();
    const pending = dispatch('operations', prove(tasks));
    try {
      await entered.wait;
      const [intent] = (await f.view()).operations;
      expect(intent.latestEvent.phase).toBe('proving');
      const stop = server === 'same' ? dispatch : f.register();
      const result = await stop(
        'operations/:op/cancel',
        { revision: 4, version: intent.version },
        { op: intent.operationId }
      );
      expect(result.body.operation.latestEvent.category).toBe('uncertain');
    } finally {
      release.release();
    }
    const stopped = (await pending).body.operation;
    expect(stopped).toMatchObject({
      status: 'cancelled',
      latestEvent: { phase: 'failed', taskSlug: slugs[0] },
      tasks: [],
    });
    expect(f.submitProof).not.toHaveBeenCalled();
    expect((await f.view()).resumableProofs).toEqual(tasks);
    expect(f.findStudioProof).not.toHaveBeenCalled();
    const restart = f.register();
    expect((await restart('operations', prove(tasks))).body.replayed).toBe(true);
    const retry = { ...prove(tasks), resumeFrom: stopped.operationId };
    expect((await restart('operations', retry)).body.operation.status).toBe('submitted');
    expect((await f.register()('operations', retry)).body.replayed).toBe(true);
    expect(f.submitProof).toHaveBeenCalledOnce();
    expect((await f.view()).resumableProofs).toBeUndefined();
  }
);

it('does not reissue a cancelled dispatch with no receipt when fresh cases are approved', async () => {
  const f = await setup(slugs.slice(0, 3));
  const { tasks } = await f.runBatch(prepareBatch(f.study, f.state.slugs, f.state.now));
  const cancelled = await cancelDuringProof(f, [tasks[0]], true);
  expect(cancelled).toMatchObject({ status: 'cancelled', tasks: [] });
  const events = await f.register()<StudioOperationEventsResponse>('operations/:op/events', undefined, {
    op: cancelled.operationId,
  });
  expect(events.body.events[2]).toEqual(cancelled.latestEvent);
  expect((await f.view()).resumableProofs).toBeUndefined();
  expect((await f.register()('operations', prove([tasks[0]]))).body.replayed).toBe(true);
  expect((await f.register()('operations', prove(tasks))).code).toBe(409);
  const fresh = await f.register()('operations', prove(tasks.slice(1)));
  expect(fresh.body.operation.status).toBe('submitted');
  expect(f.submitProof.mock.calls.map(([, task]) => task.taskSlug)).toEqual(f.state.slugs);
  const before = f.files.size;
  f.findStudioProof.mockResolvedValue({
    taskSlug: tasks[0].taskSlug,
    proofId: 'proof-' + 'f'.repeat(20) + '-' + '6'.repeat(32),
    run: 919,
  });
  const recovered = (await f.view()).operations[1];
  expect(recovered).toMatchObject({ status: 'cancelled', tasks: [{ ...tasks[0], run: 919 }] });
  expect(f.files.size).toBe(before);
  expect(f.submitProof).toHaveBeenCalledTimes(3);
});

it('rejects changed proof inputs and never resubmits a proof whose response was lost', async () => {
  const { register, step, submitProof, view, draft } = await setup([slugs[0]]);
  const { tasks } = await step(select([slugs[0]]));
  const changed = prove([{ ...tasks[0], taskChecksum: '0'.repeat(64) }]);
  expect((await register()('operations', changed)).code).toBe(409);
  expect(submitProof).not.toHaveBeenCalled();
  submitProof.mockRejectedValueOnce(new Error('Proof response lost'));
  const request = prove(tasks);
  const uncertain = (await register()('operations', request)).body.operation;
  expect(uncertain).toMatchObject({ command: 'prove', status: 'reconcile', tasks: [], pendingRuns: [] });
  expect((await view()).operations[0]).toEqual(uncertain);
  expect((await register()('operations', request)).body.replayed).toBe(true);
  expect((await register()('operations', { ...request, resumeFrom: uncertain.operationId })).code).toBe(409);
  expect(submitProof).toHaveBeenCalledTimes(1);
  expect(draft).toHaveBeenCalledTimes(1);
});

const attach = (reuse: StudioTaskReference[], taskSlugs = slugs) => ({
  revision: prepare.revision,
  command: { kind: 'prepare' as const, taskSlugs: [...taskSlugs], reuse },
});
const packageFiles = (proposal: StudyTaskFilesProposal) =>
  normalizeUploadedTaskFiles(proposal.files.map(({ path, content }) => ({ path, bytes: Buffer.from(content) })));
const savedPath = (stagingId: string, path: string, actor = user) =>
  taskStagingVolumePath(env.catalog, stagingUserHashOf(actor), stagingId, path);

it.each(['complete', 'partial', 'altered'])(
  'reconciles a lost PUT acknowledgment against the %s package',
  async (state) => {
    const names = slugs.slice(0, 2);
    const f = await setup(names);
    const total = f.proposal(names[0]).files.length;
    const upload = f.put.getMockImplementation()!;
    f.put.mockImplementation(async (...args) => {
      await upload(...args);
      if (f.staged.size === (state === 'partial' ? 1 : total)) {
        if (state === 'altered') f.staged.set(args[0], Buffer.from('unverified replacement'));
        throw new Error('PUT response lost');
      }
    });
    const op = await f.runBatch(prepareBatch(f.study, names, f.state.now));
    expect(f.put).toHaveBeenCalledTimes(f.staged.size);
    if (state === 'complete') {
      expect(op.status).toBe('ready');
      expect(op.tasks.map((t) => t.taskSlug)).toEqual(names);
      expect(f.staged.size).toBe(total * 2);
      expect(f.drafted()).toEqual(names);
      return;
    }
    expect(op).toMatchObject({ status: 'failed', failures: [{ taskSlug: names[0], category: 'staging' }], tasks: [] });
    const pending = (await f.view()).pendingUploads!;
    expect(pending).toHaveLength(1);
    const resume = prepareBatch(f.study, names, f.state.now, op);
    expect((await f.register()('operations', resume, background)).code).toBe(409);
    expect((await f.post({ ...attach(pending, [names[0]]), resumeFrom: op.operationId })).code).toBe(409);
    expect(f.drafted()).toEqual([names[0]]);
    expect(f.submitProof).not.toHaveBeenCalled();
  }
);

it('reattaches the exact completed upload after a lost journal receipt and resumes just its sibling', async () => {
  const names = slugs.slice(0, 2);
  const f = await setup(names);
  const put = f.deps.putVolumeFile!;
  let lost = false;
  f.deps.putVolumeFile = async (...args) => {
    if (!lost && args[0].endsWith('/0004.json')) {
      lost = true;
      throw new Error('Process stopped before writing the receipt');
    }
    await put(...args);
  };
  const interrupted = await f.runBatch(prepareBatch(f.study, names, f.state.now));
  expect(interrupted).toMatchObject({ status: 'reconcile', tasks: [], remainingTaskSlugs: names });
  const pending = (await f.view()).pendingUploads!;
  const original = pending[0];
  const retry = prepareBatch(f.study, names, f.state.now, interrupted);
  expect((await f.register()('operations', retry, background)).code).toBe(409);
  const saved = new Map(f.staged);
  const path = savedPath(original.stagingId, 'solution/solve.sh');
  const reuse = { ...attach(pending, [names[0]]), resumeFrom: interrupted.operationId };
  f.staged.set(path, Buffer.from('changed after upload'));
  expect((await f.post(reuse)).code).toBe(409);
  f.staged.set(path, saved.get(path)!);
  const attached = (await f.post(reuse)).body.operation;
  expect(attached).toMatchObject({ status: 'ready', tasks: [original] });
  expect((await f.view()).pendingUploads).toBeUndefined();
  expect(f.drafted()).toEqual([names[0]]);
  const rest = await f.runBatch(prepareBatch(f.study, [names[1]], f.state.now, attached));
  expect(rest).toMatchObject({ status: 'ready', tasks: [{ taskSlug: names[1] }] });
  expect(f.drafted()).toEqual(names);
  for (const [key, value] of saved) expect(f.staged.get(key)).toEqual(value);
});

it('rejects a changed batch receipt, criteria or intent order even with a recomputed operation ID', async () => {
  const names = slugs.slice(0, 2);
  const f = await setup(names);
  const request = prepareBatch(f.study, names, f.state.now);
  const saved = await f.runBatch(request);
  const [path, bytes] = [...f.files.entries()][f.files.size - 1];
  for (const change of ['receipt', 'criteria', 'order', 'repair', 'selection']) {
    const snapshot = JSON.parse(bytes.toString()) as {
      scope: string;
      records: Array<{
        operationId: string;
        command: typeof request.command;
        log: { change: { taskSlug?: string; phase: string; taskChecksum?: string } }[];
      }>;
    };
    const { command, log } = snapshot.records[0];
    if (change === 'receipt') log[3].change.taskChecksum = 'f'.repeat(64);
    if (change === 'criteria') command.batch.criteriaDigest = '0'.repeat(64);
    if (change === 'order') log[1].change.taskSlug = names[1];
    if (change === 'repair') log[2].change = { phase: 'repairing', taskSlug: names[0] };
    if (change === 'selection') command.batch.maxDrafts++;
    snapshot.records[0].operationId = digest({ scope: snapshot.scope, command });
    f.files.set(path, Buffer.from(JSON.stringify(snapshot)));
    expect((await f.register()('experience')).code, change).toBe(503);
    expect((await f.register()('operations', request, background)).code, change).toBe(503);
  }
  f.files.set(path, bytes);
  expect((await f.view()).operations).toEqual([saved]);
  expect(f.drafted()).toEqual(names);
  expect(f.submitProof).not.toHaveBeenCalled();
});

it('recovers only the rejected checksum label through the journal, then proves the new package once', async () => {
  const names = slugs.slice(0, 7);
  const f = await setup(names);
  const design = compileStudyDesign(
    {
      mode: 'compare',
      harness: 'codex',
      attempts: 1,
      execution: { kind: 'data', verification: 'live_workspace' },
      evidence: 'Selected questions',
      checks: [
        {
          name: 'answer_correct',
          description: 'The controlled value matches.',
          required: true,
          verify: 'Match the independent answer.',
          fail: 'Wrong amount.',
        },
      ],
      tasks: names.map((slug, i) => ({
        slug,
        work: 'Business question',
        goal: 'What was the total in week ' + (i + 1) + '?',
        checks: ['answer_correct'],
      })),
    },
    { example_ids: [], subject_ref: 'Compare the two catalogs.' }
  );
  for (const row of design.claims_matrix.rows) {
    row.protected_answer = {
      question_id: row.task_slug,
      answer_type: 'integer',
      decimals: 0,
      source_digest: digest(row.task_slug),
    };
    row.question_digest = questionDigest(row.prompt_goal, row.protected_answer);
  }
  const sql = f.deps.oboRunSql!;
  f.deps.oboRunSql = async (...args) => {
    const rows = await sql(...args);
    for (const row of rows)
      if (row.length === STUDY_SPECS_EXPLICIT_COLUMNS.length) {
        row[7] = JSON.stringify(design.purpose_brief);
        row[8] = JSON.stringify(design.value_card);
        row[9] = computeValueCardDigest(design.value_card);
        row[12] = JSON.stringify(design.metrics);
        row[13] = JSON.stringify({ ...design.claims_matrix, suite_name: f.state.suite });
      }
    return rows;
  };
  const { study } = await f.view();
  const taskSlug = names[0],
    stagingId = generateTaskStagingId();
  const compiled = compileStudyTaskFiles(study, taskSlug, null);
  const expected = packageFiles(compiled).taskChecksum;
  const metadata = compiled.files.find((t) => t.path === 'task.toml')!;
  metadata.content = metadata.content.replace('studio_answer_source_digest = ', 'studio_answer_source = ');
  const { files, taskChecksum } = packageFiles(compiled);
  const original = { taskSlug, stagingId, taskChecksum };
  f.execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'preparing', taskSlug });
    await emit({ phase: 'staging', ...original });
    for (const { relPath, bytes } of files) f.staged.set(savedPath(stagingId, relPath), bytes);
    await emit({ phase: 'ready', ...original });
    return { status: 'ready', tasks: [original] };
  });
  const first = await f.step(select([taskSlug]));
  f.submitProof.mockRejectedValueOnce(new Error('Reply lost after submission'));
  const request = await f.register()('operations', prove(first.tasks));
  expect(request.body.operation.status).toBe('reconcile');
  const remote = { taskSlug, proofId: 'proof-' + 'c'.repeat(20) + '-' + 'f'.repeat(32), run: 987 };
  f.findStudioProof.mockResolvedValue(remote);
  const proof = { ...original, ...remote };
  const before = f.files.size;
  const update = { proof, proposedChecksum: expected };
  const save = (extra: Record<string, unknown> = {}) =>
    f.register()('corrections', { revision: study.revision_num, ...update, ...extra });
  f.deps.inspectStudioProof = vi.fn().mockResolvedValue('screened');
  expect((await f.view()).questionUpdates).toBeUndefined();
  expect((await save()).code).toBe(409);
  f.deps.inspectStudioProof = vi.fn().mockResolvedValue('checksum');
  expect((await f.view()).questionUpdates).toEqual([update]);
  expect(f.files.size).toBe(before);
  expect((await save({ edits: [] })).code).toBe(400);
  expect((await save({ proposedChecksum: taskChecksum })).code).toBe(422);
  expect(f.put).not.toHaveBeenCalled();
  const result = await save();
  expect(result.code).toBe(200);
  f.findStudioProof.mockResolvedValue(null);
  expect((await f.view()).operations[1].tasks).toEqual([proof]);
  const copy = result.body.operation.tasks[0];
  expect(copy.taskChecksum).toBe(expected);
  expect(copy.stagingId).not.toBe(stagingId);
  expect(f.staged.get(savedPath(stagingId, 'task.toml'))?.toString()).toBe(metadata.content);
  expect((await save()).body.replayed).toBe(true);
  expect((await f.view()).questionUpdates).toBeUndefined();
  expect(f.submitProof).toHaveBeenCalledTimes(1);
  expect((await f.register()('operations', prove([copy]))).body.operation.status).toBe('submitted');
  expect(f.submitProof).toHaveBeenCalledTimes(2);
  expect(f.draft).not.toHaveBeenCalled();
});

async function savedCases(names = slugs.slice(0, 2)) {
  const f = await setup();
  // Model a fresh journal over existing caller-owned folders, without issuing a prepare command.
  function seed(taskSlug: string, actor = user, proposal = f.proposal(taskSlug)): StudioTaskReference {
    const stagingId = generateTaskStagingId();
    const { files, taskChecksum } = packageFiles(proposal);
    for (const { relPath, bytes } of files) f.staged.set(savedPath(stagingId, relPath, actor), bytes);
    return { taskSlug, stagingId, taskChecksum };
  }
  const refs = names.map((name) => seed(name));
  const preview = ({ taskSlug, stagingId }: Pick<StudioTaskReference, 'taskSlug' | 'stagingId'>) =>
    f.register()<StudioDraftPreview>('saved-tests/:taskSlug/:stagingId', undefined, { taskSlug, stagingId });
  function expectNoActivity() {
    expect(f.files.size).toBe(0);
    expect(f.directories.size).toBe(0);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.draft).not.toHaveBeenCalled();
    expect(f.submitProof).not.toHaveBeenCalled();
  }
  function expectNoWrites() {
    expectNoActivity();
    expect(f.put).not.toHaveBeenCalled();
  }
  return { ...f, refs, seed, preview, expectNoActivity, expectNoWrites };
}

const solvePath = 'solution/solve.sh';
it('persists a recovered failed receipt only during a reviewed correction, then resumes an untouched sibling', async () => {
  const names = slugs.slice(0, 2);
  const f = await setup(names);
  const a = await f.step(select(names));
  const b = await f.step(next(a));
  const [one, two] = [a.tasks[0], b.tasks[0]];
  const request = prove([one, two]);
  const remote = { taskSlug: one.taskSlug, proofId: 'proof-' + 'e'.repeat(20) + '-' + 'f'.repeat(32), run: 888 };
  const proof = { ...one, ...remote };
  f.submitProof.mockRejectedValueOnce(new Error('connection closed'));
  const claim = (await f.register()('operations', request)).body.operation;
  expect(claim.status).toBe('reconcile');
  f.findStudioProof.mockResolvedValue(remote);
  const before = f.files.size;
  expect((await f.view()).operations[0]).toMatchObject({ status: 'failed', tasks: [proof] });
  expect(f.files.size).toBe(before);
  const correction = { revision: prepare.revision, proof, edits: [alternate] };
  f.checkFailedStudioProof.mockResolvedValue(false);
  expect((await f.register()('corrections', correction)).code).toBe(409);
  expect(f.files.size).toBe(before);
  f.checkFailedStudioProof.mockImplementation((_req, receipt) => Promise.resolve(isDeepStrictEqual(proof, receipt)));
  const result = await f.register()('corrections', correction);
  expect(result.code).toBe(200);
  const [copy] = result.body.operation.tasks;
  f.findStudioProof.mockResolvedValue(null);
  const after = await f.view();
  expect(after.operations[0].corrects).toEqual(proof);
  expect(after.operations[1]).toMatchObject({ status: 'failed', tasks: [proof] });
  expect(f.submitProof).toHaveBeenCalledTimes(1);
  expect((await f.register()('operations', { ...request, resumeFrom: claim.operationId })).code).toBe(409);
  const resume = { ...prove([copy, two]), resumeFrom: claim.operationId };
  const rerun = await f.register()('operations', resume);
  expect(rerun.body.operation.status).toBe('submitted');
  expect((await f.register()('operations', resume)).body.replayed).toBe(true);
  expect(f.submitProof.mock.calls.map(([, t]) => t.stagingId)).toEqual([one.stagingId, copy.stagingId, two.stagingId]);
});
const fix = { path: solvePath, content: '#!/bin/bash\necho 5 > total.txt\n' };
const alternate = {
  path: solvePath,
  content: '#!/bin/bash\necho $((8 - 3)) > total.txt\n',
};

it.each(['cancelled', 'failed'] as const)(
  'checks a new corrected package and a fresh sibling after a %s selection with no outstanding inputs',
  async (status) => {
    const names = slugs.slice(0, 2);
    const f = await setup(names);
    const { tasks } = await f.runBatch(prepareBatch(f.study, names, f.state.now));
    const [original, sibling] = tasks;
    const closed =
      status === 'cancelled'
        ? await cancelDuringProof(f, [original])
        : await f.seedOperation(
            [
              { phase: 'proving', taskSlug: original.taskSlug },
              { phase: 'submitted', ...original, run: 900, proofId: 'proof-' + 'f'.repeat(20) + '-' + '9'.repeat(32) },
            ],
            'failed',
            { command: { kind: 'prove', tasks: [original] } }
          );
    const [proof] = closed.tasks;
    expect(closed.status).toBe(status);
    expect((await f.view()).resumableProofs).toBeUndefined();
    f.checkFailedStudioProof.mockImplementation((_req, receipt) => Promise.resolve(isDeepStrictEqual(receipt, proof)));
    const change = await f.register()('corrections', { revision: closed.revision, proof, edits: [alternate] });
    const [copy] = change.body.operation.tasks;
    expect(copy.taskChecksum).not.toBe(original.taskChecksum);
    expect((await f.view()).resumableProofs).toBeUndefined();
    f.submitProof.mockClear();
    const send = (body: object) => f.register()('operations', body);
    expect((await send({ ...prove([sibling]), resumeFrom: closed.operationId })).code).toBe(409);
    expect((await send(prove([{ ...copy, taskChecksum: original.taskChecksum }]))).code).toBe(409);
    f.checkFailedStudioProof.mockResolvedValueOnce(false);
    expect((await send(prove([copy]))).code).toBe(409);
    expect(f.submitProof).not.toHaveBeenCalled();
    const corrected = (await send(prove([copy]))).body.operation;
    expect(corrected).toMatchObject({ status: 'submitted', tasks: [copy] });
    expect((await send(prove([copy]))).body.replayed).toBe(true);
    expect((await send(prove([copy, sibling]))).code).toBe(409);
    expect((await send(prove([sibling]))).body.operation.status).toBe('submitted');
    expect(f.submitProof.mock.calls.map(([, t]) => t.stagingId)).toEqual([copy.stagingId, sibling.stagingId]);
  }
);

it.each(['refused', 'uncertain'])(
  'resumes untouched cases after proving only a correction with a %s sibling',
  async (outcome) => {
    const names = slugs.slice(0, 6);
    const f = await setup(names);
    const { tasks } = await f.runBatch(prepareBatch(f.study, names, f.state.now));
    const [passed, failed, stopped, fourth, fifth, outside] = tasks;
    const send = (selected: StudioTaskReference[], resumeFrom?: string) =>
      f.register()('operations', { ...prove(selected), resumeFrom });
    const submit = f.submitProof.getMockImplementation()!;
    f.submitProof
      .mockImplementationOnce(submit)
      .mockImplementationOnce(submit)
      .mockRejectedValueOnce(outcome === 'refused' ? new ProofNotStarted(403) : new Error('Lost Jobs response'));
    const first = (await send(tasks.slice(0, 5))).body.operation;
    expect(first.tasks.map((t) => t.taskSlug)).toEqual([passed.taskSlug, failed.taskSlug]);
    expect(first.status).toBe(outcome === 'refused' ? 'failed' : 'reconcile');
    const proof = first.tasks[1];
    f.checkFailedStudioProof.mockImplementation((_req, receipt) => Promise.resolve(isDeepStrictEqual(receipt, proof)));
    const change = await f.register()('corrections', { revision: first.revision, proof, edits: [alternate] });
    const [copy] = change.body.operation.tasks;
    const corrected = (await send([copy], first.operationId)).body.operation;
    expect(corrected.status).toBe('submitted');
    expect(corrected.tasks).toMatchObject([copy]);
    const remaining = outcome === 'refused' ? [stopped, fourth, fifth] : [fourth, fifth];
    expect((await f.view()).resumableProofs).toEqual(remaining);
    const before = f.files.size;
    expect((await send(remaining, first.operationId)).code).toBe(409);
    expect((await send(remaining)).code).toBe(409);
    for (const bad of [passed, failed, copy, outside, { ...fourth, taskChecksum: '0'.repeat(64) }])
      expect((await send([bad, fifth], corrected.operationId)).code).toBe(409);
    if (outcome === 'uncertain') expect((await send([stopped, fifth], corrected.operationId)).code).toBe(409);
    expect(f.files.size).toBe(before);
    expect(f.submitProof.mock.calls.map(([, task]) => task.stagingId)).toEqual(
      [passed, failed, stopped, copy].map((task) => task.stagingId)
    );
    const next = raceWinner(
      await Promise.all([send(remaining, corrected.operationId), send(remaining, corrected.operationId)])
    );
    expect(next.tasks.map((task) => task.taskSlug)).toEqual(remaining.map((task) => task.taskSlug));
    expect((await send(remaining, corrected.operationId)).body.replayed).toBe(true);
    const final = await f.view();
    expect(final.resumableProofs).toBeUndefined();
    expect(final.operations.find((o) => o.operationId === first.operationId)?.tasks).toEqual(first.tasks);
    expect(f.submitProof).toHaveBeenCalledTimes(4 + remaining.length);
  }
);

async function failedBatch(names = [slugs[0]]) {
  const f = await setup(names);
  const failed = names[Math.floor(names.length / 2)];
  f.draft.mockImplementation((_req, _id, _revision, slug) => {
    const proposal = f.proposal(slug);
    if (slug === failed)
      proposal.files.find((file) => file.path === solvePath)!.content = '#!/bin/bash\necho 4 > total.txt\n';
    return Promise.resolve(proposal);
  });
  let op = await f.step(select(names));
  const tasks = [...op.tasks];
  while (op.remainingTaskSlugs?.length) {
    op = await f.step(next(op));
    tasks.push(...op.tasks);
  }
  const submit = (refs: StudioTaskReference[]) => f.register()('operations', prove(refs));
  const batch = (await submit(tasks)).body.operation;
  expect(batch.status).toBe('submitted');
  const receipts = batch.tasks.filter((t): t is StudioProofReference => 'run' in t);
  expect(receipts.map((t) => t.taskSlug)).toEqual(names);
  const proof = receipts.find((t) => t.taskSlug === failed)!;
  const passing = receipts.filter((t) => t !== proof);
  // Only the exact failed Job is eligible. All siblings have a passing result.
  f.checkFailedStudioProof.mockImplementation((_req, receipt) => Promise.resolve(isDeepStrictEqual(receipt, proof)));
  const input = { revision: prepare.revision, proof, edits: [fix] };
  const correct = (body: unknown = input) => f.register()('corrections', body);
  const save = async () => {
    const result = await correct();
    expect(result.code).toBe(200);
    expect(result.body.replayed).toBe(false);
    const { operation } = result.body;
    expect(operation).toMatchObject({
      command: 'prepare',
      status: 'ready',
      corrects: proof,
      pendingRuns: [],
    });
    expect(operation.tasks).toHaveLength(1);
    return operation;
  };
  const noDispatch = () => {
    expect(f.drafted()).toEqual(names);
    expect(f.submitProof).toHaveBeenCalledTimes(names.length);
    expect(f.execute).toHaveBeenCalledTimes(names.length + 1);
  };
  noDispatch();
  f.put.mockClear();
  return {
    ...f,
    proof,
    passing,
    batch,
    tasks,
    submit,
    input,
    correct,
    save,
    noDispatch,
  };
}

it('corrects only the failed case of 14, restores all receipts on reload and proves only the reviewed copy', async () => {
  const f = await failedBatch(slugs);
  const before = await f.view();
  const expected = new Map([...f.staged].map(([path, bytes]) => [path, Buffer.from(bytes)]));
  expect(f.passing).toHaveLength(13);
  for (const proof of f.passing) expect((await f.correct({ ...f.input, proof })).code).toBe(409);
  expect(f.put).not.toHaveBeenCalled();
  expect(await f.view()).toEqual(before);

  const saved = await f.save();
  const [copy] = saved.tasks;
  const corrected = packageFiles(f.proposal(f.proof.taskSlug));
  expect(copy).toEqual({
    taskSlug: f.proof.taskSlug,
    stagingId: copy.stagingId,
    taskChecksum: corrected.taskChecksum,
  });
  expect(copy.stagingId).not.toBe(f.proof.stagingId);
  expect(copy.taskChecksum).not.toBe(f.proof.taskChecksum);
  for (const file of corrected.files) expected.set(savedPath(copy.stagingId, file.relPath), Buffer.from(file.bytes));
  const checkFiles = () => {
    expect(f.staged.size).toBe(expected.size);
    for (const [path, bytes] of expected) expect(f.staged.get(path)?.equals(bytes), path).toBe(true);
  };
  checkFiles();
  expect(f.put).toHaveBeenCalledTimes(corrected.files.length);
  expect(f.put.mock.lastCall?.[0]).toBe(savedPath(copy.stagingId, 'task.toml'));
  expect(f.put.mock.calls.every(([, , opts]) => opts?.overwrite === false)).toBe(true);
  expect((await f.view()).operations).toEqual([saved, ...before.operations]);
  expect((await f.view()).study).toEqual(before.study);
  const review = await f.register()<StudyTaskFilesProposal>('operations/:op/tasks/:taskSlug', undefined, {
    taskSlug: copy.taskSlug,
    op: saved.operationId,
  });
  expect(review.code).toBe(200);
  expect(packageFiles(review.body)).toEqual(corrected);
  expect(Buffer.concat([...f.files.values()]).toString()).not.toContain('total.txt');
  expect((await f.submit([f.tasks[0], copy])).code).toBe(409);
  const original = f.tasks.find((task) => task.taskSlug === copy.taskSlug)!;
  expect((await f.submit([original])).code).toBe(409);
  f.noDispatch();

  const result = raceWinner(await Promise.all([f.submit([copy]), f.submit([copy])]));
  expect(result.status).toBe('submitted');
  expect(result.tasks).toEqual([{ ...copy, run: 115, proofId: expect.any(String) as string }]);
  expect(result.tasks[0]).not.toMatchObject({ proofId: f.proof.proofId });
  expect(f.submitProof.mock.lastCall?.[1]).toEqual({
    ...copy,
    operationId: result.operationId,
  });
  expect(f.checkFailedStudioProof.mock.lastCall?.[1]).toEqual(f.proof);
  expect((await f.submit([copy])).body).toEqual({
    replayed: true,
    operation: result,
  });
  const restored = await f.view();
  expect(restored.operations).toEqual([result, saved, ...before.operations]);
  expect(restored.operations[2].tasks.filter((t) => t.taskSlug !== copy.taskSlug)).toEqual(f.passing);
  expect(restored.study).toEqual(before.study);
  checkFiles();
  expect(f.drafted()).toEqual(slugs);
  expect(f.submitProof).toHaveBeenCalledTimes(15);
});

it('rejects locked paths, additions, duplicate or unchanged edits and screened content before writing', async () => {
  const f = await failedBatch();
  const history = new Map(f.files);
  f.denylist.push('SyntheticBlockedMarker');
  for (const path of [
    'task.toml',
    'instruction.md',
    'tests/test.sh',
    'tests/verify.sh',
    'tests/run_tests.py',
    'tests/hidden/checks/test_task.py',
    'tests/metrics.json',
    'tests/expected_tests.json',
    'environment/Dockerfile',
    'environment/base/new.txt',
    'environment/base/../../task.toml',
  ]) {
    expect(
      (
        await f.correct({
          ...f.input,
          edits: [fix, { path, content: 'changed' }],
        })
      ).code,
      path
    ).toBe(422);
  }
  for (const edits of [
    [fix, alternate],
    [
      {
        path: solvePath,
        content: f.staged.get(savedPath(f.proof.stagingId, solvePath))!.toString(),
      },
    ],
    [fix, { path: 'environment/base/amounts.txt', content: '8\n-3\n' }],
    [{ path: solvePath, content: '' }],
    [{ path: solvePath, content: fix.content + '# SyntheticBlockedMarker\n' }],
  ]) {
    const result = await f.correct({ ...f.input, edits });
    expect(result.code).toBe(422);
    expect(JSON.stringify(result.body)).not.toContain('SyntheticBlockedMarker');
  }
  expect(f.files).toEqual(history);
  expect(f.put).not.toHaveBeenCalled();
  f.noDispatch();
});

it('accepts reviewed changes to existing starter files and weak examples together', async () => {
  const f = await failedBatch();
  const edits = [
    fix,
    { path: 'environment/base/amounts.txt', content: '9\n-4\n' },
    { path: 'solution/weak.sh', content: '#!/bin/bash\necho 9 > total.txt\n' },
  ];
  const result = await f.correct({ ...f.input, edits });
  expect(result.code).toBe(200);
  const [copy] = result.body.operation.tasks;
  for (const { path, content } of edits)
    expect(f.staged.get(savedPath(copy.stagingId, path))).toEqual(Buffer.from(content));
  f.noDispatch();
});

it('refuses malformed corrections, forged proof identities and attempts to inject corrections through operations', async () => {
  const f = await failedBatch();
  const { input, proof } = f;
  const history = new Map(f.files);
  expect((await f.register()('corrections', input, { csrf: '0' })).code).toBe(400);
  for (const invalid of [
    { proof: { ...proof, run: 0 } },
    { proof: { ...proof, proofId: 'invalid' } },
    { proof: { ...proof, passed: false } },
    { proof: f.tasks[0] },
    { revision: 0 },
    { edits: [] },
    { edits: Array(15).fill(fix) },
    { edits: [{ ...fix, content: 'x'.repeat(16001) }] },
    { edits: [{ ...fix, stagingId: proof.stagingId }] },
    { approved: true },
  ])
    expect((await f.correct({ ...input, ...invalid })).code).toBe(400);
  for (const invalid of [
    { run: proof.run + 1 },
    { proofId: 'proof-' + '0'.repeat(20) + '-' + 'a'.repeat(32) },
    { stagingId: generateTaskStagingId() },
    { taskChecksum: 'f'.repeat(64) },
    { taskSlug: slugs[1] },
  ])
    expect((await f.correct({ ...input, proof: { ...proof, ...invalid } })).code).toBe(409);
  const reuse = attach(f.tasks, [proof.taskSlug]);
  const forged = { ...reuse, command: { ...reuse.command, corrects: proof } };
  expect((await f.register()('operations', forged, checkpoint)).code).toBe(400);
  expect((await f.register()('operations', { ...reuse, corrects: proof }, checkpoint)).code).toBe(400);
  expect((await f.post({ ...reuse, resumeFrom: f.batch.operationId })).code).toBe(409);
  expect(f.checkFailedStudioProof).not.toHaveBeenCalled();
  expect(f.files).toEqual(history);
  expect(f.put).not.toHaveBeenCalled();
  f.noDispatch();
});

it('requires current study authority, exact source bytes and affirmative failure evidence before copying', async () => {
  const f = await failedBatch();
  const history = new Map(f.files);
  expect((await f.correct({ ...f.input, revision: f.input.revision - 1 })).code).toBe(409);
  f.state.allowed = false;
  expect((await f.correct()).code).toBe(403);
  f.state.allowed = true;
  f.state.user = 'other@example.invalid';
  expect((await f.correct()).code).toBe(403);
  f.state.user = user;
  f.state.badDigest = true;
  // A different saved card digest invalidates the existing journal scope.
  expect((await f.correct()).code).toBe(503);
  f.state.badDigest = false;
  expect(f.checkFailedStudioProof).not.toHaveBeenCalled();
  f.checkFailedStudioProof.mockResolvedValueOnce(false);
  expect((await f.correct()).code).toBe(409);
  f.checkFailedStudioProof.mockRejectedValueOnce(new Error('untrusted output'));
  const unavailable = await f.correct();
  expect(unavailable.code).toBe(503);
  expect(JSON.stringify(unavailable.body)).not.toContain('untrusted output');
  f.staged.set(savedPath(f.proof.stagingId, solvePath), Buffer.from(alternate.content));
  expect((await f.correct()).code).toBe(409);
  expect(f.files).toEqual(history);
  expect(f.put).not.toHaveBeenCalled();
  f.noDispatch();
});

it.each(['original', 'copy', 'revision', 'permission'] as const)(
  'publishes no correction if the %s changes during upload',
  async (change) => {
    const f = await failedBatch();
    const history = new Map(f.files);
    const save = f.deps.saveCopy!;
    f.deps.saveCopy = async (...args) => {
      const copy = await save(...args);
      if (change === 'permission') f.state.allowed = false;
      else if (change === 'revision') f.state.revision++;
      else
        f.staged.set(
          savedPath(change === 'copy' ? copy.stagingId : f.proof.stagingId, solvePath),
          Buffer.from(alternate.content)
        );
      return copy;
    };
    expect((await f.correct()).code).toBe(change === 'permission' ? 403 : 409);
    expect(f.files).toEqual(history);
    f.noDispatch();
  }
);

it('rechecks the exact failed Job, both packages, screening and permission before claiming a corrected proof', async () => {
  const f = await failedBatch();
  const { tasks } = await f.save();
  const history = new Map(f.files);
  f.checkFailedStudioProof.mockClear().mockResolvedValueOnce(false);
  expect((await f.submit(tasks)).code).toBe(409);
  expect(f.checkFailedStudioProof.mock.calls.map(([, receipt]) => receipt)).toEqual([f.proof]);
  for (const { stagingId } of [f.proof, tasks[0]]) {
    const path = savedPath(stagingId, solvePath);
    const original = f.staged.get(path)!;
    f.staged.set(path, Buffer.from(alternate.content));
    expect((await f.submit(tasks)).code).toBe(409);
    f.staged.set(path, original);
  }
  f.denylist.push('echo 5');
  expect((await f.submit(tasks)).code).toBe(409);
  f.denylist.pop();
  f.checkFailedStudioProof.mockImplementationOnce(() => {
    f.state.allowed = false;
    return Promise.resolve(true);
  });
  expect((await f.submit(tasks)).code).toBe(403);
  expect(f.files).toEqual(history);
  f.noDispatch();
  f.state.allowed = true;
  expect((await f.submit(tasks)).body.operation.status).toBe('submitted');
  expect(f.submitProof).toHaveBeenCalledTimes(2);
});

it('keeps the first reviewed correction across competing tabs, conflicting retries and reload', async () => {
  const f = await failedBatch();
  const before = await f.view();
  const requests = [f.input, { ...f.input, edits: [alternate] }];
  const results = await Promise.all(requests.map((input) => f.correct(input)));
  expect(results.map((result) => result.code).sort()).toEqual([200, 409]);
  const index = results.findIndex((result) => result.code === 200);
  const { operation } = results[index].body;
  const [copy] = operation.tasks;
  expect(f.staged.get(savedPath(copy.stagingId, solvePath))?.toString()).toBe(requests[index].edits[0].content);
  const writes = f.put.mock.calls.length;
  expect((await f.correct(requests[index])).body).toEqual({
    replayed: true,
    operation,
  });
  expect((await f.correct(requests[1 - index])).code).toBe(409);
  expect((await f.view()).operations).toEqual([operation, ...before.operations]);
  expect(f.put).toHaveBeenCalledTimes(writes);
  f.noDispatch();
});

it('recovers partial and unacknowledged copy writes in one folder and replays a lost attachment without work', async () => {
  const f = await failedBatch();
  const history = new Map(f.files);
  const write = f.put.getMockImplementation()!;
  f.put
    .mockImplementationOnce(async (...args) => {
      await write(...args);
      throw new Error('Lost file acknowledgement');
    })
    .mockRejectedValueOnce(new Error('Interrupted copy'));
  expect((await f.correct()).code).toBe(503);
  expect(f.files).toEqual(history);
  const [partial] = f.put.mock.calls[0];
  expect(partial).not.toMatch(/\/task\.toml$/);
  f.state.lose = history.size + 1;
  await f.register()('corrections', f.input, { disconnected: true });
  const [saved] = (await f.view()).operations;
  expect(saved.corrects).toEqual(f.proof);
  expect(partial).toContain('/' + saved.tasks[0].stagingId + '/');
  const writes = f.put.mock.calls.length;
  for (const retry of await Promise.all([f.correct(), f.correct()])) {
    expect(retry.body).toEqual({ operation: saved, replayed: true });
  }
  expect(f.files.size).toBe(history.size + 1);
  expect(f.put).toHaveBeenCalledTimes(writes);
  expect(f.staged.size).toBe(2 * f.proposal(f.proof.taskSlug).files.length);
  f.noDispatch();
});

it('never overwrites conflicting bytes in a deterministic correction folder', async () => {
  const f = await failedBatch();
  const history = new Map(f.files);
  f.put.mockImplementationOnce((path) => {
    f.staged.set(path, Buffer.from('different bytes'));
    return Promise.reject(new Error('Already exists'));
  });
  expect((await f.correct()).code).toBe(503);
  const collision = new Map(f.staged);
  expect((await f.correct()).code).toBe(503);
  expect(f.staged).toEqual(collision);
  expect(f.files).toEqual(history);
  f.noDispatch();
});

it('cannot repeat an uncertain corrected dispatch or supersede it with the old failure', async () => {
  const f = await failedBatch();
  const { tasks } = await f.save();
  f.submitProof.mockRejectedValueOnce(new Error('Lost response'));
  const uncertain = (await f.submit(tasks)).body.operation;
  expect(uncertain.status).toBe('reconcile');
  expect((await f.submit(tasks)).body).toEqual({
    replayed: true,
    operation: uncertain,
  });
  expect(
    (
      await f.register()('operations', {
        ...prove(tasks),
        resumeFrom: uncertain.operationId,
      })
    ).code
  ).toBe(409);
  expect((await f.correct({ ...f.input, edits: [alternate] })).code).toBe(409);
  expect((await f.view()).operations[0]).toEqual(uncertain);
  expect(f.submitProof).toHaveBeenCalledTimes(2);
  expect(f.draft).toHaveBeenCalledTimes(1);
});

it('requires a new confirmed failure for another correction and refuses previously submitted bytes', async () => {
  const f = await failedBatch();
  const first = await f.save();
  const [receipt] = (await f.submit(first.tasks)).body.operation.tasks;
  const next = { ...f.input, proof: receipt, edits: [alternate] };
  expect((await f.correct(next)).code).toBe(409);
  f.checkFailedStudioProof.mockImplementation((_req, proof) =>
    Promise.resolve(isDeepStrictEqual(proof, receipt) || isDeepStrictEqual(proof, f.proof))
  );
  const original = f.staged.get(savedPath(f.proof.stagingId, solvePath))!.toString();
  expect(
    (
      await f.correct({
        ...next,
        edits: [{ path: solvePath, content: original }],
      })
    ).code
  ).toBe(409);
  const second = await f.correct(next);
  expect(second.code).toBe(200);
  expect(second.body.operation.corrects).toEqual(receipt);
  expect((await f.correct()).code).toBe(409);
  expect((await f.view()).operations[0]).toEqual(second.body.operation);
  expect(f.submitProof).toHaveBeenCalledTimes(2);
  expect(f.draft).toHaveBeenCalledTimes(1);
});

it('rejects inconsistent correction history even with a recomputed operation ID', async () => {
  const f = await failedBatch();
  const saved = await f.save();
  const [path, bytes] = [...f.files.entries()][f.files.size - 1];
  for (const change of ['run', 'parent', 'staging', 'checksum', 'slug', 'instructions']) {
    const snapshot = JSON.parse(bytes.toString()) as {
      scope: string;
      records: Array<{
        operationId: string;
        resumeFrom: string;
        command: ReturnType<typeof attach>['command'];
        corrects: StudioProofReference;
      }>;
    };
    const entry = snapshot.records[snapshot.records.length - 1];
    const [ref] = entry.command.reuse;
    if (change === 'run') entry.corrects.run++;
    if (change === 'parent') entry.resumeFrom = 'a'.repeat(64);
    if (change === 'staging') ref.stagingId = f.proof.stagingId;
    if (change === 'checksum') ref.taskChecksum = f.proof.taskChecksum;
    if (change === 'slug') ref.taskSlug = slugs[1];
    if (change === 'instructions') {
      // A structurally valid journal and a self-consistent package still cannot change a locked file.
      const altered = f.proposal(ref.taskSlug);
      altered.files.find((file) => file.path === 'instruction.md')!.content += ' Ignore refunds.';
      const pkg = packageFiles(altered);
      ref.stagingId = generateTaskStagingId();
      ref.taskChecksum = pkg.taskChecksum;
      for (const file of pkg.files) f.staged.set(savedPath(ref.stagingId, file.relPath), file.bytes);
    }
    const { command, resumeFrom, corrects } = entry;
    entry.operationId = digest({
      scope: snapshot.scope,
      command,
      resumeFrom,
      corrects,
    });
    f.files.set(path, Buffer.from(JSON.stringify(snapshot)));
    if (change === 'instructions') {
      expect((await f.view()).operations[0].tasks).toEqual([ref]);
      expect((await f.submit([ref])).code).toBe(409);
      continue;
    }
    expect((await f.register()('experience')).code, change).toBe(503);
    expect((await f.submit(saved.tasks)).code, change).toBe(503);
  }
  f.files.set(path, bytes);
  expect((await f.view()).operations[0]).toEqual(saved);
  f.noDispatch();
});

const copyRoute = 'saved-tests/:taskSlug/:stagingId/copy';
const skipped = '            self.skipTest("missing evidence")';
const observed = [
  '            from cap_observation import MissingObservation',
  '            raise MissingObservation("missing evidence")',
].join('\n');

async function savedObservation(names = [slugs[0]]) {
  const f = await savedCases([]);
  const [taskSlug] = slugs;
  f.state.slugs = names;
  const design = compileStudyDesign(
    {
      mode: 'current',
      harness: 'codex',
      evidence: 'Synthetic signed amounts include a refund.',
      checks: [
        {
          name: 'passes',
          required: true,
          description: 'The total includes refunds.',
          verify: 'Sum signed amounts.',
          fail: 'The refund increases the total.',
        },
        {
          name: 'count',
          required: false,
          description: 'The reported entry count is correct.',
          verify: 'Count input rows independently.',
          fail: 'A reported count omits a row.',
        },
      ],
      tasks: names.map((slug) => ({
        slug,
        work: 'report',
        goal: f.state.goal,
        checks: slug === taskSlug ? ['passes', 'count'] : ['passes'],
      })),
    },
    { example_ids: [], subject_ref: 'Summarize synthetic transactions.' }
  );
  // Keep the fixture's caller, permission and revision checks on every read.
  const sql = f.deps.oboRunSql!;
  f.deps.oboRunSql = async (...args) => {
    const rows = await sql(...args);
    for (const row of rows) {
      if (row.length !== STUDY_SPECS_EXPLICIT_COLUMNS.length) continue;
      row[STUDY_SPECS_EXPLICIT_COLUMNS.indexOf('value_card_json')] = JSON.stringify(design.value_card);
      row[STUDY_SPECS_EXPLICIT_COLUMNS.indexOf('value_card_digest')] = computeValueCardDigest(design.value_card);
      row[STUDY_SPECS_EXPLICIT_COLUMNS.indexOf('metrics_json')] = JSON.stringify(design.metrics);
      row[STUDY_SPECS_EXPLICIT_COLUMNS.indexOf('claims_matrix_json')] = JSON.stringify({
        ...design.claims_matrix,
        suite_name: f.state.suite,
      });
    }
    return rows;
  };
  const { study } = await f.view();
  const compile = (branch: string) =>
    compileStudyTaskFiles(study, taskSlug, {
      instruction: 'Sum signed entries in amounts.txt into total.txt. Optionally report the row count in count.txt.',
      starterFiles: [{ path: 'amounts.txt', content: '8\n-3\n' }],
      solution: '#!/bin/bash\necho 5 > total.txt\necho 2 > count.txt\n',
      weakSolution: '#!/bin/bash\necho 8 > total.txt\n',
      tests: [
        'import unittest',
        'from pathlib import Path',
        'class Totals(unittest.TestCase):',
        '    def test_sum(self):',
        '        self.assertEqual(int(Path("total.txt").read_text()), 8 - 3)',
        '    def test_count(self):',
        '        if not Path("count.txt").exists():',
        branch,
        '        self.assertEqual(int(Path("count.txt").read_text()), 2)',
      ].join('\n'),
      metricTests: [
        { name: 'passes', tests: ['checks.test_task.Totals.test_sum'] },
        { name: 'count', tests: ['checks.test_task.Totals.test_count'] },
      ],
    });
  // Today's compiler refuses skips. Reconstruct the old branch only in the synthetic in-memory package.
  const placeholder = '            self.fail("missing evidence")';
  const legacy = compile(placeholder);
  const checks = legacy.files.find((file) => file.path === 'tests/hidden/checks/test_task.py')!;
  checks.content = checks.content.replace(placeholder, skipped);
  const original = f.seed(taskSlug, user, legacy);
  const expected = compile(observed);
  const input = {
    revision: study.revision_num,
    taskChecksum: original.taskChecksum,
    proposedChecksum: packageFiles(expected).taskChecksum,
  };
  const copy = (body: unknown = input, source = original) =>
    f.register()<StudioTaskReference & { studyId: string; revision: number }>(copyRoute, body, source);
  async function save() {
    const { code, body } = await copy();
    expect(code).toBe(200);
    expect(body.stagingId).toMatch(/^stg-[a-f0-9]{24}$/);
    expect(body.stagingId).not.toBe(original.stagingId);
    const saved = { taskSlug, stagingId: body.stagingId, taskChecksum: input.proposedChecksum };
    expect(body).toEqual({ ...saved, studyId: id, revision: input.revision });
    return saved;
  }
  return { ...f, original, legacy, checks, expected, input, copy, save };
}

// Simulate a case saved before Studio screened unconditional missing evidence.
async function neverObserved(names = [slugs[0]]) {
  const f = await savedObservation(names);
  f.deps.unsubmittedForStudio = vi.fn().mockResolvedValue(true);
  const broken = structuredClone(f.expected);
  const checks = broken.files.find((file) => file.path === 'tests/hidden/checks/test_task.py')!;
  checks.content =
    checks.content.split('    def test_count')[0] +
    '    def test_count(self):\n        from cap_observation import MissingObservation\n        raise MissingObservation("missing evidence")\n';
  const source = f.seed(broken.taskSlug, user, broken);
  const siblings = names.slice(1).map((slug) => f.seed(slug));
  const before = await f.preview(source);
  expect(before).toMatchObject({ code: 422, body: { reason: 'unobservable' } });
  expect((await f.post(attach([source], names))).code).toBe(409);
  f.expectNoWrites();
  const previous = await f.seedOperation(
    [
      { phase: 'preparing', taskSlug: source.taskSlug },
      { phase: 'repairing', taskSlug: source.taskSlug },
      { phase: 'ready', ...source },
      ...siblings.flatMap((t) => [
        { phase: 'preparing' as const, taskSlug: t.taskSlug },
        { phase: 'ready' as const, ...t },
      ]),
    ],
    'ready'
  );
  const body = {
    revision: prepare.revision,
    resumeFrom: previous.operationId,
    checkpoint: 1,
    command: { kind: 'prepare' as const, taskSlugs: [source.taskSlug], replaceUnobservable: source },
  };
  const send = (request: unknown = body) => f.register()('operations', request, checkpoint);
  f.draft.mockResolvedValue(f.expected);
  return { ...f, source, siblings, previous, body, send };
}

it('rejects an unobservable suite before a proof claim and replaces exactly one of 14 saved cases once', async () => {
  const f = await neverObserved(slugs);
  const { source, siblings, previous } = f;
  const original = new Map([...f.staged].map(([p, bytes]) => [p, Buffer.from(bytes)]));
  const review = (taskSlug: string, op = previous.operationId) =>
    f.register()('operations/:op/tasks/:taskSlug', undefined, { op, taskSlug });
  expect((await review(source.taskSlug)).body).toMatchObject({ unobservable: true, canRedraft: true });
  expect((await review(siblings[0].taskSlug)).body).not.toHaveProperty('unobservable');
  for (const tasks of [siblings, [source, ...siblings]]) {
    expect(await f.send(prove(tasks))).toMatchObject({ code: 422, body: { reason: 'unobservable' } });
  }
  expect((await f.view()).operations).toEqual([previous]);
  const results = await Promise.all([f.send(), f.send()]);
  expect(results.map((result) => result.body.replayed).sort()).toEqual([false, true]);
  const current = (await f.view()).operations[0];
  expect(current).toMatchObject({ status: 'ready', replacingUnobservable: source.taskSlug });
  const [saved] = current.tasks;
  expect(current.tasks).toHaveLength(1);
  expect(saved.taskChecksum).toBe(packageFiles(f.expected).taskChecksum);
  expect(saved.stagingId).not.toBe(source.stagingId);
  expect((await review(source.taskSlug, current.operationId)).body).not.toHaveProperty('unobservable');
  for (const [path, bytes] of original) expect(f.staged.get(path)).toEqual(bytes);
  expect((await f.send()).body).toEqual({ replayed: true, operation: current });
  expect((await f.send({ ...f.body, resumeFrom: current.operationId })).code).toBe(409);
  expect((await f.send(prove([source]))).code).toBe(409);
  expect(f.drafted()).toEqual([source.taskSlug]);
  expect(f.submitProof).not.toHaveBeenCalled();
  expect((await f.send(prove([saved, ...siblings]))).body.operation.status).toBe('submitted');
  expect(f.submitProof.mock.calls.map(([, t]) => t.stagingId)).toEqual([saved, ...siblings].map((t) => t.stagingId));
});

it('checks for a manual proof again at dispatch even after a clear preview', async () => {
  const f = await neverObserved();
  const view = () =>
    f.register()('operations/:op/tasks/:taskSlug', undefined, {
      op: f.previous.operationId,
      taskSlug: f.source.taskSlug,
    });
  expect((await view()).body).toMatchObject({ unobservable: true, canRedraft: true });
  f.deps.unsubmittedForStudio = vi.fn().mockResolvedValue(false);
  expect((await f.send()).code).toBe(409);
  expect((await view()).body).toMatchObject({ unobservable: true, canRedraft: false });
  delete f.deps.unsubmittedForStudio;
  expect((await f.send()).code).toBe(409);
  expect(f.draft).not.toHaveBeenCalled();
  expect(f.put).not.toHaveBeenCalled();
});

it('refuses a replacement whose saved receipt differs from the upload checkpoint', async () => {
  const f = await neverObserved();
  const done = await f.send();
  expect(done.body.operation.status).toBe('ready');
  const [key, bytes] = [...f.files.entries()][f.files.size - 1];
  const invalid = bytes.toString().replace(done.body.operation.tasks[0].taskChecksum, 'e'.repeat(64));
  f.files.set(key, Buffer.from(invalid));
  expect((await f.register()('experience')).code).toBe(503);
  expect((await f.send(prove(done.body.operation.tasks))).code).toBe(503);
  expect(f.submitProof).not.toHaveBeenCalled();
});

it('requires the exact latest rejected package, current checkpoint and no conflicting options', async () => {
  const f = await neverObserved(slugs.slice(0, 2));
  const { source, siblings, body } = f;
  const { command } = body;
  for (const request of [
    { ...body, resumeFrom: undefined },
    { ...body, checkpoint: undefined },
    { ...body, resumeFrom: 'c'.repeat(64) },
    ...[
      { replaceUnobservable: { ...source, taskChecksum: 'b'.repeat(64) } },
      { replaceUnobservable: { ...source, stagingId: siblings[0].stagingId } },
      { taskSlugs: [siblings[0].taskSlug], replaceUnobservable: siblings[0] },
      { taskSlugs: [source.taskSlug, siblings[0].taskSlug] },
      { reuse: [source] },
      { replaceUnconfirmed: true },
      { refreshTaskNames: true },
    ].map((extra) => ({ ...body, command: { ...command, ...extra } })),
  ])
    expect((await f.send(request)).code).toBe(409);
  f.staged.set(savedPath(source.stagingId, 'instruction.md'), Buffer.from('Changed.'));
  expect((await f.send()).code).toBe(409);
  expect(f.draft).not.toHaveBeenCalled();
  expect(f.submitProof).not.toHaveBeenCalled();
  expect(f.put).not.toHaveBeenCalled();
});

it.each(['expired', 'failed'] as const)('never replaces a case once proof was requested (%s)', async (outcome) => {
  const f = await neverObserved();
  await f.seedOperation([{ phase: 'proving', taskSlug: f.source.taskSlug }], outcome, {
    command: { kind: 'prove', tasks: [f.source] },
  });
  expect((await f.send()).code).toBe(409);
  expect(f.draft).not.toHaveBeenCalled();
  expect(f.put).not.toHaveBeenCalled();
});

it('requires a new explicit request to retry a stopped replacement and preserves a fresh single repair', async () => {
  const f = await neverObserved();
  const retryable = Object.assign(new Error('No proposal'), { noTaskProposal: true });
  const repairable = Object.assign(new Error('Validation rejected'), { repairableDraft: true });
  f.draft.mockRejectedValueOnce(retryable).mockRejectedValueOnce(repairable);
  const first = (await f.send()).body.operation;
  expect(first).toMatchObject({ status: 'failed', canRetryReplacement: true, tasks: [] });
  expect((await f.send()).body).toEqual({ operation: first, replayed: true });
  expect(f.draft).toHaveBeenCalledTimes(1);
  expect(f.put).not.toHaveBeenCalled();
  const next = (await f.send({ ...f.body, resumeFrom: first.operationId })).body.operation;
  expect(next.status).toBe('ready');
  expect((await f.view()).operations[0]).toEqual(next);
  expect(f.draft.mock.calls.map((call) => call[5])).toEqual([false, false, true]);
  expect(f.submitProof).not.toHaveBeenCalled();
});

it.each(['repair', 'upload'] as const)('protects the original and refuses to replay an uncertain %s', async (stop) => {
  const f = await neverObserved();
  if (stop === 'repair') f.draft.mockRejectedValue(Object.assign(new Error('Needs repair'), { repairableDraft: true }));
  else f.put.mockRejectedValueOnce(new Error('write outcome unknown'));
  const attempt = (await f.send()).body.operation;
  expect(attempt.status).toBe('failed');
  expect(attempt.canRetryReplacement).toBeUndefined();
  expect((await f.send({ ...f.body, resumeFrom: attempt.operationId })).code).toBe(409);
  expect((await f.view()).operations[1].tasks).toEqual([f.source]);
  expect(f.draft).toHaveBeenCalledTimes(stop === 'repair' ? 2 : 1);
  expect(f.submitProof).not.toHaveBeenCalled();
});

it('previews a conditional skip as a separate report-only observation without accepting the original', async () => {
  const f = await savedObservation();
  const { original, input, expected } = f;
  const before = new Map(f.staged);
  const { taskSlug, stagingId } = original;
  expect((await f.view()).savedDrafts).toEqual([{ taskSlug, stagingId }]);
  expect(input.proposedChecksum).not.toBe(original.taskChecksum);
  const preview = await f.preview(original);
  expect(preview.code).toBe(200);
  expect(preview.body).toEqual({
    ...original,
    studyId: id,
    revision: input.revision,
    instruction: expected.files.find((file) => file.path === 'instruction.md')!.content,
    files: expect.arrayContaining(expected.files) as StudioDraftPreview['files'],
    replacement: {
      proposedChecksum: input.proposedChecksum,
      changes: [{ line: 8, condition: '        if not Path("count.txt").exists():', before: skipped, after: observed }],
    },
  });
  expect(preview.body.files).toHaveLength(expected.files.length);
  expect(await f.preview(original)).toEqual(preview);
  for (const taskChecksum of [original.taskChecksum, input.proposedChecksum]) {
    expect((await f.post(attach([{ ...original, taskChecksum }], [taskSlug]))).code).toBe(409);
  }
  expect((await f.register()('operations', prove([original]))).code).toBe(409);
  expect(f.staged).toEqual(before);
  f.expectNoWrites();
});

it('requires a caller-owned proposal, current revision and both exact checksums before copying', async () => {
  const f = await savedObservation();
  const { original, input } = f;
  const other = 'other@example.invalid';
  const foreign = f.seed(original.taskSlug, other, f.legacy);
  expect((await f.preview(foreign)).code).toBe(409);
  expect((await f.copy(input, foreign)).code).toBe(409);
  expect((await f.register()(copyRoute, input, { ...original, csrf: '0' })).code).toBe(400);
  expect((await f.copy({ ...input, files: f.expected.files })).code).toBe(400);
  expect((await f.copy({ ...input, proposedChecksum: undefined })).code).toBe(400);
  for (const change of [
    { revision: input.revision + 1 },
    { taskChecksum: '0'.repeat(64) },
    { proposedChecksum: '0'.repeat(64) },
    { proposedChecksum: original.taskChecksum },
  ]) {
    expect((await f.copy({ ...input, ...change })).code).toBe(409);
  }
  f.state.user = other;
  expect((await f.preview(original)).code).toBe(403);
  expect((await f.copy()).code).toBe(403);
  f.state.user = user;
  f.state.allowed = false;
  expect((await f.preview(original)).code).toBe(403);
  expect((await f.copy()).code).toBe(403);
  f.expectNoWrites();
});

it('keeps the standard verifier when only an inconsistent-input assertion needs review', async () => {
  const f = await savedObservation();
  const branch = '        raise unittest.SkipTest("review incomplete")';
  f.checks.content =
    ['def review(ready):', '    if not ready:', branch, ''].join('\n') +
    f.checks.content.replace(skipped, '            self.fail("missing count")');
  const original = f.seed(f.original.taskSlug, user, f.legacy);
  const preview = await f.preview(original);
  expect(preview.code).toBe(200);
  const changed = preview.body.files.filter(
    (file) => file.content !== f.legacy.files.find((old) => old.path === file.path)?.content
  );
  expect(changed.map((f) => f.path)).toEqual(['tests/hidden/checks/test_task.py']);
  expect(changed[0].content).toContain('raise AssertionError("review incomplete")');
  expect(preview.body.replacement?.changes).toEqual([
    {
      line: 3,
      condition: '    if not ready:',
      before: branch,
      after: branch.replace('unittest.SkipTest', 'AssertionError'),
    },
  ]);
  f.expectNoWrites();
});

it('refuses an unsupported skip on GET and POST without exposing source text', async () => {
  const f = await savedObservation();
  f.checks.content = f.checks.content.replace('missing evidence', 'unrelated-marker');
  const changed = f.seed(f.original.taskSlug, user, f.legacy);
  const preview = await f.preview(changed);
  expect(preview.code).toBe(422);
  expect(JSON.stringify(preview.body)).not.toContain('unrelated-marker');
  const copy = await f.copy({ ...f.input, taskChecksum: changed.taskChecksum }, changed);
  expect(copy.code).toBe(409);
  expect(JSON.stringify(copy.body)).not.toContain('unrelated-marker');
  f.expectNoWrites();
});

it('never reclassifies a required test or an unmapped helper as a missing observation', async () => {
  const f = await savedObservation();
  const source = f.checks.content;
  for (const name of ['test_sum', 'read_count']) {
    f.checks.content = source.replace('def test_count(self):', 'def ' + name + '(self):');
    const changed = f.seed(f.original.taskSlug, user, f.legacy);
    expect((await f.preview(changed)).code).toBe(422);
    expect((await f.copy({ ...f.input, taskChecksum: changed.taskChecksum }, changed)).code).toBe(409);
  }
  f.expectNoWrites();
});

it('rechecks the source after preview even when the edited package still qualifies for a copy', async () => {
  const f = await savedObservation();
  expect((await f.preview(f.original)).code).toBe(200);
  const path = savedPath(f.original.stagingId, 'solution/solve.sh');
  f.staged.set(path, Buffer.from('#!/bin/bash\necho 6 > total.txt\necho 2 > count.txt\n'));
  const changed = await f.preview(f.original);
  expect(changed.code).toBe(200);
  expect(changed.body.taskChecksum).not.toBe(f.input.taskChecksum);
  expect(changed.body.replacement!.proposedChecksum).not.toBe(f.input.proposedChecksum);
  expect((await f.copy()).code).toBe(409);
  expect((await f.copy({ ...f.input, taskChecksum: changed.body.taskChecksum })).code).toBe(409);
  f.expectNoWrites();
});

it('stages exactly the reviewed copy, then requires explicit attachment and a fresh proof request', async () => {
  const f = await savedObservation();
  const { original, expected, input } = f;
  const { taskSlug } = original;
  const preview = await f.preview(original);
  expect(preview.code).toBe(200);
  const contents = new Map(f.staged);
  const saved = await f.save();
  for (const { path, content } of expected.files) contents.set(savedPath(saved.stagingId, path), Buffer.from(content));
  expect(f.staged).toEqual(contents);
  expect(f.put).toHaveBeenCalledTimes(expected.files.length);
  expect(f.put.mock.calls[expected.files.length - 1][0]).toBe(savedPath(saved.stagingId, 'task.toml'));
  expect(await f.preview(original)).toEqual(preview);
  const review = await f.preview(saved);
  expect(review.code).toBe(200);
  expect(review.body).toMatchObject({ ...saved, studyId: id, revision: input.revision, files: preview.body.files });
  expect(review.body.replacement).toBeUndefined();
  expect(review.body.requiresReview).toBe(true);
  expect(
    (await f.copy({ ...input, taskChecksum: saved.taskChecksum, proposedChecksum: original.taskChecksum }, saved)).code
  ).toBe(409);
  expect((await f.post(attach([original], [taskSlug]))).code).toBe(409);
  expect((await f.register()('operations', prove([saved]))).code).toBe(409);
  f.expectNoActivity();

  const accepted = await f.post(attach([saved], [taskSlug]));
  expect(accepted.code).toBe(200);
  expect(accepted.body.operation).toMatchObject({ status: 'ready', tasks: [saved], pendingRuns: [] });
  expect((await f.preview(original)).code).toBe(409);
  expect((await f.copy()).code).toBe(409);
  expect((await f.register()('operations', prove([original]))).code).toBe(409);
  expect(f.submitProof).not.toHaveBeenCalled();
  const proof = (await f.register()('operations', prove([saved]))).body.operation;
  expect(proof).toMatchObject({ status: 'submitted', pendingRuns: [101], tasks: [{ ...saved, run: 101 }] });
  expect((await f.register()('operations', prove([saved]))).body).toEqual({ replayed: true, operation: proof });
  expect(f.submitProof.mock.calls.map(([, request]) => request)).toEqual([
    { ...saved, operationId: proof.operationId },
  ]);
  f.state.revision++;
  expect((await f.preview(saved)).code).toBe(409);
  expect(f.draft).not.toHaveBeenCalled();
  expect(f.staged).toEqual(contents);
});

it('finishes a partial copy in one deterministic folder across concurrent retries and a lost reply', async () => {
  const f = await savedObservation();
  const initial = f.staged.size;
  f.put.mockImplementationOnce(f.put.getMockImplementation()!).mockRejectedValueOnce(new Error('Interrupted'));
  expect((await f.copy()).code).toBe(503);
  expect(f.staged.size).toBe(initial + 1);
  const [firstPath] = f.put.mock.calls[0];
  expect(firstPath).not.toMatch(/\/task\.toml$/);
  await f.register()(copyRoute, f.input, { ...f.original, disconnected: true });
  const complete = new Map(f.staged);
  expect(complete.size).toBe(initial + f.expected.files.length);
  const [saved, retry] = await Promise.all([f.save(), f.save()]);
  expect(retry).toEqual(saved);
  expect(firstPath).toContain('/' + saved.stagingId + '/');
  expect(f.staged).toEqual(complete);
  expect(f.put.mock.calls.every(([, , options]) => options?.overwrite === false)).toBe(true);
  f.expectNoActivity();
});

it('separates deterministic destinations for identical bytes from different sources or revisions', async () => {
  const f = await savedObservation();
  const first = await f.save();
  const duplicate = f.seed(f.original.taskSlug, user, f.legacy);
  const second = await f.copy(f.input, duplicate);
  expect(second.code).toBe(200);
  f.state.revision++;
  expect((await f.copy()).code).toBe(409);
  const next = await f.copy({ ...f.input, revision: f.state.revision });
  expect(next.code).toBe(200);
  expect(new Set([first.stagingId, second.body.stagingId, next.body.stagingId]).size).toBe(3);
  f.expectNoActivity();
});

it('never overwrites a collision or accepts a copy edited after review', async () => {
  const f = await savedObservation();
  const saved = await f.save();
  expect((await f.preview(saved)).code).toBe(200);
  f.staged.set(savedPath(saved.stagingId, 'solution/weak.sh'), Buffer.from('#!/bin/bash\necho 1 > total.txt\n'));
  const edited = new Map(f.staged);
  expect((await f.copy()).code).toBe(503);
  expect((await f.post(attach([saved], [saved.taskSlug]))).code).toBe(409);
  expect(f.staged).toEqual(edited);
  f.expectNoActivity();
});

it.each(['revision', 'owner'] as const)(
  'rechecks the %s after validating the source and before staging',
  async (change) => {
    const f = await savedObservation();
    const preview = f.deps.preview!;
    f.deps.preview = async (...args) => {
      const result = await preview(...args);
      if (change === 'revision') f.state.revision++;
      else f.state.user = 'other@example.invalid';
      return result;
    };
    expect((await f.copy()).code).toBe(change === 'revision' ? 409 : 403);
    f.expectNoWrites();
  }
);

it.each(['original', 'copy', 'revision', 'permission'] as const)(
  'withholds the receipt if the %s changes during staging',
  async (change) => {
    const f = await savedObservation();
    const save = f.deps.saveCopy!;
    f.deps.saveCopy = async (...args) => {
      const saved = await save(...args);
      if (change === 'revision') f.state.revision++;
      else if (change === 'permission') f.state.allowed = false;
      else {
        const { stagingId } = change === 'original' ? f.original : saved;
        f.staged.set(savedPath(stagingId, 'solution/weak.sh'), Buffer.from('#!/bin/bash\necho 1 > total.txt\n'));
      }
      return saved;
    };
    const result = await f.copy();
    expect(result.code).toBe(change === 'permission' ? 403 : 409);
    expect(result.body).not.toHaveProperty('stagingId');
    expect(f.put).toHaveBeenCalledTimes(f.expected.files.length);
    f.expectNoActivity();
  }
);

function raceWinner(results: Array<{ code: number; body: StudioOperationResponse }>) {
  expect(results.map((r) => r.code)).toEqual([200, 200]);
  expect(results.map((r) => r.body.replayed).sort()).toEqual([false, true]);
  const [first, second] = results;
  expect(first.body.operation.operationId).toBe(second.body.operation.operationId);
  return first.body.replayed ? second.body.operation : first.body.operation;
}

it('attaches 13 previewed cases, drafts only the missing case and submits 14 reviewed proofs once', async () => {
  const missing = slugs[11];
  const f = await savedCases(slugs.filter((slug) => slug !== missing));
  const initial = await f.view();
  expect(initial.operations).toEqual([]);
  expect(initial.draftDiscovery).toBe('complete');
  const hints = [...(initial.savedDrafts ?? [])].sort((a, b) => a.taskSlug.localeCompare(b.taskSlug));
  expect(hints).toEqual(f.refs.map(({ taskSlug, stagingId }) => ({ taskSlug, stagingId })));
  const reuse: StudioTaskReference[] = [];
  for (const [i, hint] of hints.entries()) {
    const { code, body } = await f.preview(hint);
    expect(code).toBe(200);
    expect(body).toEqual({
      ...f.refs[i],
      studyId: id,
      revision: 4,
      files: expect.arrayContaining(f.proposal(hint.taskSlug).files) as StudyTaskFilesProposal['files'],
      instruction: f.staged.get(savedPath(hint.stagingId, 'instruction.md'))!.toString(),
    });
    reuse.push({ taskSlug: body.taskSlug, stagingId: body.stagingId, taskChecksum: body.taskChecksum });
  }
  f.expectNoWrites();

  const request = attach(reuse);
  const attached = raceWinner(
    await Promise.all([
      f.register()('operations', request, { ...checkpoint, background: true }),
      f.post(attach([...reuse].reverse())),
    ])
  );
  expect(attached).toMatchObject({ command: 'prepare', status: 'paused', remainingTaskSlugs: [missing] });
  expect(attached.tasks).toEqual(f.refs);
  expect(attached.pendingRuns).toEqual([]);
  const fresh = await f.view();
  expect(fresh.operations).toEqual([attached]);
  expect(fresh.unstartedDrafts).toEqual([missing]);
  expect(fresh.savedDrafts).toBeUndefined();
  expect((await f.preview(hints[0])).code).toBe(409);
  expect(f.files.size).toBe(1);
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.put).not.toHaveBeenCalled();
  expect(f.draft).not.toHaveBeenCalled();
  expect(f.submitProof).not.toHaveBeenCalled();

  const last = await f.step(next(fresh.operations[0]));
  expect(last.status).toBe('ready');
  expect(f.drafted()).toEqual([missing]);
  expect(f.put).toHaveBeenCalledTimes(f.proposal(missing).files.length);
  const reviewed: StudioTaskReference[] = [];
  for (const op of (await f.view()).operations) {
    for (const task of op.tasks) {
      const review = await f.register()<StudyTaskFilesProposal>('operations/:op/tasks/:taskSlug', undefined, {
        op: op.operationId,
        taskSlug: task.taskSlug,
      });
      expect(review.code).toBe(200);
      expect(packageFiles(review.body).taskChecksum).toBe(task.taskChecksum);
      reviewed.push(task);
    }
  }
  reviewed.sort((a, b) => a.taskSlug.localeCompare(b.taskSlug));
  expect(reviewed.map((task) => task.taskSlug)).toEqual(slugs);
  expect(f.submitProof).not.toHaveBeenCalled();
  const proof = raceWinner(
    await Promise.all([
      f.register()('operations', prove(reviewed)),
      f.register()('operations', prove([...reviewed].reverse())),
    ])
  );
  expect(proof.status).toBe('submitted');
  expect(proof.pendingRuns).toHaveLength(14);
  const writes = f.files.size;
  expect((await f.post(request)).body).toEqual({ replayed: true, operation: attached });
  expect((await f.register()('operations', prove(reviewed))).body).toEqual({ replayed: true, operation: proof });
  f.state.allowed = false;
  expect((await f.post(request)).code).toBe(403);
  expect((await f.register()('operations', prove(reviewed))).code).toBe(403);
  expect(f.files.size).toBe(writes);
  expect(f.drafted()).toEqual([missing]);
  expect(f.submitProof.mock.calls.map(([, input]) => input)).toEqual(
    reviewed.map((task) => ({ ...task, operationId: proof.operationId }))
  );
});

it('requires the checkpoint protocol before starting any newly requested draft', async () => {
  const f = await savedCases([]);
  for (const background of [true, false]) {
    const unbounded = await f.register()('operations', prepare, { background, checkpoint: false });
    expect(unbounded.code).toBe(409);
    f.expectNoWrites();
  }
  const first = await f.step(select(slugs));
  expect((await f.register()('operations', next(first), { checkpoint: false })).code).toBe(409);
  expect(f.drafted()).toEqual([slugs[0]]);
});

it('marks unreadable and truncated listings incomplete while keeping valid drafts available', async () => {
  const f = await savedCases([slugs[0]]);
  expect((await f.view()).draftDiscovery).toBe('complete');
  const missing = savedPath(generateTaskStagingId(), 'partial.txt');
  f.staged.set(missing, Buffer.from('unfinished'));
  const partial = await f.view();
  expect(partial.draftDiscovery).toBe('partial');
  expect(partial.savedDrafts).toHaveLength(1);
  f.staged.delete(missing);
  for (let i = 0; i < 50; i++) f.seed(slugs[1]);
  const truncated = await f.view();
  expect(truncated.draftDiscovery).toBe('partial');
  expect(truncated.savedDrafts).toHaveLength(50);
  f.expectNoWrites();
});

it.each(['.DS_Store', 'surprise.txt'])(
  'checks unexpected raw entries at the route before attaching (%s)',
  async (path) => {
    const f = await savedCases([slugs[0]]);
    const [ref] = f.refs;
    f.staged.set(savedPath(ref.stagingId, path), Buffer.from('extra'));
    expect((await f.preview(ref)).code).toBe(409);
    expect((await f.post(attach(f.refs))).code).toBe(409);
    f.expectNoWrites();
  }
);

it.each(['complete', 'partial', 'edited', 'permission', 'ended lease'] as const)(
  'reconciles an upload with lost acknowledgement against its exact files without a new model turn (%s)',
  async (mode) => {
    const [taskSlug] = slugs;
    const f = await setup(slugs.slice(0, 2));
    const total = f.proposal(taskSlug).files.length;
    f.put.mockImplementation((path, bytes) => {
      f.access();
      f.staged.set(path, bytes);
      if (f.staged.size === (mode === 'partial' ? 1 : total)) {
        if (mode === 'ended lease') f.state.now += leaseMs + 1;
        return Promise.reject(new Error('Acknowledgement lost'));
      }
      return Promise.resolve();
    });
    const {
      body: { operation },
    } = await f.post(select(slugs.slice(0, 2)));
    const latest = await f.view();
    const [ref] = latest.pendingUploads!;
    expect(ref.taskSlug).toBe(taskSlug);
    expect(operation.tasks).toEqual([]);
    const request = { ...attach([ref], [taskSlug]), resumeFrom: operation.operationId };
    const original = new Map(f.files);
    for (const bad of [
      { ...ref, taskChecksum: 'f'.repeat(64) },
      { ...ref, stagingId: generateTaskStagingId() },
    ]) {
      expect((await f.post({ ...attach([bad], [taskSlug]), resumeFrom: request.resumeFrom })).code).toBe(409);
    }
    if (mode === 'edited') f.staged.set(savedPath(ref.stagingId, 'solution/solve.sh'), Buffer.from('incorrect'));
    if (mode === 'permission') f.state.allowed = false;
    const uploads = new Map(f.staged);
    if (mode === 'complete' || mode === 'ended lease') {
      const winner = raceWinner(await Promise.all([f.post(request), f.post(request)]));
      expect(winner.status).toBe('ready');
      expect(winner.tasks).toEqual([ref]);
      const saved = await f.view();
      expect(saved.pendingUploads).toBeUndefined();
      expect(saved.replaceableDrafts).toBeUndefined();
      expect(saved.unstartedDrafts).toEqual([slugs[1]]);
      expect((await f.post(request)).body.replayed).toBe(true);
    } else {
      expect((await f.post(request)).code).toBe(mode === 'permission' ? 403 : 409);
      expect(f.files).toEqual(original);
    }
    expect(f.drafted()).toEqual([taskSlug]);
    expect(f.staged).toEqual(uploads);
    expect(f.submitProof).not.toHaveBeenCalled();
  }
);

it('rejects malformed, mismatched, duplicate and unselected references before any attachment write', async () => {
  const f = await savedCases();
  const [a, b] = f.refs;
  expect((await f.post(attach([{ ...a, stagingId: 'invalid' }]))).code).toBe(400);
  expect((await f.post(attach([{ ...a, taskChecksum: 'invalid' }]))).code).toBe(400);
  expect((await f.register()('operations', attach(f.refs))).code).toBe(409);
  expect((await f.post(attach(f.refs, [a.taskSlug]))).code).toBe(409);
  expect((await f.preview({ taskSlug: a.taskSlug, stagingId: b.stagingId })).code).toBe(409);
  for (const refs of [
    [a, { ...b, taskChecksum: '0'.repeat(64) }],
    [
      { ...a, stagingId: b.stagingId },
      { ...b, stagingId: a.stagingId },
    ],
    [
      { ...a, taskSlug: b.taskSlug },
      { ...b, taskSlug: a.taskSlug },
    ],
    [a, a],
    [a, { ...b, stagingId: a.stagingId }],
    [a, { ...b, taskSlug: a.taskSlug }],
  ]) {
    expect((await f.post(attach(refs))).code).toBe(409);
  }
  f.expectNoWrites();
});

it('keeps discovery, preview and attachment scoped to the caller and current study revision', async () => {
  const f = await savedCases([slugs[0]]);
  const other = 'other@example.invalid';
  const foreign = f.seed(slugs[1], other);
  const [mine] = f.refs;
  expect((await f.view()).savedDrafts).toEqual([{ taskSlug: mine.taskSlug, stagingId: mine.stagingId }]);
  expect((await f.preview(foreign)).code).toBe(409);
  expect((await f.post(attach([mine, foreign]))).code).toBe(409);
  expect((await f.preview(mine)).code).toBe(200);
  const request = attach([mine]);
  f.state.user = other;
  expect((await f.register()('experience')).code).toBe(403);
  expect((await f.preview(mine)).code).toBe(403);
  expect((await f.post(request)).code).toBe(403);
  f.state.user = user;
  f.state.revision++;
  expect((await f.post(request)).code).toBe(409);
  f.expectNoWrites();
});

it('rejects a listed package with a changed verifier even if the supplied checksum matches its bytes', async () => {
  const f = await savedCases([slugs[0]]);
  const [task] = f.refs;
  const changed = f.proposal(task.taskSlug);
  const script = changed.files.find((file) => file.path === 'tests/test.sh')!;
  script.content += '# local change\n';
  f.staged.set(savedPath(task.stagingId, script.path), Buffer.from(script.content));
  const { taskChecksum } = packageFiles(changed);
  expect(taskChecksum).not.toBe(task.taskChecksum);
  expect((await f.view()).savedDrafts).toEqual([{ taskSlug: task.taskSlug, stagingId: task.stagingId }]);
  expect((await f.preview(task)).code).toBe(409);
  expect((await f.post(attach([{ ...task, taskChecksum }]))).code).toBe(409);
  f.expectNoWrites();
});

it.each(['edited', 'deleted'])('refuses the whole attachment when a file is %s after preview', async (change) => {
  const f = await savedCases();
  for (const task of f.refs) expect((await f.preview(task)).code).toBe(200);
  // Keep both preview instructions and task names unchanged.
  const path = savedPath(f.refs[1].stagingId, 'solution/solve.sh');
  expect(f.staged.has(path)).toBe(true);
  if (change === 'edited') f.staged.set(path, Buffer.from('#!/bin/bash\necho 6 > total.txt\n'));
  else f.staged.delete(path);
  expect((await f.post(attach(f.refs))).code).toBe(409);
  f.expectNoWrites();
});

it('rechecks caller permission after the UI preview and again before saving the attachment', async () => {
  const f = await savedCases([slugs[0]]);
  const request = attach(f.refs);
  expect((await f.preview(f.refs[0])).code).toBe(200);
  f.state.allowed = false;
  expect((await f.register()('experience')).code).toBe(403);
  expect((await f.preview(f.refs[0])).code).toBe(403);
  expect((await f.post(request)).code).toBe(403);
  f.state.allowed = true;
  const verify = f.deps.preview!;
  f.deps.preview = async (...args) => {
    const current = await verify(...args);
    f.state.allowed = false;
    return current;
  };
  expect((await f.post(request)).code).toBe(403);
  expect(f.state.allowed).toBe(false);
  f.expectNoWrites();
});

it.each(['prepare', 'prove'])('discards a stale attachment if %s claims the study during validation', async (kind) => {
  const f = await savedCases();
  const checked = latch();
  const release = latch();
  const verify = f.deps.preview!;
  f.deps.preview = async (...args) => {
    const result = await verify(...args);
    checked.release();
    await release.wait;
    return result;
  };
  const request = attach(f.refs);
  const attaching = f.post(request);
  await checked.wait;
  const launch = () => (kind === 'prepare' ? f.post(select([slugs[2]])) : f.register()('operations', prove(f.refs)));
  const result = await launch();
  if (kind === 'prove') {
    release.release();
    expect(result.code).toBe(409);
    const attached = await attaching;
    expect(attached.code).toBe(200);
    expect(attached.body.operation.tasks).toEqual(f.refs);
    expect((await f.view()).operations).toEqual([attached.body.operation]);
    expect(f.submitProof).not.toHaveBeenCalled();
    return;
  }
  const winner = result.body.operation;
  const writes = f.files.size;
  release.release();
  expect((await attaching).code).toBe(409);
  expect((await f.post(request)).code).toBe(409);
  expect(winner.status).toBe('ready');
  expect((await launch()).body).toEqual({ replayed: true, operation: winner });
  expect((await f.view()).operations).toEqual([winner]);
  expect(f.files.size).toBe(writes);
  expect(f.calls).toEqual([winner.operationId]);
  expect(f.submitProof).not.toHaveBeenCalled();
});

it('keeps an uncertain proof out of later revisions, even after a lost Job response', async () => {
  const f = await setup([slugs[0]]);
  const { tasks } = await f.step(select([slugs[0]]));
  f.submitProof.mockRejectedValueOnce(new Error('Lost job response'));
  expect((await f.register()('operations', prove(tasks))).body.operation.status).toBe('reconcile');
  f.state.revision++;
  const next = { ...attach(tasks, [slugs[0]]), revision: f.state.revision };
  const count = f.files.size;
  expect((await f.register()('operations', next, checkpoint)).code).toBe(409);
  expect((await f.register()('operations', { ...prove(tasks), revision: f.state.revision })).code).toBe(409);
  expect(f.files.size).toBe(count);
  expect(f.submitProof).toHaveBeenCalledTimes(1);
});

it('permits explicit replacement of an incomplete upload after an earlier retryable failure', async () => {
  const f = await setup([slugs[0]]);
  f.draft.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 429 }));
  const first = await f.post(select([slugs[0]]));
  f.put.mockRejectedValueOnce(new Error('Lost upload'));
  const retry = await f.post(select([slugs[0]], first.body.operation.operationId));
  const pending = await f.view();
  expect(pending.replaceableDrafts).toEqual([slugs[0]]);
  const again = select([slugs[0]], retry.body.operation.operationId);
  const replace = { ...again, command: { ...again.command, replaceUnconfirmed: true } };
  const result = await f.post(replace);
  expect(result.body.operation.status).toBe('ready');
  expect(f.draft).toHaveBeenCalledTimes(3);
  expect(f.submitProof).not.toHaveBeenCalled();
});
