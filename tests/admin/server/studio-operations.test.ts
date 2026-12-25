import { expect, it, vi } from 'vitest';
import { digest } from '@app/server/studio-journal';
import type { StudioExperienceResponse, StudioOperationEventsResponse } from '@app/shared/studio-operations';
import {
  background,
  env,
  fixture,
  finish,
  id,
  latch,
  user,
  secret,
  ref,
  prepare,
  prepareBatch,
  proofId,
  resumePreparation,
} from './studio-operation-fixture';
const prove = { revision: 4, command: { kind: 'prove', tasks: [ref('one'), ref('two')] } };
const submit = 'operations';
const events = 'operations/:op/events';
const cancel = 'operations/:op/cancel';
const review = 'operations/:op/tasks/:taskSlug';

async function proofFixture() {
  const f = fixture(true);
  await f.seedOperation(
    prove.command.tasks.flatMap((t) => [
      { phase: 'preparing' as const, taskSlug: t.taskSlug },
      { phase: 'ready' as const, ...t },
    ]),
    'ready'
  );
  return f;
}

it.each(['Test a clean install.', 'Connect to a live workspace.'])(
  'blocks unsupported offline generation before a claim or dispatch for %s',
  async (goal) => {
    const { dispatch, state, files, calls } = fixture(true);
    state.goal = goal;
    expect((await dispatch(submit, prepare)).code).toBe(409);
    expect(files.size).toBe(0);
    expect(calls).toEqual([]);
  }
);

it('does not claim or charge for a study with no saved benchmark destination', async () => {
  const { dispatch, state, files, calls } = fixture(true);
  state.suite = '';
  expect((await dispatch(submit, prepare)).code).toBe(409);
  expect(files.size).toBe(0);
  expect(calls).toEqual([]);
});

it('blocks a noncanonical legacy rule before a paid claim, even when another case is eligible', async () => {
  const { dispatch, state, files, calls } = fixture(true);
  state.unresolvedRule = true;
  for (const taskSlugs of [undefined, ['one'], ['two']]) {
    expect((await dispatch(submit, { revision: 4, command: { kind: 'prepare', taskSlugs } })).code).toBe(409);
  }
  expect(calls).toEqual([]);
  expect(files.size).toBe(0);
});

it('requires a checkpoint header for new preparations and continuations, but allows replay without it', async () => {
  const { dispatch, calls, files } = fixture(true);
  const oldClient = { checkpoint: false };
  expect((await dispatch(submit, prepare, oldClient)).code).toBe(409);
  expect(files.size).toBe(0);
  const first = (await dispatch(submit, prepare)).body.operation;
  expect((await dispatch(submit, prepare, oldClient)).body).toEqual({ replayed: true, operation: first });
  const next = resumePreparation(first);
  expect((await dispatch(submit, next, oldClient)).code).toBe(409);
  expect(files.size).toBe(first.version);
  expect(calls).toEqual([first.operationId]);
  expect((await dispatch(submit, next)).body.operation.status).toBe('ready');
});

