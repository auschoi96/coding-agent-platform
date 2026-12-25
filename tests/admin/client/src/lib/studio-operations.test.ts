import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { proveBatch } from '@/lib/studio-operations';
import type { StudySpecRevision } from '@app/shared/study-types';

vi.mock('@/lib/kit', () => ({ AUTH_FAILURE_EVENT: 'auth-failure' }));

const study = { study_id: 'proofs', revision_num: 2, value_card_digest: 'a'.repeat(64) } as StudySpecRevision;
const task = { taskSlug: 'totals', stagingId: 'stg-' + 'b'.repeat(24), taskChecksum: 'c'.repeat(64) };
const proof = { ...task, run: 42, proofId: 'proof-' + 'd'.repeat(20) + '-' + 'e'.repeat(32) };
const running = {
  studyId: study.study_id,
  revision: study.revision_num,
  operationId: 'f'.repeat(64),
  command: 'prove',
  status: 'running',
  version: 1,
  tasks: [],
};
const submitted = { ...running, version: 4, status: 'submitted', tasks: [proof] };
const snapshot = (...operations: object[]) => Response.json({ study, operations });
const request = vi.fn<typeof fetch>();
const writes = () => request.mock.calls.filter(([, init]) => init?.method === 'POST');
function payload(index: number): unknown {
  const body = writes()[index][1]?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON operations request');
  return JSON.parse(body) as unknown;
}
const backgroundMs = 6 * 60_000;

