import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudyReadoutPanel, type StudyReadoutPanelProps } from '@/components/studio/StudyReadoutPanel';
import type { StudyReadoutViewProps } from '@/components/studio/StudyReadoutView';
import { KitContext } from '@/lib/kit';
import type { StudySpecRevision } from '@app/shared/study-types';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import type { MeasurementStatus, StudioLaunchHistory, StudioLaunchRecord } from '@app/shared/studio-launch-history';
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

const locked = {
  ...study,
  study_lock_digest: 'a'.repeat(64),
  value_card_digest: 'b'.repeat(64),
  claims_matrix: {
    rows: Array.from({ length: 14 }, (_, i) => ({
      task_slug: `case-${i}`,
      origin: 'uploaded' as const,
      claim_id: 'lookup',
      claims_covered: ['lookup'],
      work_type: 'search',
      prompt_goal: 'Find the table',
      gating_reward_rule: 'Correct table',
      report_only_metrics: [],
    })),
  },
  arms_plan: {
    job_key: 'cap_harbor_codex',
    attempts: 5,
    shipped_components: 'none',
    arms: [{ name: 'with-ontology', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS }],
  },
} satisfies StudySpecRevision;

function history(record: Partial<StudioLaunchRecord> = {}, overrides: Partial<StudioLaunchHistory> = {}) {
  return Response.json({
    studyId: locked.study_id,
    revision: locked.revision_num,
    studyLockDigest: locked.study_lock_digest,
    valueCardDigest: locked.value_card_digest,
    launches: [{ kind: 'measurement', status: 'running', runId: '42', ...record }],
    ...overrides,
  } satisfies StudioLaunchHistory);
}

function running(details: Partial<MeasurementStatus> = {}, runId = '42') {
  return history({
    runId,
    measurement: {
      jobId: '987654321098765432',
      startedAtMs: Date.now() - 65_000,
      phase: 'running',
      cases: 14,
      attempts: 5,
      concurrency: 2,
      setups: [{ name: 'current' }, { name: 'with-ontology' }],
      ...details,
    },
  });
}