it('requires an exact, bounded, separately consented asynchronous batch from the signed-in owner', async () => {
  const { dispatch, state, files, calls, directories } = fixture();
  const { study } = (await dispatch<StudioExperienceResponse>('experience')).body;
  const request = prepareBatch(study, state.slugs, state.now);
  const { command } = request;
  const { batch } = command;
  const post = (body: unknown) => dispatch(submit, body, background);
  for (const body of [
    { ...request, checkpoint: undefined },
    ...[
      { taskSlugs: undefined },
      { taskSlugs: ['one', 'one'] },
      { taskSlugs: ['one'] },
      { taskSlugs: Array.from({ length: 33 }, (_, i) => 'case-' + i) },
      { refreshTaskNames: true },
      { replaceUnconfirmed: true },
      { replaceUnobservable: ref('one') },
      { reuse: [ref('one')] },
      ...[
        { maxDrafts: 3 },
        { maxDrafts: 0 },
        { maxRepairs: -1 },
        { maxRepairs: 3 },
        { maxRepairs: 0.5 },
        { continueAfterDisconnect: undefined },
        { continueAfterDisconnect: false },
        { acceptUnknownCost: false },
        { expiresAt: undefined },
        { expiresAt: 'tomorrow' },
        { criteriaDigest: undefined },
        { resumeVersion: 2 },
        { retryTaskSlugs: ['one'] },
        { actor: user },
      ].map((change) => ({ batch: { ...batch, ...change } })),
    ].map((change) => ({ ...request, command: { ...command, ...change } })),
    { ...request, command: { ...prove.command, batch } },
    { ...request, resumeFrom: 'a'.repeat(64) },
  ])
    expect((await post(body)).code).toBe(400);
  for (const change of [
    { criteriaDigest: '0'.repeat(64) },
    { expiresAt: new Date(state.now).toISOString() },
    { expiresAt: new Date(state.now + 3_600_001).toISOString() },
  ])
    expect((await post(prepareBatch(study, state.slugs, state.now, undefined, change))).code).toBe(409);
  expect((await post({ ...request, revision: study.revision_num - 1 })).code).toBe(409);
  expect((await post(prepareBatch(study, ['one', 'other'], state.now))).code).toBe(409);
  for (const options of [{ checkpoint: true }, { background: true }, { ...background, csrf: '0' }])
    expect((await dispatch(submit, request, options)).code).toBe(400);
  expect((await dispatch(submit, request, { ...background, delegated: false })).code).toBe(401);
  expect((await dispatch(submit, request, { ...background, forwardedUser: '' })).code).toBe(401);
  expect((await dispatch(submit, request, { ...background, forwardedUser: 'other@example.invalid' })).code).toBe(403);
  state.byo = true;
  expect((await post(request)).code).toBe(409);
  state.byo = false;
  state.allowed = false;
  expect((await post(request)).code).toBe(403);
  expect(directories.size).toBe(0);
  expect(files.size).toBe(0);
  expect(calls).toEqual([]);
});

it('recovers an unacknowledged batch claim only after expiry and a fresh review of the current version', async () => {
  const { register, dispatch, state, files, calls } = fixture();
  const { study } = (await dispatch<StudioExperienceResponse>('experience')).body;
  const expiresAt = new Date(state.now + 1000).toISOString();
  const request = prepareBatch(study, state.slugs, state.now, undefined, { expiresAt });
  state.lose = 1;
  const lost = await dispatch(submit, request, background);
  expect(lost).toMatchObject({
    code: 200,
    body: { replayed: true, operation: { status: 'running', leaseExpiresAt: expiresAt, batch: { draftIntents: 0 } } },
  });
  const original = lost.body.operation;
  const post = (body: unknown) => register()(submit, body, background);
  expect((await post(prepareBatch(study, state.slugs, state.now, original))).code).toBe(409);
  state.now += 1000;
  const expired = await post(request);
  expect(expired.body).toMatchObject({
    replayed: true,
    operation: { operationId: original.operationId, status: 'reconcile', remainingTaskSlugs: state.slugs },
  });
  expect((await post(prepareBatch(study, state.slugs, state.now))).code).toBe(409);
  expect((await post(prepareBatch(study, state.slugs, state.now, original, { resumeVersion: 2 }))).code).toBe(409);
  expect(files.size).toBe(1);
  expect(calls).toEqual([]);
  const fresh = await post(prepareBatch(study, state.slugs, state.now, original));
  expect(fresh.code).toBe(202);
  await vi.waitFor(() => expect(files.size).toBe(9));
  expect(calls).toEqual([fresh.body.operation.operationId]);
});

it('reserves the entire approved selection and repair budget before a claim can exhaust the event limit', async () => {
  const { dispatch, state, files, calls, seedOperation } = fixture();
  state.slugs = Array.from({ length: 32 }, (_, i) => 'case-' + i);
  const history = state.slugs.flatMap((taskSlug) => [
    { phase: 'preparing' as const, taskSlug },
    { phase: 'failed' as const, taskSlug, category: 'generation' as const },
  ]);
  const first = await seedOperation(history, 'failed');
  const second = await seedOperation(history, 'failed', { resumeFrom: first.operationId });
  const third = await seedOperation(history, 'failed', { resumeFrom: second.operationId });
  expect(files.size).toBe(198);
  const { study } = (await dispatch<StudioExperienceResponse>('experience')).body;
  const request = prepareBatch(study, state.slugs.slice(0, 14), state.now, third, { maxRepairs: 14 });
  expect((await dispatch(submit, request, background)).code).toBe(409);
  expect(files.size).toBe(198);
  expect(calls).toEqual([]);
});

