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
const backgroundMs = 6 * 60_000;

function hide(hidden: boolean) {
  Object.assign(document, { hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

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
