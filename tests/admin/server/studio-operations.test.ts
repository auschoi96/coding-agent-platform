import { expect, it, vi } from 'vitest';
import type { StudioExperienceResponse, StudioOperationEventsResponse } from '@app/shared/studio-operations';
import { fixture, finish, latch, user, secret, ref, prepare, proofId } from './studio-operation-fixture';
const prove = { revision: 4, command: { kind: 'prove', tasks: [ref('one'), ref('two')] } };
const submit = 'operations';
const events = 'operations/:op/events';
const cancel = 'operations/:op/cancel';
const review = 'operations/:op/tasks/:taskSlug';

it.each(['Test a clean install.', 'Connect to a live workspace.'])(
  'blocks unsupported offline generation before a claim or dispatch for %s',
  async (goal) => {
    const { dispatch, state, files, calls } = fixture();
    state.goal = goal;
    expect((await dispatch(submit, prepare)).code).toBe(409);
    expect(files.size).toBe(0);
    expect(calls).toEqual([]);
  }
);

it('survives disconnect and restart, returns ordered progress, and never writes on a read', async () => {
  const { register, dispatch, files, calls, inspect, directories } = fixture();
  expect((await dispatch<StudioExperienceResponse>('experience')).body.operations).toEqual([]);
  expect(directories.size).toBe(0);
  await dispatch(submit, prepare, { disconnected: true });
  const resume = register();
  const size = files.size;
  expect(directories.size).toBe(1);
  const view = await resume<StudioExperienceResponse>('experience');
  expect(view.body.operations).toMatchObject([{ status: 'ready', tasks: [ref('one'), ref('two')], version: 6 }]);
  expect(view.body.refreshTaskNames).toBeUndefined();
  expect(inspect.mock.calls.map(([arg]) => [arg.reference.taskSlug, arg.metadataOnly])).toEqual([
    ['one', true],
    ['two', true],
  ]);
  inspect.mockClear();
  const op = view.body.operations[0].operationId;
  const page = await resume<StudioOperationEventsResponse>(events, undefined, { op, after: '2' });
  expect(page.body.events.map((e) => e.phase)).toEqual(['ready', 'preparing', 'ready', 'ready']);
  expect(page.body).toMatchObject({ nextCursor: 6, hasMore: false });
  expect((await resume(events, undefined, { op, after: '-1' })).code).toBe(400);
  expect((await resume(events, undefined, { op, after: '7' })).code).toBe(409);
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
  for (const [key, body] of files) {
    expect(key).toMatch(
      /^\/Volumes\/test_cat\/cap_evals\/upload_inbox\/_studio_operations\/[a-f0-9]{64}\/[a-f0-9]{64}\/4\/\d{4}\.json$/
    );
    expect(body.toString()).not.toContain(user);
    expect(body.toString()).not.toContain(secret);
    expect(body.toString()).not.toContain('instruction.md');
  }
  expect(calls).toEqual([op]);
  expect((await register('456')<StudioExperienceResponse>('experience')).body.operations).toEqual([]);
});

it('admits just one concurrent claimant across app processes and rejects overlapping subsets', async () => {
  const { dispatch, register, execute, calls } = fixture();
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
  expect((await second(submit, prepare)).code).toBe(409);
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
  const { dispatch, state, calls, files } = fixture();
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
  expect((await dispatch('experience')).code).toBe(403);
  state.user = user;
  state.allowed = false;
  expect((await dispatch(submit, prepare)).code).toBe(403);
  state.allowed = true;
  state.ambiguous = true;
  expect((await dispatch(submit, prepare)).code).toBe(503);
  expect(calls).toEqual([]);
  expect(files.size).toBe(0);
});

it('requires a distinct, explicit continuation for a name refresh and refuses it on current tasks', async () => {
  const { dispatch, files, calls } = fixture();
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
  const { dispatch, state, execute } = fixture();
  const sent: string[] = [];
  execute.mockImplementationOnce(async ({ emit }) => {
    for (const taskSlug of ['one', 'two']) {
      await emit({ phase: 'preparing', taskSlug });
      sent.push(taskSlug);
      await emit({ phase: 'ready', ...ref(taskSlug) });
      state.revision++;
    }
    return { status: 'ready' };
  });
  const reply = await dispatch(submit, prepare);
  expect(reply.body.operation.status).toBe('reconcile');
  expect(sent).toEqual(['one']);
  expect((await dispatch<StudioExperienceResponse>('experience')).body.operations).toEqual([]);
});

