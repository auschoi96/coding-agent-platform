// @vitest-environment node
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { studyResultsResponseV1 } from '@app/shared/study-results';
import { installTestDom, mountReact } from '../lib/test-dom';
import {
  COST_UNAVAILABLE_LABEL,
  formatReadoutRunCost,
  mapReadoutResponseToLoadState,
  measurementSummary,
  parseStudyReadoutResponse,
  studyResultsV1,
  summarizePartialReadoutCosts,
  useStudyReadout,
} from '@/lib/use-study-readout';
import type { StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import type {
  StudyObservedSetup,
  StudyReadoutResponse,
  StudyReadoutRun,
  StudySpecRevision,
} from '@app/shared/study-types';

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

describe('optional observed setup in the readout and JSON v1', () => {
  const study = {
    study_id: 's1',
    revision_num: 1,
    status: 'completed',
    study_lock_digest: 'a'.repeat(64),
    value_card_digest: 'b'.repeat(64),
  } as StudySpecRevision;
  const run = {
    runId: 'job-new',
    comparison: 'job',
    verdict: 'safe',
    costUsd: 0,
    evidence: {
      revision: 1,
      suiteDigest: 'c'.repeat(64),
      arm: 'new',
      passRate: 0.75,
      baselineRate: 0.5,
      delta: 0.25,
      low: null,
      high: null,
      tasks: [],
    },
  };
  const tool = { name: 'ask_question', trials: 2 };
  const service = { name: 'system.ai.genie_one_mcp', trials: 2, tools: [tool, { name: 'follow-up', trials: 1 }] };
  const usage = {
    knownTrials: 3,
    usedTrials: 2,
    services: [service, { name: 'lookup', trials: 1, tools: [{ name: 'read', trials: 1 }] }],
  };
  const setup: StudyObservedSetup = {
    trials: 4,
    harness: 'claude-code',
    harnessVersion: '2.1.0',
    modelService: 'catalog.gateway.coding_sonnet_eval',
    destinationModels: ['model-1', 'model-2'],
    gatewayVerifiedTrials: 1,
    policyDigestPrefix: 'ab1234567890',
    skills: ['review_changes'],
    mcpServers: [service.name, 'lookup'],
    mcpUsage: usage,
  };
  function parse(...runs: unknown[]) {
    const result = parseStudyReadoutResponse({ state: 'partial', studyId: 's1', runs }, 's1');
    if (result.state !== 'partial') throw new Error('Expected the scores to remain available');
    return result.runs;
  }
  function download(...runs: StudyReadoutRun[]) {
    const result = studyResultsV1(study, { kind: 'partial', runs });
    expect(result?.version).toBe(1);
    return result!.runs;
  }

  const isolated = { ...setup, skills: [], mcpServers: [], mcpUsage: null };
  const sdkPackage = 'example-sdk==1.2.3';
  const runtimeImageDigest = 'sha256:' + 'c'.repeat(64);
  const sdk = { ...isolated, sdkPackage, runtimeImageDigest };
  const control = { ...isolated, absentSdkPackage: sdkPackage };
  const ontology = { ...isolated, ontologyReadOnly: true as const, mcpServers: [service.name] };
  const current = { ...run, runId: run.comparison, evidence: undefined };

  const base = { ...current, verdict: 'incomplete', observedSetup: { ...isolated, noPriorBaseline: true as const } };
  const unused = { ...ontology, mcpUsage: { knownTrials: 4, usedTrials: 0, services: [] } };
  const candidate = { ...run, observedSetup: unused };

  it('shares the guided summary and exact Step 10 download with the results API', () => {
    const readout = {
      studyId: study.study_id,
      state: 'partial' as const,
      runs: [
        base,
        { ...candidate, observedSetup: { ...unused, endpoint: 'private URL' }, prompt: 'private text' },
        { runId: 'job-older', comparison: 'job-older', costUsd: null, verdict: 'broken', evidence: run.evidence },
      ],
    };
    const api = studyResultsResponseV1(study, readout);
    const state = mapReadoutResponseToLoadState(parseStudyReadoutResponse(readout, study.study_id));
    if (state.kind !== 'partial') throw new Error('Expected a browser readout.');
    expect(api.state).toBe('ready');
    expect(JSON.stringify(api.results)).toBe(JSON.stringify(studyResultsV1(study, state)));
    expect(api.summary).toBe(measurementSummary(study, state.runs));
    expect(api.summary).toContain('Unity Ontology was configured but unused');
    expect(api.results?.runs[2]).toMatchObject({ verdict: 'broken', evidence: null, costUsd: null });
    expect(JSON.stringify(api)).not.toContain('private');
  });

  it('checks the configured service and tool scope independently of total MCP traffic', () => {
    function interpret(observedSetup: StudyObservedSetup) {
      const runs = parse(base, { ...run, observedSetup });
      const [control, result] = download(...runs);
      expect(control).not.toHaveProperty('mcpInterpretation');
      return result.mcpInterpretation;
    }
    const other = { name: 'other', trials: 2, tools: [{ name: 'ontology_search', trials: 2 }] };
    const traffic = { ...usage, knownTrials: 4, services: [service, other] };
    const generic = { ...isolated, mcpServers: ['lookup'], mcpUsage: traffic };
    const result = interpret(generic);
    expect(result?.status).toBe('unused');
    expect(result?.summary).toContain('lookup');
    expect(interpret({ ...generic, mcpServers: ['other'] })?.status).toBe('called');
    expect(interpret({ ...ontology, mcpUsage: traffic })?.status).toBe('unused');
    expect(interpret({ ...generic, mcpServers: ['system-ai-genie_one_mcp'] })?.status).toBe('called');
    for (const name of ['ontology_get_asset_info', 'ontology_search']) {
      const tools = [
        { name, trials: 2 },
        { name: 'ontology_list_domains', trials: 2 },
      ];
      const calls = { ...service, name: 'system_ai_genie_one_mcp', tools };
      const result = interpret({ ...ontology, mcpUsage: { ...usage, services: [calls] } });
      expect(result?.status).toBe('called');
      expect(result?.guidance).toContain('3 of 4');
      expect(result?.guidance).toContain('does not confirm a successful answer');
    }
  });

  it('keeps missing or partial records unverified even with zero calls observed', () => {
    for (const mcpUsage of [null, { ...unused.mcpUsage, knownTrials: 3 }]) {
      const runs = [base, { ...candidate, observedSetup: { ...unused, mcpUsage } }];
      const summary = measurementSummary(study, runs);
      expect(summary).toContain('use of Unity Ontology is unverified');
      expect(summary).not.toMatch(/unused|0 of 4/);
      expect(download(...runs)[1].mcpInterpretation?.status).toBe('unverified');
    }
  });

  it('withholds the interpretation outside a single matched, isolated candidate', () => {
    const generic = { ...unused, ontologyReadOnly: undefined };
    const cases: StudyReadoutRun[][] = [
      [base],
      [candidate],
      [base, candidate, { ...candidate, runId: 'job-other' }],
      [base, { ...candidate, runId: 'job-wrong' }],
      [base, { ...candidate, comparison: 'another' }],
      [base, { ...candidate, verdict: 'broken' }],
      [base, { ...candidate, verdict: 'incomplete' }],
      [base, { ...candidate, evidence: { ...run.evidence, baselineRate: null } }],
      [base, { ...candidate, observedSetup: { ...generic, mcpServers: ['one', 'two'] } }],
      [base, { ...candidate, observedSetup: { ...generic, skills: ['extra'] } }],
      [base, { ...candidate, observedSetup: { ...generic, mcpServers: null } }],
      [base, { ...candidate, observedSetup: { ...unused, mcpUsage: { ...usage, knownTrials: 5 } } }],
      [{ ...base, observedSetup: isolated }, candidate],
      [{ ...base, observedSetup: { ...base.observedSetup, mcpServers: ['other'] } }, candidate],
      [{ ...base, observedSetup: { ...base.observedSetup, harness: 'codex' } }, candidate],
      [
        base,
        {
          ...candidate,
          evidence: undefined,
          verdict: 'incomplete',
          observedSetup: { ...unused, startupFailure: 'sandbox' },
        },
      ],
    ];
    for (const runs of cases) {
      expect(download(...runs).some((r) => r.mcpInterpretation)).toBe(false);
      expect(measurementSummary(study, runs)).not.toMatch(/configured but unused|use of Unity Ontology/);
    }
    const plan = { job_key: 'cap_harbor_regression' as const, attempts: 4, arms: [] };
    for (const arms_plan of [
      { ...plan, baseline_only: true as const },
      { ...plan, report_pair: { reference: 'first', candidate: 'new' } },
    ]) {
      const spec = { ...study, arms_plan };
      const runs = [base, candidate];
      expect(studyResultsV1(spec, { kind: 'partial', runs })?.runs[1].mcpInterpretation).toBeUndefined();
      expect(measurementSummary(spec, runs)).not.toContain('configured but unused');
    }
  });

  it('projects isolated pins for the correct side without passing through image names or raw tool scopes', () => {
    for (const [side, observedSetup] of [
      [current, control],
      [run, sdk],
      [run, ontology],
    ] as const) {
      const input = {
        ...side,
        observedSetup: { ...observedSetup, runtimeImage: 'private.cap_images.build', mcpTools: 'private' },
      };
      expect(parse(input)[0].observedSetup).toStrictEqual(observedSetup);
      expect(download(input)[0].observedSetup).toStrictEqual(observedSetup);
    }
  });

  it('withholds invalid pins on ingress and direct download without dropping verified scores', () => {
    for (const observedSetup of [
      control,
      { ...isolated, sdkPackage },
      { ...isolated, runtimeImageDigest },
      { ...sdk, absentSdkPackage: sdkPackage },
      { ...sdk, sdkPackage: 'secret-value==1.0' },
      { ...sdk, sdkPackage: 'example-sdk>=1.0' },
      { ...sdk, runtimeImageDigest: 'private.cap_images.build@' + runtimeImageDigest },
      { ...sdk, runtimeImageDigest: runtimeImageDigest.toUpperCase() },
      { ...sdk, runtimeImageDigest: runtimeImageDigest.slice(1) },
      { ...sdk, ontologyReadOnly: true },
      { ...ontology, ontologyReadOnly: 'true' },
      { ...ontology, mcpServers: ['other'] },
      { ...ontology, mcpServers: [service.name, 'other'] },
    ]) {
      const input = { ...run, observedSetup };
      expect(parse(input)).toStrictEqual([run]);
      expect(download(input as StudyReadoutRun)).toStrictEqual(download(run));
    }
    for (const observedSetup of [sdk, ontology, { ...control, absentSdkPackage: 'api-key==1.2' }]) {
      expect(parse({ ...current, observedSetup })).toStrictEqual([current]);
    }
  });

  it('retains raw names and overlapping distinct trial counts, stripping unknown fields at every level', () => {
    const enriched = {
      ...run,
      observedSetup: {
        ...setup,
        endpoint: 'https://private.invalid',
        mcpUsage: {
          ...usage,
          headers: 'private',
          services: [
            { ...service, command: 'private', tools: [{ ...tool, args: { query: 'private' } }, service.tools[1]] },
            usage.services[1],
          ],
        },
      },
    };
    const rows = parse(enriched);
    expect(rows[0].observedSetup).toStrictEqual(setup);
    // Even a caller that bypasses the hook cannot export arbitrary telemetry.
    for (const output of [download(...rows), download(enriched)]) {
      expect(output[0].observedSetup).toStrictEqual(setup);
      expect(JSON.stringify(output)).not.toContain('private');
    }
  });

  it('leaves legacy rows unchanged and distinguishes unknown usage, recorded disuse and empty configuration', () => {
    const unknown = {
      ...setup,
      harnessVersion: null,
      modelService: null,
      skills: null,
      mcpServers: null,
      mcpUsage: null,
      destinationModels: [],
      gatewayVerifiedTrials: 0,
      policyDigestPrefix: null,
    };
    const unused = {
      ...unknown,
      skills: [],
      mcpServers: [],
      mcpUsage: { knownTrials: 1, usedTrials: 0, services: [] },
    };
    const rows = parse(
      run,
      { ...run, runId: 'job-b', observedSetup: unknown },
      { ...run, runId: 'job-c', observedSetup: unused }
    );
    expect(rows[0]).toStrictEqual(run);
    const output = download(...rows);
    expect(output[0]).not.toHaveProperty('observedSetup');
    expect(output[1].observedSetup).toStrictEqual(unknown);
    expect(output[2].observedSetup).toStrictEqual(unused);
  });

  it('drops malformed or sensitive setup per run while keeping valid gate evidence and sibling telemetry', () => {
    const other = { ...run, runId: 'job-other', observedSetup: setup };
    const invalid: unknown[] = [
      null,
      [],
      { trials: 4 },
      { ...setup, trials: 0 },
      { ...setup, trials: Number.MAX_SAFE_INTEGER + 1 },
      { ...setup, harness: 'sk-privateprivate' },
      { ...setup, harnessVersion: 'ghp_examplevalue' },
      { ...setup, modelService: 'https://private.invalid' },
      { ...setup, mcpServers: ['www.private.invalid'] },
      { ...setup, mcpServers: ['192.0.2.1'] },
      { ...setup, skills: ['review_github_pat_example'] },
      { ...setup, harness: 'a'.repeat(129) },
      { ...setup, policyDigestPrefix: 'a'.repeat(64) },
      { ...setup, skills: ['../private'] },
      { ...setup, mcpServers: ['name=private'] },
      { ...setup, destinationModels: ['key.internal'] },
      { ...setup, destinationModels: [] },
      { ...setup, gatewayVerifiedTrials: 0 },
      { ...setup, gatewayVerifiedTrials: 5 },
      { ...setup, skills: ['a', 'a'] },
      { ...setup, mcpServers: Array.from({ length: 65 }, (_, i) => 'svc' + i) },
      ...[
        { ...usage, knownTrials: 5 },
        { knownTrials: 0, usedTrials: 0, services: [] },
        { ...usage, usedTrials: 4 },
        { ...usage, usedTrials: -1 },
        { ...usage, services: [] },
        { ...usage, services: [service, service] },
        ...[
          { ...service, name: 'private.api_key' },
          { ...service, trials: 3 },
          { ...service, tools: [tool, tool] },
          { ...service, tools: [{ ...tool, name: 'read(query)' }] },
          { ...service, tools: [{ ...tool, trials: 1 }] },
          { ...service, tools: [{ ...tool, trials: 3 }] },
          { ...service, tools: [{ ...tool, trials: 1.5 }] },
        ].map((item) => ({ ...usage, services: [item] })),
      ].map((mcpUsage) => ({ ...setup, mcpUsage })),
    ];
    for (const observedSetup of invalid) {
      const raw = { ...run, observedSetup };
      expect(parse(raw, other)).toStrictEqual([run, other]);
      expect(download(raw as StudyReadoutRun)).toStrictEqual(download(run));
    }
  });

  it('does not repair invalid gates or turn incomplete runs into scored results', () => {
    const invalid = { ...run, observedSetup: setup, evidence: { ...run.evidence, passRate: '0.75' } };
    expect(parseStudyReadoutResponse({ state: 'partial', studyId: 's1', runs: [invalid] }, 's1').state).toBe(
      'query_failed'
    );
    const rows = parse({ ...run, verdict: 'incomplete', observedSetup: setup });
    expect(download(...rows)[0]).toMatchObject({ observedSetup: setup, evidence: null, originalReference: false });
    expect(studyResultsV1({ ...study, revision_num: 2 }, { kind: 'partial', runs: rows })).toBeNull();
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