function hide(hidden: boolean) {
  Object.assign(document, { hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

const cases = Array.from({ length: 6 }, (_, index) => ({
  taskSlug: 'case-0' + (index + 1),
  stagingId: 'stg-' + (index + 1).toString().repeat(24),
  taskChecksum: (index + 1).toString().repeat(64),
}));
const copy = { ...task, taskSlug: cases[1].taskSlug };
const receipt = (item: typeof task, index: number) => ({
  ...item,
  run: 100 + index,
  proofId: 'proof-' + 'a'.repeat(20) + '-' + String(index).repeat(32),
});
const original = { ...running, command: 'prepare', status: 'ready', operationId: '1'.repeat(64), tasks: cases };
const stopped = { ...submitted, operationId: '2'.repeat(64), status: 'failed', tasks: cases.slice(0, 2).map(receipt) };
const correction = { ...original, operationId: '3'.repeat(64), tasks: [copy], corrects: stopped.tasks[1] };
const latest = { ...submitted, operationId: '4'.repeat(64), tasks: [receipt(copy, 7)] };
const resumable = cases.slice(2, 5);
const mixed = () => ({
  study,
  operations: [latest, correction, stopped, original],
  resumableProofs: resumable,
});
const confirmed = { ...submitted, operationId: '5'.repeat(64), tasks: resumable.map((t, i) => receipt(t, i + 2)) };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('window', { location: { search: '?view=studio' } });
  vi.stubGlobal('fetch', request);
  request
    .mockReset()
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(Response.json({ operation: running, replayed: false }, { status: 202 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('continues only the exact earlier inputs against the latest corrected submission, then starts the sixth separately', async () => {
  request
    .mockReset()
    .mockResolvedValueOnce(Response.json(mixed()))
    .mockResolvedValueOnce(Response.json({ operation: confirmed, replayed: false }));
  const signal = new AbortController().signal;
  const result = await proveBatch(study, cases.slice(2), signal);
  expect(payload(0)).toEqual({
    revision: 2,
    command: { kind: 'prove', tasks: resumable },
    resumeFrom: latest.operationId,
  });
  expect(result).toEqual(confirmed.tasks);
  expect(writes()).toHaveLength(1);
  const sixth = receipt(cases[5], 5);
  request
    .mockResolvedValueOnce(snapshot(confirmed, ...mixed().operations))
    .mockResolvedValueOnce(Response.json({ operation: { ...submitted, tasks: [sixth] }, replayed: false }));
  expect(await proveBatch(study, [cases[5]], signal)).toEqual([sixth]);
  expect(payload(1)).toEqual({
    revision: 2,
    command: { kind: 'prove', tasks: [cases[5]] },
  });
  request.mockResolvedValueOnce(snapshot({ ...submitted, tasks: [sixth] }, confirmed, ...mixed().operations));
  expect(await proveBatch(study, [cases[5]], signal)).toEqual([sixth]);
  expect(writes()).toHaveLength(2);
});

it.each(['failed', 'cancelled', 'submitted'])(
  'binds a smaller continuation to the newest %s operation',
  async (status) => {
    const next = { ...confirmed, tasks: [confirmed.tasks[1]] };
    request
      .mockReset()
      .mockResolvedValueOnce(
        Response.json({ ...mixed(), operations: [{ ...latest, status }, correction, stopped, original] })
      )
      .mockResolvedValueOnce(Response.json({ operation: next, replayed: false }));
    const input = [resumable[1]];
    expect(await proveBatch(study, input, new AbortController().signal)).toEqual(next.tasks);
    expect(payload(0)).toEqual({
      revision: 2,
      command: { kind: 'prove', tasks: input },
      resumeFrom: latest.operationId,
    });
  }
);

it('preserves an explicit corrected-copy-only request ahead of the untouched group', async () => {
  request
    .mockReset()
    .mockResolvedValueOnce(Response.json({ ...mixed(), operations: [correction, stopped, original] }))
    .mockResolvedValueOnce(Response.json({ operation: latest, replayed: false }));
  expect(await proveBatch(study, [copy], new AbortController().signal)).toEqual(latest.tasks);
  expect(payload(0)).toEqual({
    revision: 2,
    command: { kind: 'prove', tasks: [copy] },
    resumeFrom: stopped.operationId,
  });
});

it.each(['cancelled', 'failed'])(
  'starts thirteen fresh proofs after the only %s input has a receipt',
  async (status) => {
    const tasks = Array.from({ length: 14 }, (_, index) => ({
      taskSlug: 'case-' + String(index + 1).padStart(2, '0'),
      stagingId: 'stg-' + (index + 1).toString(16).repeat(24),
      taskChecksum: (index + 1).toString(16).repeat(64),
    }));
    const prior = { ...stopped, status, tasks: [receipt(tasks[0], 1)] };
    const remaining = tasks.slice(1);
    const proofs = remaining.map((item, i) => ({
      ...item,
      run: 102 + i,
      proofId: 'proof-' + 'e'.repeat(20) + '-' + (i + 2).toString(16).repeat(32),
    }));
    request
      .mockReset()
      .mockResolvedValueOnce(snapshot(prior, { ...original, tasks }))
      .mockResolvedValueOnce(Response.json({ operation: { ...confirmed, tasks: proofs }, replayed: false }));
    expect(await proveBatch(study, tasks, new AbortController().signal)).toEqual([...prior.tasks, ...proofs]);
    expect(payload(0)).toEqual({ revision: 2, command: { kind: 'prove', tasks: remaining } });
    expect(writes()).toHaveLength(1);
  }
);

it.each(['cancelled', 'failed'])('treats a new corrected copy as fresh after a closed %s selection', async (status) => {
  request
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ study, operations: [correction, { ...stopped, status }, original], resumableProofs: [] })
    )
    .mockResolvedValueOnce(Response.json({ operation: latest, replayed: false }));
  expect(await proveBatch(study, [copy], new AbortController().signal)).toEqual(latest.tasks);
  expect(payload(0)).toEqual({ revision: 2, command: { kind: 'prove', tasks: [copy] } });
});

it('keeps a cancelled dispatch out of fresh proof until a matching receipt appears', async () => {
  const cancelled = {
    ...stopped,
    status: 'cancelled',
    tasks: [],
    latestEvent: {
      phase: 'cancelled',
      category: 'uncertain',
      operationId: stopped.operationId,
      version: stopped.version,
      ...cases[0],
    },
  };
  const fresh = cases.slice(1);
  const next = { ...confirmed, tasks: fresh.map((item, i) => receipt(item, i + 1)) };
  request
    .mockReset()
    .mockResolvedValueOnce(snapshot(cancelled, original))
    .mockResolvedValueOnce(Response.json({ operation: next, replayed: false }))
    .mockResolvedValueOnce(snapshot(next, cancelled, original))
    .mockResolvedValueOnce(snapshot(next, { ...cancelled, tasks: [receipt(cases[0], 0)] }, original));
  const signal = new AbortController().signal;
  expect(await proveBatch(study, cases, signal)).toEqual(next.tasks);
  expect(payload(0)).toEqual({ revision: 2, command: { kind: 'prove', tasks: fresh } });
  await expect(proveBatch(study, [cases[0]], signal)).rejects.toThrow('Check saved activity');
  expect(await proveBatch(study, [cases[0]], signal)).toEqual([receipt(cases[0], 0)]);
  expect(writes()).toHaveLength(1);
});

it.each(['running', 'reconcile'])('makes no new request with a %s proof', async (status) => {
  request.mockReset().mockResolvedValueOnce(
    Response.json({
      ...mixed(),
      operations: [{ ...latest, status }, correction, stopped, original],
    })
  );
  await expect(proveBatch(study, resumable, new AbortController().signal)).rejects.toThrow('Check saved activity');
  expect(writes()).toHaveLength(0);
});

it.each([
  { name: 'duplicate', refs: [cases[2], cases[2]] },
  { name: 'submitted', refs: [cases[0]] },
  { name: 'stale staging ID', refs: [{ ...cases[2], stagingId: cases[4].stagingId }] },
  { name: 'stale checksum', refs: [{ ...cases[2], taskChecksum: cases[4].taskChecksum }] },
  { name: 'proof as a task', refs: [receipt(cases[3], 4)] },
  { name: 'malformed', refs: null },
])('refuses a $name continuation before POST', async ({ refs }) => {
  request.mockReset().mockResolvedValueOnce(Response.json({ ...mixed(), resumableProofs: refs }));
  await expect(proveBatch(study, cases.slice(2), new AbortController().signal)).rejects.toThrow('Check saved activity');
  expect(writes()).toHaveLength(0);
});

it.each(['group', 'operation'])('does not expand consent on a changed %s after review', async (changed) => {
  const displayed = cases.slice(2).map((item) => ({
    ...item,
    proofReview: { previous: latest.operationId, selected: item !== cases[5], onAccepted: vi.fn() },
  }));
  const data =
    changed === 'group'
      ? { ...mixed(), resumableProofs: [] }
      : { ...mixed(), operations: [{ ...latest, operationId: '8'.repeat(64) }, correction, stopped, original] };
  request.mockReset().mockResolvedValueOnce(Response.json(data));
  await expect(proveBatch(study, displayed, new AbortController().signal)).rejects.toThrow('Check saved activity');
  expect(writes()).toHaveLength(0);
});

it('continues an authorized hidden dispatch with sparse status reads and no second submission', async () => {
  hide(true);
  request.mockResolvedValueOnce(snapshot(submitted));
  const result = proveBatch(study, [task], new AbortController().signal);
  await vi.advanceTimersByTimeAsync(backgroundMs - 1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(writes()[0][0]).toBe('/api/cc/studies/proofs/operations');
  expect(new Headers(writes()[0][1]?.headers).get('Prefer')).toBe('respond-async');
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual([proof]);
  expect(writes()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('accepts a reconciled submission at the same version after three hidden intervals', async () => {
  hide(true);
  request
    .mockResolvedValueOnce(snapshot(running))
    .mockResolvedValueOnce(snapshot(running))
    .mockResolvedValueOnce(snapshot({ ...submitted, version: running.version }));
  const result = proveBatch(study, [task], new AbortController().signal);
  await vi.advanceTimersByTimeAsync(3 * backgroundMs);
  expect(await result).toEqual([proof]);
  expect(writes()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('renews the wait on real progress and checks once immediately on returning to the tab', async () => {
  hide(true);
  const progress = { ...running, version: 2 };
  request
    .mockResolvedValueOnce(snapshot(running))
    .mockResolvedValueOnce(snapshot(progress))
    .mockResolvedValueOnce(snapshot(progress))
    .mockResolvedValueOnce(snapshot(submitted));
  const result = proveBatch(study, [task], new AbortController().signal);
  await vi.advanceTimersByTimeAsync(3 * backgroundMs);
  expect(request).toHaveBeenCalledTimes(5);
  hide(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(await result).toEqual([proof]);
  expect(request).toHaveBeenCalledTimes(6);
  expect(writes()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('honors both tab visibility and the active Evals view, then restores the foreground cadence', async () => {
  request.mockResolvedValueOnce(snapshot(running)).mockResolvedValueOnce(snapshot(submitted));
  const result = proveBatch(study, [task], new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1000);
  hide(true);
  await vi.advanceTimersByTimeAsync(60_000);
  window.location.search = '?view=benchmarks';
  hide(false);
  await vi.advanceTimersByTimeAsync(3500);
  expect(request).toHaveBeenCalledTimes(2);
  window.location.search = '?view=studio';
  await vi.advanceTimersByTimeAsync(3500);
  expect(request).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(3499);
  expect(request).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual([proof]);
  expect(writes()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('cleans up a cancelled background wait without cancelling the workspace operation', async () => {
  hide(true);
  const caller = new AbortController();
  const result = proveBatch(study, [task], caller.signal);
  await vi.advanceTimersByTimeAsync(1000);
  caller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(vi.getTimerCount()).toBe(0);
  hide(false);
  await vi.advanceTimersByTimeAsync(backgroundMs);
  expect(request).toHaveBeenCalledTimes(2);
  expect(writes()).toHaveLength(1);
});

it.each(['cancelled', '503'])('stops on %s without retrying the accepted operation', async (outcome) => {
  request.mockResolvedValueOnce(
    outcome === '503' ? new Response(null, { status: 503 }) : snapshot({ ...running, version: 2, status: 'cancelled' })
  );
  const result = proveBatch(study, [task], new AbortController().signal);
  const stopped = expect(result).rejects.toThrow('Check saved activity');
  await vi.advanceTimersByTimeAsync(backgroundMs);
  await stopped;
  expect(request).toHaveBeenCalledTimes(3);
  expect(writes()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['stale', 'missing', 'advancing'])('limits a %s journal that never finishes', async (scenario) => {
  hide(true);
  let version = 1;
  request.mockImplementation(() => {
    if (scenario === 'advancing') version++;
    return Promise.resolve(scenario === 'missing' ? snapshot() : snapshot({ ...running, version }));
  });
  const result = proveBatch(study, [task], new AbortController().signal);
  const stopped = expect(result).rejects.toThrow('Check saved activity');
  await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
  await stopped;
  expect(request).toHaveBeenCalledTimes(2 + (scenario === 'advancing' ? 20 : 3));
  expect(writes()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['timeout', 'caller'])('stops an in-flight read on %s without cancelling dispatch', async (reason) => {
  request.mockImplementationOnce(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        signal.addEventListener(
          'abort',
          () => {
            const cause: unknown = signal.reason;
            reject(cause instanceof Error ? cause : new Error('Activity read aborted'));
          },
          { once: true }
        );
      })
  );
  const caller = new AbortController();
  const result = proveBatch(study, [task], caller.signal);
  const stopped =
    reason === 'caller'
      ? expect(result).rejects.toMatchObject({ name: 'AbortError' })
      : expect(result).rejects.toThrow('Check saved activity');
  await vi.advanceTimersByTimeAsync(3500);
  if (reason === 'caller') caller.abort();
  else await vi.advanceTimersByTimeAsync(120_000);
  await stopped;
  expect(caller.signal.aborted).toBe(reason === 'caller');
  expect(request).toHaveBeenCalledTimes(3);
  expect(writes()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