type TestElement = ReturnType<typeof installTestDom>['container'];
function elements(root: TestElement): TestElement[] {
  return [root, ...root.childNodes.filter((n): n is TestElement => n.nodeType === 1).flatMap(elements)];
}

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

  describe('guided measurement', () => {
    const waiting = vi.fn();
    const historyGet = ['GET', '/api/cc/studies/my-study/launch-history'];
    const readoutGet = ['GET', '/api/cc/studies/my-study/readout'];
    const reads = () => request.mock.calls.map(([url, init]) => [init?.method ?? 'GET', url]);
    const find = (attribute: string, value: string, root = dom.container) =>
      elements(root).find((el) => el.getAttribute(attribute) === value);
    const bar = (name: string) =>
      elements(dom.container).find(
        (el) => el.getAttribute('role') === 'progressbar' && el.getAttribute('aria-label')?.toLowerCase().includes(name)
      );

    async function open(
      responses: Response[],
      {
        workspaceUrl = 'https://workspace.invalid',
        ...props
      }: Partial<StudyReadoutPanelProps> & { workspaceUrl?: string } = {}
    ) {
      for (const response of responses) request.mockResolvedValueOnce(response);
      const kit = {
        workspaceUrl,
        user: 'tester',
        catalog: 'demo',
        target: 'prod',
        kitFolder: 'kit',
        probeAppId: 'test',
      };
      mounted = mountReact(
        <KitContext.Provider value={kit}>
          <StudyReadoutPanel study={locked} guided watchLatest onWaitingChange={waiting} {...props} />
        </KitContext.Provider>,
        dom.container
      );
      await advance();
    }

    function expectOnlyHistory(count: number) {
      expect(reads()).toEqual(Array.from({ length: count }, () => historyGet));
      expect(view).not.toHaveBeenCalled();
      expect(waiting).toHaveBeenLastCalledWith(true);
      expect(dom.container.textContent).not.toMatch(
        /%|pass rate|\b(ratings?|passed|better|worse)\b|\d+ (trials? )?(completed|finished|scored)/i
      );
    }

    it('recovers independent round reports and activity for the two locked setups', async () => {
      const reported = { state: 'reported' } as const;
      const activity = { requests: 73, trialIds: 11, errors: 1, lastRequestMs: Date.now() - 5000 };
      await open([
        running({
          setups: [
            { name: 'current', rounds: [reported, reported] },
            { name: 'with-ontology', rounds: [reported], activity },
          ],
        }),
      ]);
      expectOnlyHistory(1);
      expect(dom.container.textContent).toContain('140 planned trials');
      expect(dom.container.textContent).toContain('14 cases × 5 attempts × 2 setups');
      expect(bar('current')?.getAttribute('aria-valuenow')).toBe('2');
      expect(bar('current')?.closest('li')?.textContent).not.toContain('73 model requests');
      const candidate = bar('with-ontology');
      expect(candidate?.getAttribute('aria-valuemax')).toBe('5');
      expect(candidate?.getAttribute('aria-valuenow')).toBe('1');
      const row = candidate?.closest('li')?.textContent;
      expect(row).toContain('Unity Ontology');
      expect(row).toMatch(/73 model requests/i);
      expect(row).toMatch(/11 (distinct )?trial IDs/i);
      expect(row).toMatch(/1 request error/i);
      const job = find('data-testid', 'measurement-job');
      expect(job?.getAttribute('href')).toBe('https://workspace.invalid/jobs/987654321098765432/runs/42');
      expect(job?.getAttribute('rel')).toBe('noopener noreferrer');
      expect(job?.getAttribute('target')).toBe('_blank');
    });

    it.each(['retried', 'error'] as const)(
      'counts the first round only if its sandbox retry succeeds (%s)',
      async (outcome) => {
        const round = (state: 'retrying' | typeof outcome) =>
          running({
            setups: [
              { name: 'current', rounds: [{ state, excluded: 3, reason: 'sandbox' }] },
              { name: 'with-ontology', rounds: [{ state: 'reported' }] },
            ],
          });
        await open([round('retrying'), round(outcome)]);
        const notice = () => find('role', 'status', bar('current')!.closest('li')!)?.textContent;
        const during = notice();
        expectOnlyHistory(1);
        expect(bar('current')?.getAttribute('aria-valuenow')).toBe('0');
        expect(during).toMatch(/retr(y|i)|re-?run|again/i);
        expect(bar('with-ontology')?.closest('li')?.textContent).not.toMatch(/sandbox/i);
        await advance(20_000);
        expectOnlyHistory(2);
        expect(bar('current')?.getAttribute('aria-valuenow')).toBe(outcome === 'retried' ? '1' : '0');
        expect(bar('with-ontology')?.getAttribute('aria-valuenow')).toBe('1');
        const after = notice();
        expect(after).not.toBe(during);
        for (const message of [during, after]) {
          expect(message).toMatch(/\b3\b/);
          expect(message).toMatch(/sandbox/i);
        }
        if (outcome === 'error') expect(after).toMatch(/error|failed/i);
      }
    );

    it('keeps missing round counts indeterminate for a single setup and omits an unsafe link', async () => {
      await open([running({ setups: [{ name: 'current' }] })], {
        study: { ...locked, arms_plan: { ...locked.arms_plan, baseline_only: true, arms: [] } },
        workspaceUrl: 'http://workspace.invalid',
      });
      expectOnlyHistory(1);
      expect(dom.container.textContent).toContain('70 planned trials');
      expect(dom.container.textContent).toContain('14 cases × 5 attempts × 1 setup');
      expect(bar('current')?.getAttribute('aria-valuenow')).toBeNull();
      expect(bar('current')?.getAttribute('aria-valuetext')).toBeTruthy();
      expect(dom.container.textContent).not.toMatch(/with-ontology|\d+ model requests?/i);
      expect(find('data-testid', 'measurement-job')).toBeUndefined();
    });

    it('shows unresolved exclusions as coverage risk even when the runner returned successfully', async () => {
      await open([
        running({
          setups: [
            { name: 'current' },
            { name: 'with-ontology', rounds: [{ state: 'retried', reason: 'sandbox', excluded: 14, remaining: 11 }] },
          ],
        }),
      ]);
      expectOnlyHistory(1);
      expect(bar('with-ontology')?.closest('li')?.textContent).toContain('11 still excluded after retry');
      expect(bar('current')?.closest('li')?.textContent).not.toContain('11 still excluded');
    });

    it('describes trial identity access independently from source grants and blocks after a visibility failure', async () => {
      await open(
        [
          history({
            access: { scope: 'domain', state: 'domain_not_visible' },
            status: 'failed',
            stopped: { reason: 'failed', jobId: '987' },
          }),
        ],
        { study: { ...locked, arms_plan: { ...locked.arms_plan, ontology_domain: 'North Retail' } } }
      );
      expect(find('data-testid', 'trial-access')?.textContent).toContain('could not see “North Retail”');
      expect(find('data-testid', 'measurement-stopped')).toBeTruthy();
      expectOnlyHistory(1);
    });

    it('distinguishes a submitted request from a verified run and a stopped job without guessing any progress', async () => {
      await open([
        history({ status: 'pending', runId: null }),
        running(),
        history({ status: 'failed', stopped: { jobId: '241', reason: 'timeout' } }),
      ]);
      expect(find('data-testid', 'measurement-submitted')).toBeDefined();
      expect(find('data-testid', 'measurement-job')).toBeUndefined();
      expect(bar('current')).toBeUndefined();
      await advance(20_000);
      expect(find('data-testid', 'measurement-progress')).toBeDefined();
      await advance(30_000);
      expect(find('data-testid', 'measurement-stopped')?.textContent).toContain('timed out');
      expect(find('data-testid', 'stopped-job')?.getAttribute('href')).toBe(
        'https://workspace.invalid/jobs/241/runs/42'
      );
      expect(bar('current')).toBeUndefined();
      await advance(120_000);
      expectOnlyHistory(3);
    });

    it('polls faster at scoring and finish, then waits for the matching readout after success', async () => {
      const pair = results('job-42', 'job-42-with-ontology');
      pair.runs[1].comparison = 'job-42';
      await open([
        running(),
        running({ phase: 'scoring' }),
        running({ phase: 'finishing' }),
        history({ status: 'succeeded' }),
        Response.json(empty),
        Response.json(results('job-42')),
        Response.json(pair),
      ]);
      await advance(20_000);
      expect(find('aria-current', 'step')?.textContent).toMatch(/scor/i);
      await advance(14_999);
      expectOnlyHistory(2);
      await advance(1);
      expect(find('aria-current', 'step')?.textContent).toMatch(/finish/i);
      await advance(4_999);
      expectOnlyHistory(3);
      await advance(1);
      expect(reads()).toEqual([historyGet, historyGet, historyGet, historyGet, readoutGet]);
      expect(waiting).toHaveBeenLastCalledWith(true);
      expect(view).not.toHaveBeenCalled();
      await advance(20_000);
      expect(view).not.toHaveBeenCalled();
      expect(waiting).toHaveBeenLastCalledWith(true);
      expect(dom.container.textContent).toContain('Some setup results are still missing');
      await advance(30_000);
      expect(view.mock.lastCall?.[0]).toMatchObject({
        guided: true,
        focusRun: 'job-42',
        loadState: { kind: 'partial' },
      });
      expect(waiting).toHaveBeenLastCalledWith(false);
      await advance(60_000);
      expect(reads()).toEqual([historyGet, historyGet, historyGet, historyGet, readoutGet, readoutGet, readoutGet]);
    });

    it('pauses while hidden, rechecks on return and lets Refresh recover missing or mismatched details', async () => {
      await open([history(), running({ cases: 13 }), running()], { waitingForRun: 'job-42' });
      const visibility = (hidden: boolean) => {
        Object.assign(dom.document, { hidden });
        dom.document.dispatchEvent(new Event('visibilitychange'));
      };
      expect(dom.container.textContent).toContain('Run 42');
      expect(find('role', 'progressbar')).toBeUndefined();
      visibility(true);
      await advance(twoHours + 1);
      expectOnlyHistory(1);
      visibility(false);
      await advance();
      expectOnlyHistory(2);
      expect(dom.container.textContent).not.toContain('planned trials');
      expect(find('data-testid', 'measurement-job')).toBeUndefined();
      // The test DOM has no bubbling. Deliver the button click to React's delegated listener.
      const target = find('data-testid', 'measurement-refresh');
      expect(target).toBeDefined();
      act(() => {
        dom.container.dispatchEvent(
          Object.defineProperty(new Event('click', { bubbles: true }), 'target', { value: target })
        );
      });
      await advance();
      expectOnlyHistory(3);
      expect(dom.container.textContent).toContain('140 planned trials');
    });

    it('blocks readout when watchLatest gets a 403 before it can identify a run', async () => {
      await open([new Response(null, { status: 403 })]);
      await advance(120_000);
      expectOnlyHistory(1);
      expect(find('role', 'status')?.textContent).toMatch(/access|admin/i);
    });

    it.each([
      ['a 403', new Response(null, { status: 403 }), /access|admin/i],
      ['a missing record', history({}, { launches: [] }), /verify/i],
      ['a different active run', running({}, '420'), /another|different/i],
      ['a different finished run', history({ status: 'succeeded', runId: '420' }), /another|different/i],
      ['a stale lock', history({}, { studyLockDigest: 'c'.repeat(64) }), /verify/i],
      ['a failed run', history({ status: 'failed' }), /fail/i],
      ['a partial launch', history({ status: 'partial' }), /incomplete|part/i],
    ] as const)('watchLatest clears progress and blocks scores after %s', async (_, response, message) => {
      // Only history identifies this run. Passing waitingForRun would mask a lost target.
      await open([running(), response]);
      expect(find('data-testid', 'measurement-job')?.getAttribute('href')).toContain('/runs/42');
      expectOnlyHistory(1);
      await advance(20_000);
      expectOnlyHistory(2);
      expect(find('data-testid', 'measurement-progress')).toBeUndefined();
      expect(find('data-testid', 'measurement-job')).toBeUndefined();
      expect(find('role', 'status')?.textContent).toMatch(message);
      if (response.status === 403) {
        await advance(120_000);
        expectOnlyHistory(2);
      }
    });
  });
});
