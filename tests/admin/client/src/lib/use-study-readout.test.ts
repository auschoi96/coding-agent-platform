// @vitest-environment node
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import {
  COST_UNAVAILABLE_LABEL,
  formatReadoutRunCost,
  mapReadoutResponseToLoadState,
  parseStudyReadoutResponse,
  summarizePartialReadoutCosts,
  useStudyReadout,
} from '@/lib/use-study-readout';
import type { StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import type { StudyReadoutResponse } from '@app/shared/study-types';

type DomNode = {
  textContent?: string | null;
  childNodes?: readonly object[];
  getAttribute?: (name: string) => string | null;
  [k: string]: unknown;
};

function findByTestId(root: object, id: string): DomNode | undefined {
  const node = root as DomNode;
  if (node.getAttribute?.('data-testid') === id) return node;
  for (const child of node.childNodes ?? []) {
    const hit = findByTestId(child, id);
    if (hit) return hit;
  }
  return undefined;
}

describe('use-study-readout pure helpers', () => {
  it('accepts verified candidate metrics and withheld results, rejecting malformed comparisons', () => {
    const evidence = {
      revision: 1,
      suiteDigest: 'b'.repeat(64),
      arm: 'new',
      passRate: 0.9,
      baselineRate: 0.7,
      delta: 0.2,
      low: 0.1,
      high: 0.3,
      tasks: [],
    };
    const metric = {
      name: 'accepted_orders',
      baselineMean: 0.85,
      candidateMean: 0.75,
      delta: -0.1,
      low: -0.24,
      high: 0.04,
      tasks: 4,
      baselineTrials: 16,
      candidateTrials: 19,
    };
    const parse = (comparisonMetrics: unknown, extra = {}) => {
      const run = {
        runId: 'job-new',
        comparison: 'job',
        verdict: 'safe',
        costUsd: null,
        evidence,
        comparisonMetrics,
        ...extra,
      };
      return parseStudyReadoutResponse({ state: 'partial', studyId: 's1', runs: [run] }, 's1');
    };
    expect(parse([metric])).toMatchObject({ state: 'partial', runs: [{ comparisonMetrics: [metric] }] });
    expect(parse([{ ...metric, tasks: 1, low: null, high: null }]).state).toBe('partial');
    expect(parse([]).state).toBe('partial');
    expect(parse([metric], { evidence: undefined }).state).toBe('query_failed');
    expect(parse([metric], { evidence: { ...evidence, arm: 'current' } }).state).toBe('query_failed');
    expect(parse([metric], { originalReference: true }).state).toBe('query_failed');
    expect(parse([metric, metric]).state).toBe('query_failed');
    expect(parse(null).state).toBe('query_failed');
    for (const invalid of [
      { name: ' ' },
      { baselineMean: Infinity },
      { baselineMean: 1.1, candidateMean: 1 },
      { candidateMean: '0.75' },
      { delta: 0.1 },
      { low: null },
      { high: -0.2 },
      { low: -1.2 },
      { tasks: 0 },
      { tasks: 1 },
      { baselineTrials: 1 },
      { candidateTrials: 5.5 },
    ]) {
      expect(parse([{ ...metric, ...invalid }]).state, JSON.stringify(invalid)).toBe('query_failed');
    }
  });

  it('refuses malformed direct comparison reports', () => {
    const run = { runId: 'run-new', comparison: 'run', verdict: 'safe', costUsd: null, pair: { delta: 1 } };
    expect(parseStudyReadoutResponse({ state: 'partial', studyId: 's1', runs: [run] }, 's1').state).toBe(
      'query_failed'
    );
  });

  it('rejects incomplete or malformed task identities in an enriched run', () => {
    const raw = {
      state: 'partial',
      studyId: 's1',
      runs: [
        {
          runId: 'job-1',
          comparison: 'job-1',
          verdict: 'better',
          costUsd: null,
          evidence: {
            revision: 1,
            suiteDigest: 'b'.repeat(64),
            arm: 'new',
            passRate: 0.9,
            baselineRate: 0.7,
            delta: 0.2,
            low: 0.1,
            high: 0.3,
            tasks: [{ name: 'one', checksum: '', metrics: [] }],
          },
        },
      ],
    };
    expect(parseStudyReadoutResponse(raw, 's1').state).toBe('query_failed');
    raw.runs[0].evidence.tasks[0].checksum = 'a'.repeat(64);
    expect(parseStudyReadoutResponse(raw, 's1').state).toBe('partial');
  });
  it('parses all 4 valid StudyReadoutResponse states distinctly', () => {
    expect(
      parseStudyReadoutResponse({ state: 'unavailable', studyId: 's1', reason: 'Not connected yet' }, 's1')
    ).toEqual({ state: 'unavailable', studyId: 's1', reason: 'Not connected yet' });

    expect(parseStudyReadoutResponse({ state: 'confirmed_empty', studyId: 's1' }, 's1')).toEqual({
      state: 'confirmed_empty',
      studyId: 's1',
    });

    expect(
      parseStudyReadoutResponse(
        {
          state: 'partial',
          studyId: 's1',
          runs: [
            { runId: 'run-1', comparison: 'candidate vs current', verdict: 'better', costUsd: 1.25 },
            { runId: 'run-2', comparison: 'candidate-2 vs current', verdict: 'inconclusive', costUsd: null },
          ],
        },
        's1'
      )
    ).toMatchObject({ state: 'partial', studyId: 's1' });

    expect(
      parseStudyReadoutResponse({ state: 'query_failed', studyId: 's1', reason: 'SQL warehouse timeout' }, 's1')
    ).toEqual({ state: 'query_failed', studyId: 's1', reason: 'SQL warehouse timeout' });
  });

  it('maps malformed payloads and studyId mismatches to query_failed, NEVER confirmed_empty', () => {
    expect(parseStudyReadoutResponse(null, 's1').state).toBe('query_failed');
    expect(parseStudyReadoutResponse({ state: 'confirmed_empty', studyId: 'other-study' }, 's1').state).toBe(
      'query_failed'
    );
    expect(parseStudyReadoutResponse({ state: 'bogus', studyId: 's1' }, 's1').state).toBe('query_failed');
    expect(parseStudyReadoutResponse({ state: 'partial', studyId: 's1', runs: [{ runId: 123 }] }, 's1').state).toBe(
      'query_failed'
    );
  });

  it('maps StudyReadoutResponse to distinct StudyReadoutLoadState variants', () => {
    expect(mapReadoutResponseToLoadState({ state: 'unavailable', studyId: 's1', reason: 'Offline' })).toEqual({
      kind: 'unavailable',
      reason: 'Offline',
    });
    expect(mapReadoutResponseToLoadState({ state: 'confirmed_empty', studyId: 's1' })).toEqual({
      kind: 'confirmed_empty',
    });
    expect(
      mapReadoutResponseToLoadState({
        state: 'partial',
        studyId: 's1',
        runs: [{ runId: 'r1', comparison: 'c vs u', verdict: 'safe', costUsd: null }],
      })
    ).toEqual({
      kind: 'partial',
      runs: [{ runId: 'r1', comparison: 'c vs u', verdict: 'safe', costUsd: null }],
    });
    expect(mapReadoutResponseToLoadState({ state: 'query_failed', studyId: 's1', reason: 'SQL error' })).toEqual({
      kind: 'query_failed',
      error: 'SQL error',
    });
  });

  it('renders null/suppressed estimated list cost as "Cost unavailable or suppressed", NEVER $0', () => {
    expect(formatReadoutRunCost(null)).toEqual({ label: COST_UNAVAILABLE_LABEL, isUnknown: true });
    expect(formatReadoutRunCost(Number.NaN)).toEqual({ label: COST_UNAVAILABLE_LABEL, isUnknown: true });
    expect(formatReadoutRunCost(1.5)).toEqual({ label: '$1.50', isUnknown: false });

    const mixed = summarizePartialReadoutCosts([
      { runId: 'r1', comparison: 'a', verdict: 'safe', costUsd: 1.5 },
      { runId: 'r2', comparison: 'b', verdict: 'safe', costUsd: null },
    ]);
    expect(mixed.unknownCount).toBe(1);
    expect(mixed.displayLabel).toBe('$1.50 (+ 1 unavailable or suppressed)');

    const allUnknown = summarizePartialReadoutCosts([{ runId: 'r2', comparison: 'b', verdict: 'safe', costUsd: null }]);
    expect(allUnknown.displayLabel).toBe(COST_UNAVAILABLE_LABEL);
    expect(allUnknown.displayLabel).not.toContain('$0');
  });
});

describe('useStudyReadout hook', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetches GET /api/cc/studies/:id/readout, maps HTTP 503 to query_failed (never confirmed_empty), and aborts on unmount', async () => {
    function Probe({ studyId, revisionNum }: { studyId: string; revisionNum: number }) {
      const { loadState, refresh } = useStudyReadout(studyId, revisionNum, true);
      return React.createElement(
        'div',
        null,
        React.createElement('pre', { 'data-testid': 'probe-state' }, JSON.stringify(loadState)),
        React.createElement('button', { type: 'button', 'data-testid': 'probe-refresh', onClick: refresh }, 'Refresh')
      );
    }

    const signals: AbortSignal[] = [];
    let callNum = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        callNum += 1;
        if (init?.signal) signals.push(init.signal);
        if (callNum === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'SQL warehouse unavailable', nextAction: 'Retry later.' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        const okResp: StudyReadoutResponse = { state: 'confirmed_empty', studyId: 'study-1' };
        return Promise.resolve(
          new Response(JSON.stringify(okResp), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      })
    );

    const container = dom.document.createElement('div');
    const mounted = mountReact(React.createElement(Probe, { studyId: 'study-1', revisionNum: 1 }), container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const readState = (): StudyReadoutLoadState =>
      JSON.parse(findByTestId(container, 'probe-state')?.textContent ?? '{}') as StudyReadoutLoadState;

    // HTTP 503 -> query_failed, NEVER confirmed_empty
    expect(readState()).toEqual({
      kind: 'query_failed',
      error: 'SQL warehouse unavailable',
      nextAction: 'Retry later.',
    });

    // Refresh succeeds -> confirmed_empty
    const btn = findByTestId(container, 'probe-refresh')!;
    const propsKey = Object.keys(btn).find((k) => k.startsWith('__reactProps$'))!;
    const onClick = (btn[propsKey] as { onClick?: () => void }).onClick;
    await act(async () => {
      onClick?.();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readState()).toEqual({ kind: 'confirmed_empty' });

    // Unmount aborts the active signal cleanly
    mounted.unmount();
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals[signals.length - 1].aborted).toBe(true);
  });

  it('keys readout cache by revisionNum so advancing to a new revision drops stale readout and refetches', async () => {
    function Harness() {
      const [rev, setRev] = React.useState(1);
      const { loadState } = useStudyReadout('study-rev', rev, true);
      return React.createElement(
        'div',
        null,
        React.createElement('pre', { 'data-testid': 'probe-state' }, JSON.stringify(loadState)),
        React.createElement('button', { type: 'button', 'data-testid': 'bump-rev', onClick: () => setRev(2) }, 'Bump')
      );
    }

    let fetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        fetchCount += 1;
        const resp: StudyReadoutResponse =
          fetchCount === 1
            ? {
                state: 'partial',
                studyId: 'study-rev',
                runs: [{ runId: 'rev1-run', comparison: 'c vs u', verdict: 'better', costUsd: 1.0 }],
              }
            : { state: 'confirmed_empty', studyId: 'study-rev' };
        return Promise.resolve(
          new Response(JSON.stringify(resp), { status: 200, headers: { 'Content-Type': 'application/json' } })
        );
      })
    );

    const container = dom.document.createElement('div');
    const mounted = mountReact(React.createElement(Harness), container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const readState = (): StudyReadoutLoadState =>
      JSON.parse(findByTestId(container, 'probe-state')?.textContent ?? '{}') as StudyReadoutLoadState;

    expect(readState()).toMatchObject({ kind: 'partial' });
    expect(fetchCount).toBe(1);

    // Bump revisionNum 1 -> 2: must NOT retain rev 1's partial readout; must refetch rev 2
    const bumpBtn = findByTestId(container, 'bump-rev')!;
    const propsKey = Object.keys(bumpBtn).find((k) => k.startsWith('__reactProps$'))!;
    const onClick = (bumpBtn[propsKey] as { onClick?: () => void }).onClick;
    await act(async () => {
      onClick?.();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchCount).toBe(2);
    expect(readState()).toEqual({ kind: 'confirmed_empty' });
    mounted.unmount();
  });
});