it('treats an uncertain claim as lost and exposes an expired lease without silently restarting', async () => {
  const { dispatch, state, calls, register, files } = fixture();
  state.lose = 1;
  const first = await dispatch(submit, prepare);
  expect(first.body).toMatchObject({ replayed: true, operation: { status: 'running' } });
  state.now += 16 * 60000;
  const retry = await register()(submit, prepare);
  expect(retry.body).toMatchObject({ replayed: true, operation: { status: 'reconcile' } });
  expect(files.size).toBe(1);
  expect(calls).toHaveLength(0);
  const resumeFrom = first.body.operation.operationId;
  expect((await dispatch(submit, { ...prepare, resumeFrom })).body.operation.status).toBe('ready');
  expect((await dispatch(submit, { ...prepare, resumeFrom })).body.replayed).toBe(true);
  expect(calls).toHaveLength(1);
});

it('resumes only selected missing tasks and preserves previous ready references', async () => {
  const { dispatch, execute, register } = fixture();
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'preparing', taskSlug: 'one' });
    await emit({ phase: 'ready', ...ref('one') });
    await emit({ phase: 'preparing', taskSlug: 'two' });
    throw new Error(secret);
  });
  const first = await dispatch(submit, prepare);
  expect(first.body.operation).toMatchObject({ status: 'reconcile', tasks: [ref('one')] });
  expect(JSON.stringify(first.body)).not.toContain(secret);
  const resumeFrom = first.body.operation.operationId;
  const retry = await register()(submit, { revision: 4, command: { kind: 'prepare', taskSlugs: ['two'] }, resumeFrom });
  expect(retry.body.operation).toMatchObject({ status: 'ready', tasks: [ref('two')] });
  expect(execute.mock.calls[1][0].previousTasks).toEqual([ref('one')]);
});

it('keeps untouched cases eligible when a reviewed retry succeeds before the rest of the batch', async () => {
  const { dispatch, execute, register } = fixture();
  execute.mockImplementationOnce(async ({ emit }) => {
    await emit({ phase: 'preparing', taskSlug: 'one' });
    await emit({ phase: 'failed', taskSlug: 'one', category: 'generation' });
    return { status: 'failed' };
  });
  const original = await dispatch(submit, prepare);
  const retry = await dispatch(submit, {
    revision: 4,
    command: { kind: 'prepare', taskSlugs: ['one'] },
    resumeFrom: original.body.operation.operationId,
  });
  expect(retry.body.operation.tasks).toEqual([ref('one')]);
  const fresh = register();
  expect((await fresh<StudioExperienceResponse>('experience')).body.unstartedDrafts).toEqual(['two']);
  const request = {
    revision: 4,
    command: { kind: 'prepare', taskSlugs: ['two'] },
    resumeFrom: retry.body.operation.operationId,
  };
  expect((await fresh(submit, { ...request, resumeFrom: original.body.operation.operationId })).code).toBe(409);
  expect((await fresh(submit, request)).body.operation.tasks).toEqual([ref('two')]);
  expect((await fresh(submit, request)).body.replayed).toBe(true);
  expect(execute).toHaveBeenCalledTimes(3);
  expect((await fresh<StudioExperienceResponse>('experience')).body.unstartedDrafts).toBeUndefined();
});

it('never resubmits an uncertain proof, but permits an explicitly unsubmitted remainder', async () => {
  const { dispatch, execute } = fixture();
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
  const { dispatch, execute, register } = fixture();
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
  const { dispatch, calls, files } = fixture();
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

it('paginates bounded, ordered events when a batch spans more than one page', async () => {
  const { dispatch, state } = fixture();
  state.slugs = Array.from({ length: 18 }, (_, i) => 'test-' + i);
  const op = (await dispatch(submit, prepare)).body.operation.operationId;
  const page = await dispatch<StudioOperationEventsResponse>(events, undefined, { op });
  expect(page.body).toMatchObject({ nextCursor: 32, hasMore: true });
  const end = await dispatch<StudioOperationEventsResponse>(events, undefined, { op, after: '32' });
  expect(end.body).toMatchObject({ nextCursor: 38, hasMore: false });
  expect(end.body.events.map((e) => e.version)).toEqual([33, 34, 35, 36, 37, 38]);
});

it('acknowledges a durable preparation before the first model response and reattaches without a second draft', async () => {
  const { dispatch, register, execute } = fixture();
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
      expect(view.body.operations).toMatchObject([{ status: 'ready', tasks: [ref('one'), ref('two')] }]);
    });
  } finally {
    gate.release();
  }
});

it('reattaches a lost proof receipt from Jobs on a read and only dispatches the untouched remainder', async () => {
  const { dispatch, execute, register, findStudioProof, files } = fixture();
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
});