it('keeps batch history within the bounded prior-revision lookup', async () => {
  const { dispatch, state, files, calls, directories } = fixture();
  state.revision = 257;
  const { study } = (await dispatch<StudioExperienceResponse>('experience')).body;
  const owner = digest([env.workspaceId, env.target, env.catalog, user]);
  const parent = `/Volumes/${env.catalog}/cap_evals/upload_inbox/_studio_operations/${owner}/${digest(id)}`;
  for (let i = 1; i < state.revision; i++) directories.add(parent + '/' + i);
  expect((await dispatch(submit, prepareBatch(study, state.slugs, state.now), background)).code).toBe(409);
  expect(directories.size).toBe(256);
  expect(files.size).toBe(0);
  expect(calls).toEqual([]);
});

it('survives disconnect and restart, returns ordered progress, and never writes on a read', async () => {
  const { register, dispatch, files, calls, inspect, directories } = fixture(true);
  expect((await dispatch<StudioExperienceResponse>('experience')).body.operations).toEqual([]);
  expect(directories.size).toBe(0);
  await dispatch(submit, prepare, { disconnected: true });
  const resume = register();
  const size = files.size;
  expect(directories.size).toBe(1);
  const view = await resume<StudioExperienceResponse>('experience');
  expect(view.body.operations).toMatchObject([
    { status: 'paused', tasks: [ref('one')], remainingTaskSlugs: ['two'], version: 5 },
  ]);
  expect(view.body.refreshTaskNames).toBeUndefined();
  expect(inspect.mock.calls.map(([arg]) => [arg.reference.taskSlug, arg.metadataOnly])).toEqual([['one', true]]);
  inspect.mockClear();
  const op = view.body.operations[0].operationId;
  const page = await resume<StudioOperationEventsResponse>(events, undefined, { op, after: '2' });
  expect(page.body.events).toMatchObject([
    { phase: 'staging', ...ref('one') },
    { phase: 'ready', ...ref('one') },
    { phase: 'paused' },
  ]);
  expect(page.body).toMatchObject({ nextCursor: 5, hasMore: false });
  expect((await resume(events, undefined, { op, after: '-1' })).code).toBe(400);
  expect((await resume(events, undefined, { op, after: '6' })).code).toBe(409);
  expect((await resume(review, undefined, { op, taskSlug: 'other' })).code).toBe(404);
  expect((await resume(review, undefined, { op, taskSlug: 'one' })).body).toMatchObject({
    taskSlug: 'one',
    expectedRevision: 4,
  });
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(
    (await resume(submit, { revision: 4, command: { kind: 'prepare', taskSlugs: ['two', 'one'] } })).body
  ).toMatchObject({ replayed: true, operation: { operationId: op } });
  expect(files.size).toBe(size);
  expect(calls).toEqual([op]);
  const next = (await resume(submit, resumePreparation(view.body.operations[0]))).body.operation;
  expect(next).toMatchObject({ status: 'ready', tasks: [ref('two')], version: 5 });
  inspect.mockClear();
  expect((await register()<StudioExperienceResponse>('experience')).body.operations).toEqual([
    next,
    view.body.operations[0],
  ]);
  expect(inspect.mock.calls.map(([arg]) => [arg.reference.taskSlug, arg.metadataOnly])).toEqual([
    ['two', true],
    ['one', true],
  ]);
  for (const [key, body] of files) {
    expect(key).toMatch(
      /^\/Volumes\/test_cat\/cap_evals\/upload_inbox\/_studio_operations\/[a-f0-9]{64}\/[a-f0-9]{64}\/4\/\d{4}\.json$/
    );
    expect(body.toString()).not.toContain(user);
    expect(body.toString()).not.toContain(secret);
    expect(body.toString()).not.toContain('instruction.md');
  }
  expect(calls).toEqual([op, next.operationId]);
  expect((await register('456')<StudioExperienceResponse>('experience')).body.operations).toEqual([]);
});

