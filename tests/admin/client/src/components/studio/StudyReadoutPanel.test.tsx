import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudyReadoutPanel } from '@/components/studio/StudyReadoutPanel';
import type { StudyReadoutViewProps } from '@/components/studio/StudyReadoutView';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

const view = vi.hoisted(() => vi.fn<(props: StudyReadoutViewProps) => void>());
vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button' }));
vi.mock('@/components/studio/StudyReadoutView', () => ({
  StudyReadoutView(props: StudyReadoutViewProps) {
    view(props);
    return <div>{JSON.stringify(props.loadState)}</div>;
  },
}));

const study = { study_id: 'my-study', revision_num: 2 } as StudySpecRevision;
const empty = { state: 'confirmed_empty', studyId: study.study_id };
const results = (...ids: string[]) => ({
  state: 'partial',
  studyId: study.study_id,
  runs: ids.map((runId) => ({ runId, comparison: runId, verdict: 'measured', costUsd: null })),
});
const twoHours = 2 * 60 * 60 * 1000;

async function advance(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('StudyReadoutPanel after launch', () => {
  let dom: ReturnType<typeof installTestDom>;
  let mounted: ReturnType<typeof mountReact>;
  const request = vi.fn<typeof fetch>();

  beforeEach(() => {
    dom = installTestDom();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', request);
  });

  afterEach(() => {
    mounted.unmount();
    dom.cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.each(['42', 'job-42'])('checks only this study until the exact run appears for %s', async (waitingForRun) => {
    request
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json(results('job-420', 'job-4')))
      .mockResolvedValueOnce(Response.json(results('job-420', 'job-42')));
    mounted = mountReact(<StudyReadoutPanel study={study} waitingForRun={waitingForRun} />, dom.container);
    await advance();
    expect(dom.container.textContent).toContain('Waiting for results from job-42');
    expect(dom.container.textContent).toContain('Refresh');
    await advance(20_000);
    expect(dom.container.textContent).toContain('Results below are from other runs');
    expect(dom.container.textContent).toContain('job-420');
    await advance(30_000);
    expect(dom.container.textContent).toContain('Results for job-42 are in the readout');
    await advance(twoHours);
    expect(request).toHaveBeenCalledTimes(3);
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe('/api/cc/studies/my-study/readout');
      expect(init?.method ?? 'GET').toBe('GET');
    }
    expect(dom.container.textContent).not.toContain('ended');
  });

  it('stops if a later GET fails and does not imply the measurement failed', async () => {
    request.mockResolvedValueOnce(Response.json(empty)).mockRejectedValueOnce(new Error('Connection lost'));
    mounted = mountReact(<StudyReadoutPanel study={study} waitingForRun="42" />, dom.container);
    await advance(twoHours);
    expect(dom.container.textContent).toContain('Couldn’t check results for job-42');
    expect(view.mock.lastCall?.[0].loadState).toMatchObject({ kind: 'query_failed', error: 'Connection lost' });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    { state: 'query_failed', studyId: study.study_id, reason: 'SQL error' },
    { state: 'unavailable', studyId: study.study_id, reason: 'Disconnected' },
    { ...results('job-42'), studyId: 'another-study' },
  ])('stops on $state for $studyId and keeps manual retry', async (failure) => {
    request.mockResolvedValueOnce(Response.json(failure)).mockResolvedValueOnce(Response.json(results('job-42')));
    mounted = mountReact(<StudyReadoutPanel study={study} waitingForRun="42" />, dom.container);
    await advance(twoHours);
    expect(dom.container.textContent).toContain('Automatic checks stopped');
    expect(request).toHaveBeenCalledTimes(1);
    act(() => view.mock.lastCall?.[0].onRefresh?.());
    await advance();
    expect(dom.container.textContent).toContain('Results for job-42 are in the readout');
  });

  it('never overlaps reads and aborts a stalled check at the deadline, retaining manual refresh', async () => {
    request
      .mockResolvedValueOnce(Response.json(results('job-41')))
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(Response.json(results('job-42')));
    mounted = mountReact(<StudyReadoutPanel study={study} waitingForRun="42" />, dom.container);
    await advance(twoHours - 1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]?.signal?.aborted).toBe(false);
    await advance(1);
    expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(dom.container.textContent).toContain('Automatic checks for job-42 ended');
    expect(dom.container.textContent).toContain('Results below are from other runs');
    await advance(twoHours);
    expect(request).toHaveBeenCalledTimes(2);
    act(() => view.mock.lastCall?.[0].onRefresh?.());
    await advance();
    expect(dom.container.textContent).toContain('Results for job-42 are in the readout');
  });

  it('drops a late response when the target changes and cancels the next check on unmount', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    request.mockReturnValueOnce(pending).mockResolvedValueOnce(Response.json(empty));
    mounted = mountReact(<StudyReadoutPanel study={study} waitingForRun="41" />, dom.container);
    mounted.rerender(<StudyReadoutPanel study={study} waitingForRun="42" />);
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    finish(Response.json(results('job-41')));
    await advance();
    expect(dom.container.textContent).toContain('Waiting for results from job-42');
    expect(dom.container.textContent).not.toContain('job-41');
    mounted.unmount();
    await advance(twoHours);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('leaves ordinary reads manual and never fetches for an override', async () => {
    request.mockResolvedValueOnce(Response.json(empty));
    mounted = mountReact(<StudyReadoutPanel study={study} />, dom.container);
    await advance(twoHours);
    expect(view.mock.lastCall?.[0].onRefresh).toBeTypeOf('function');
    expect(dom.container.textContent).toBe('{"kind":"confirmed_empty"}');
    mounted.rerender(
      <StudyReadoutPanel study={study} waitingForRun="42" overrideLoadState={{ kind: 'confirmed_empty' }} />
    );
    await advance(twoHours);
    expect(view.mock.lastCall?.[0].onRefresh).toBeUndefined();
    expect(dom.container.textContent).not.toContain('Checking automatically');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