it('admits just one concurrent claimant across app processes and rejects overlapping subsets', async () => {
  const { dispatch, register, execute, calls } = await proofFixture();
  const started = latch(),
    resume = latch();
  execute.mockImplementationOnce(async (context) => {
    started.release();
    await resume.wait;
    return finish(context);
  });
  const second = register();
  const requests = Promise.all([
    dispatch(submit, prove),
    second(submit, { revision: 4, command: { kind: 'prove', tasks: [...prove.command.tasks].reverse() } }),
  ]);
  await started.wait;
  expect((await second(submit, { revision: 4, command: { kind: 'prove', tasks: [ref('two')] } })).code).toBe(409);
  // The original preparation is a read-only replay. A new overlapping selection is refused.
  expect((await second(submit, prepare)).body.replayed).toBe(true);
  expect((await second(submit, { revision: 4, command: { kind: 'prepare', taskSlugs: ['two'] } })).code).toBe(409);
  resume.release();
  const responses = await requests;
  expect(responses.map((r) => r.body.replayed).sort()).toEqual([false, true]);
  expect(calls).toHaveLength(1);
  expect((await second(submit, prove)).body).toMatchObject({
    replayed: true,
    operation: { status: 'submitted', pendingRuns: [101, 102] },
  });
  expect((await second(submit, { revision: 4, command: { kind: 'prove', tasks: [ref('two')] } })).code).toBe(409);
});

it('prevents cross-user access, CSRF, stale approvals, malformed input and ambiguous revisions before writing', async () => {
  const { dispatch, state, calls, files } = fixture(true);
  expect((await dispatch(submit, prepare, { csrf: '0' })).code).toBe(400);
  for (const command of [
    { kind: 'apply' },
    { kind: 'prepare', actor: user },
    { kind: 'prepare', taskSlugs: ['one', 'one'] },
    { kind: 'prepare', taskSlugs: ['../'] },
    { kind: 'prepare', refreshTaskNames: false },
    { kind: 'prepare', refreshTaskNames: 'true' },
    { ...prove.command, refreshTaskNames: true },
    { kind: 'prove', tasks: [{ ...ref('one'), run: 80 }] },
  ])
    expect((await dispatch(submit, { command, revision: 4 })).code).toBe(400);
  expect((await dispatch(submit, { revision: 4, command: { kind: 'prepare', taskSlugs: ['other'] } })).code).toBe(409);
  expect((await dispatch(submit, { ...prepare, revision: 3 })).code).toBe(409);
  state.badDigest = true;
  expect((await dispatch(submit, prepare)).code).toBe(409);
  state.badDigest = false;
  state.user = 'someone@example.invalid';
  expect((await dispatch(submit, prepare)).code).toBe(403);
  expect(await dispatch('experience')).toMatchObject({ code: 403, body: { code: 'STUDY_OWNER_REQUIRED' } });
  state.user = user;
  state.allowed = false;
  expect((await dispatch(submit, prepare)).code).toBe(403);
  expect((await dispatch('experience')).body).not.toHaveProperty('code', 'STUDY_OWNER_REQUIRED');
  state.allowed = true;
  state.ambiguous = true;
  expect((await dispatch(submit, prepare)).code).toBe(503);
  expect(calls).toEqual([]);
  expect(files.size).toBe(0);
});

it('requires a distinct, explicit continuation for a name refresh and refuses it on current tasks', async () => {
  const { dispatch, files, calls } = fixture(true);
  const command = { kind: 'prepare', taskSlugs: ['one', 'two'], refreshTaskNames: true };
  const first = (await dispatch(submit, prepare)).body.operation;
  const size = files.size;
  for (const resumeFrom of [undefined, '0'.repeat(64), first.operationId]) {
    expect((await dispatch(submit, { revision: 4, command, resumeFrom })).code).toBe(409);
  }
  expect(files.size).toBe(size);
  expect(calls).toEqual([first.operationId]);
});

it('stops on a changed revision between tasks', async () => {
  const { dispatch, state, execute } = fixture(true);
  const first = (await dispatch(submit, prepare)).body.operation;
  state.revision++;
  expect((await dispatch(submit, resumePreparation(first))).code).toBe(409);
  expect(execute.mock.calls.map(([context]) => context.command)).toEqual([{ kind: 'prepare', taskSlugs: ['one'] }]);
  expect((await dispatch<StudioExperienceResponse>('experience')).body.operations).toEqual([]);
});

it('treats an uncertain claim as lost and exposes an expired lease without silently restarting', async () => {
  const { dispatch, state, calls, register, files } = fixture(true);
  state.lose = 1;
  const first = await dispatch(submit, prepare);
  expect(first.body).toMatchObject({ replayed: true, operation: { status: 'running' } });
  state.now += 16 * 60000;
  const retry = await register()(submit, prepare);
  expect(retry.body).toMatchObject({ replayed: true, operation: { status: 'reconcile' } });
  expect(files.size).toBe(1);
  expect(calls).toHaveLength(0);
  const resumeFrom = first.body.operation.operationId;
  expect((await dispatch(submit, { ...prepare, resumeFrom })).body.operation).toMatchObject({
    status: 'paused',
    tasks: [ref('one')],
    remainingTaskSlugs: ['two'],
  });
  expect((await dispatch(submit, { ...prepare, resumeFrom })).body.replayed).toBe(true);
  expect(calls).toHaveLength(1);
});

it('resumes an expired replacement claim explicitly when no draft started', async () => {
  const { state, seedOperation, files, dispatch, register, execute } = fixture(true);
  state.slugs = ['one'];
  const old = await seedOperation([{ phase: 'preparing', taskSlug: 'one' }], 'expired');
  const replace = {
    revision: 4,
    command: { kind: 'prepare', taskSlugs: ['one'], replaceUnconfirmed: true },
    resumeFrom: old.operationId,
  };
  state.lose = files.size + 1; // The accepted claim persisted but its acknowledgement was lost.
  const claim = (await dispatch(submit, replace)).body.operation;
  expect(claim).toMatchObject({
    status: 'running',
    version: 1,
    latestEvent: { phase: 'accepted' },
    replacedDraft: 'one',
  });
  state.now += 16 * 60_000;
  const read = register();
  const replay = (await read(submit, replace)).body;
  expect(replay).toMatchObject({ replayed: true, operation: { operationId: claim.operationId, status: 'reconcile' } });
  const { unstartedDrafts } = (await read<StudioExperienceResponse>('experience')).body;
  expect(unstartedDrafts).toEqual(['one']);
  expect(execute).not.toHaveBeenCalled();
  const resume = resumePreparation(replay.operation, unstartedDrafts);
  expect((await read(submit, resume)).body.operation).toMatchObject({ status: 'ready', tasks: [ref('one')] });
  expect((await read(submit, resume)).body.replayed).toBe(true);
  expect(execute).toHaveBeenCalledTimes(1);
});

it('resumes only selected missing tasks and preserves previous ready references', async () => {
  const { dispatch, execute, register } = fixture(true);
  const first = (await dispatch(submit, prepare)).body.operation;
  expect(first).toMatchObject({ status: 'paused', tasks: [ref('one')] });
  expect((await dispatch(submit, resumePreparation(first, ['one', 'two']))).code).toBe(409);
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'preparing', taskSlug: 'two' });
    throw new Error(secret);
  });
  const failed = await dispatch(submit, resumePreparation(first));
  expect(failed.body.operation).toMatchObject({
    status: 'reconcile',
    tasks: [],
    failures: [{ taskSlug: 'two', category: 'draft_interrupted' }],
  });
  expect(JSON.stringify(failed.body)).not.toContain(secret);
  const retry = await register()(submit, resumePreparation(failed.body.operation, ['two']));
  expect(retry.body.operation).toMatchObject({ status: 'ready', tasks: [ref('two')] });
  expect(execute.mock.calls.map(([context]) => context.previousTasks)).toEqual([[], [ref('one')], [ref('one')]]);
});

it('keeps untouched cases eligible when a reviewed retry succeeds before the rest of the batch', async () => {
  const { dispatch, execute, register } = fixture(true);
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'preparing', taskSlug: 'one' });
    await emit({ phase: 'failed', taskSlug: 'one', category: 'generation' });
    return { status: 'failed' };
  });
  const original = await dispatch(submit, prepare);
  const retry = await dispatch(submit, resumePreparation(original.body.operation, ['one']));
  expect(retry.body.operation.tasks).toEqual([ref('one')]);
  const fresh = register();
  expect((await fresh<StudioExperienceResponse>('experience')).body.unstartedDrafts).toEqual(['two']);
  const request = resumePreparation(retry.body.operation, ['two']);
  expect((await fresh(submit, { ...request, resumeFrom: original.body.operation.operationId })).code).toBe(409);
  expect((await fresh(submit, request)).body.operation.tasks).toEqual([ref('two')]);
  expect((await fresh(submit, request)).body.replayed).toBe(true);
  expect(execute).toHaveBeenCalledTimes(3);
  expect((await fresh<StudioExperienceResponse>('experience')).body.unstartedDrafts).toBeUndefined();
});

it('never resubmits an uncertain proof, but permits an explicitly unsubmitted remainder', async () => {
  const { dispatch, execute } = await proofFixture();
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'proving', taskSlug: 'one' });
    throw new Error(secret);
  });
  const resumeFrom = (await dispatch(submit, prove)).body.operation.operationId;
  expect((await dispatch(submit, { ...prove, resumeFrom })).code).toBe(409);
  const resume = { revision: 4, command: { kind: 'prove', tasks: [ref('two')] }, resumeFrom };
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'proving', taskSlug: 'two' });
    await emit({ phase: 'failed', taskSlug: 'two' });
    return { status: 'failed' };
  });
  const failed = await dispatch(submit, resume);
  expect(failed.body.operation.status).toBe('failed');
  const retry = await dispatch(submit, { ...resume, resumeFrom: failed.body.operation.operationId });
  expect(retry.body.operation).toMatchObject({ status: 'submitted', pendingRuns: [102] });
});

it('cancels in another process while preserving a late proof receipt and preventing future dispatch', async () => {
  const { dispatch, execute, register } = await proofFixture();
  const dispatched = latch(),
    finishRun = latch();
  const sent: string[] = [];
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'proving', taskSlug: 'one' });
    sent.push('one');
    dispatched.release();
    await finishRun.wait;
    await emit({ phase: 'submitted', ...ref('one'), run: 123, proofId });
    await emit({ phase: 'proving', taskSlug: 'two' });
    sent.push('two');
    return { status: 'submitted' };
  });
  const result = dispatch(submit, prove);
  await dispatched.wait;
  const second = register();
  const op = (await second<StudioExperienceResponse>('experience')).body.operations[0].operationId;
  expect((await second(cancel, { revision: 4, version: 1 }, { op })).code).toBe(409);
  expect((await second(cancel, { revision: 4, version: 2 }, { op, csrf: '0' })).code).toBe(400);
  expect((await second(cancel, { revision: 4, version: 2 }, { op })).body.operation.status).toBe('cancelled');
  expect((await second(cancel, { revision: 4, version: 2 }, { op })).body.replayed).toBe(true);
  finishRun.release();
  expect((await result).body.operation).toMatchObject({ status: 'cancelled', pendingRuns: [123] });
  expect(sent).toEqual(['one']);
  expect((await second<StudioExperienceResponse>('experience')).body.pendingRuns).toEqual([123]);
});

it('rejects corrupt, unscoped, or discontinuous journal data instead of creating another operation', async () => {
  const { dispatch, calls, files } = fixture(true);
  await dispatch(submit, prepare);
  const [first, ...rest] = Array.from(files.keys());
  const key = rest[rest.length - 1];
  const original = files.get(key)!;
  files.set(key, Buffer.from('{' + secret));
  expect((await dispatch(submit, prepare)).code).toBe(503);
  const snapshot = JSON.parse(original.toString()) as Record<string, unknown>;
  files.set(key, Buffer.from(JSON.stringify({ ...snapshot, scope: '0'.repeat(64) })));
  expect((await dispatch('experience')).code).toBe(503);
  files.set(key, Buffer.from(JSON.stringify({ ...snapshot, approval: true })));
  expect((await dispatch('experience')).code).toBe(503);
  files.set(key, original);
  files.delete(first);
  expect((await dispatch(submit, prepare)).code).toBe(503);
  expect(calls).toHaveLength(1);
});

it('paginates bounded, ordered events when a historical batch spans more than one page', async () => {
  const { dispatch, state, seedOperation } = fixture(true);
  state.slugs = Array.from({ length: 18 }, (_, i) => 'test-' + i).sort();
  const { operationId: op } = await seedOperation(
    state.slugs.flatMap((taskSlug) => [
      { phase: 'preparing' as const, taskSlug },
      { phase: 'ready' as const, ...ref(taskSlug) },
    ]),
    'ready'
  );
  const page = await dispatch<StudioOperationEventsResponse>(events, undefined, { op });
  expect(page.body).toMatchObject({ nextCursor: 32, hasMore: true });
  const end = await dispatch<StudioOperationEventsResponse>(events, undefined, { op, after: '32' });
  expect(end.body).toMatchObject({ nextCursor: 38, hasMore: false });
  expect(end.body.events.map((e) => e.version)).toEqual([33, 34, 35, 36, 37, 38]);
});

it('acknowledges a durable preparation before the first model response and reattaches without a second draft', async () => {
  const { dispatch, register, execute } = fixture(true);
  const gate = latch();
  execute.mockImplementationOnce(async (context) => {
    await gate.wait;
    return finish(context);
  });
  try {
    const accepted = await dispatch(submit, prepare, { background: true });
    expect(accepted.code).toBe(202);
    expect(accepted.body.operation).toMatchObject({ status: 'running', version: 1 });
    const other = register();
    const repeat = await other(submit, prepare, { background: true });
    expect(repeat.body).toMatchObject({
      replayed: true,
      operation: { operationId: accepted.body.operation.operationId },
    });
    expect(execute).toHaveBeenCalledTimes(1);
    gate.release();
    await vi.waitFor(async () => {
      const view = await other<StudioExperienceResponse>('experience');
      expect(view.body.operations).toMatchObject([
        { status: 'paused', tasks: [ref('one')], remainingTaskSlugs: ['two'] },
      ]);
    });
  } finally {
    gate.release();
  }
});

it('reattaches a lost proof receipt from Jobs on a read and only dispatches the untouched remainder', async () => {
  const { dispatch, execute, register, findStudioProof, files } = await proofFixture();
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'proving', taskSlug: 'one' });
    throw new Error('lost');
  });
  const op = (await dispatch(submit, prove)).body.operation;
  expect(op.status).toBe('reconcile');
  const size = files.size;
  const read = register();
  expect((await read<StudioExperienceResponse>('experience')).body.operations[0].status).toBe('reconcile');
  findStudioProof.mockResolvedValue({ taskSlug: 'one', run: 101, proofId });
  const view = await read<StudioExperienceResponse>('experience');
  expect(view.body.operations[0]).toMatchObject({
    status: 'failed',
    pendingRuns: [101],
    tasks: [{ ...ref('one'), proofId, run: 101 }],
  });
  expect(findStudioProof.mock.calls[1][1]).toEqual({ ...ref('one'), operationId: op.operationId });
  expect(files.size).toBe(size);
  expect(execute).toHaveBeenCalledTimes(1);
  const remaining = await read(submit, {
    revision: 4,
    command: { kind: 'prove', tasks: [ref('two')] },
    resumeFrom: op.operationId,
  });
  expect(remaining.body.operation.pendingRuns).toEqual([102]);
  expect(execute.mock.calls[1][0].command).toEqual({ kind: 'prove', tasks: [ref('two')] });
  // Once the owner explicitly continues, the first receipt must survive
  // falling out of the bounded Job lookup on a fresh server process.
  findStudioProof.mockReset().mockResolvedValue(null);
  const fresh = await register()<StudioExperienceResponse>('experience');
  expect(fresh.body.operations[1].tasks).toEqual([{ ...ref('one'), run: 101, proofId }]);
  expect(findStudioProof).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(2);
});

it('keeps a failed pre-dispatch checkpoint retryable if the final transition was lost', async () => {
  const { seedOperation, register, findStudioProof, files, execute } = await proofFixture();
  const interrupted = await seedOperation(
    [
      { phase: 'proving', taskSlug: 'one' },
      { phase: 'failed', taskSlug: 'one', category: 'authorization' },
    ],
    'expired',
    { command: { kind: 'prove', tasks: prove.command.tasks } }
  );
  const count = files.size;
  const fresh = register();
  const view = await fresh<StudioExperienceResponse>('experience');
  expect(view.body.operations[0]).toMatchObject({ status: 'failed', tasks: [] });
  expect(findStudioProof).not.toHaveBeenCalled();
  expect(files.size).toBe(count);
  expect(execute).not.toHaveBeenCalled();
  const resumed = await fresh(submit, { ...prove, resumeFrom: interrupted.operationId });
  expect(resumed.body.operation.pendingRuns).toEqual([101, 102]);
  expect(execute).toHaveBeenCalledTimes(1);
});
