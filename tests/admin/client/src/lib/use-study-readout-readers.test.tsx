import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StudyArmsPlan, StudyObservedSetup, StudyReadoutRun, StudySpecRevision } from '@app/shared/study-types';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { StudyReadoutView } from '@/components/studio/StudyReadoutView';
import {
  measurementSummary,
  ontologyUsage,
  parseStudyReadoutResponse,
  setupComparisons,
  studyResultsV1,
  useStudyReadout,
} from '@/lib/use-study-readout';
import { installTestDom, mountReact } from './test-dom';

const report = vi.hoisted(() => vi.fn<(click: () => void) => void>());
vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: 'div',
  AlertDescription: 'div',
  AlertTitle: 'div',
  Badge: 'span',
  Card: 'div',
  CardContent: 'div',
  CardDescription: 'div',
  CardHeader: 'div',
  CardTitle: 'div',
  Table: 'table',
  TableBody: 'tbody',
  TableCell: 'td',
  TableHead: 'th',
  TableHeader: 'thead',
  TableRow: 'tr',
  Button(props: { 'data-testid': string; onClick: () => void }) {
    if (props['data-testid'] === 'download-study-report') report(props.onClick);
    return <button data-testid={props['data-testid']} />;
  },
}));

const pair = 'e'.repeat(64);
const arm = { name: 'modeled-data', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS, reader_pair: pair };
const plan: StudyArmsPlan = {
  job_key: 'cap_harbor_codex',
  current_model: 'openai/test_cat.cap_gateway.coding_astra',
  reasoning_effort: 'high',
  attempts: 2,
  n_concurrent: 2,
  shipped_components: 'none',
  arms: [arm],
};
const study = {
  study_id: 'data',
  revision_num: 7,
  status: 'completed',
  arms_plan: plan,
  study_lock_digest: 'a'.repeat(64),
  value_card_digest: 'b'.repeat(64),
  metrics: [{ name: 'checks', kind: 'side', direction: 'higher_is_better', range: [0, 1], unit: null }],
} as StudySpecRevision;
const setup: StudyObservedSetup = {
  readerPairRevision: 7,
  ontologyReadOnly: true,
  trials: 4,
  harness: 'codex',
  harnessVersion: '1.2.3',
  modelService: 'test_cat.cap_gateway.coding_astra',
  gatewayVerifiedTrials: 0,
  destinationModels: [],
  policyDigestPrefix: '1'.repeat(12),
  skills: [],
  mcpServers: ['system-ai-genie_one_mcp'],
  mcpUsage: { knownTrials: 4, usedTrials: 0, services: [] },
};
const current = {
  runId: 'job-10',
  comparison: 'job-10',
  verdict: 'incomplete',
  costUsd: null,
  observedSetup: { ...setup, noPriorBaseline: true as const },
};
const metric = {
  name: 'checks',
  baselineMean: 0.5,
  candidateMean: 0.75,
  delta: 0.25,
  low: -0.1,
  high: 0.6,
  tasks: 2,
  baselineTrials: 4,
  candidateTrials: 4,
};
const candidate = {
  runId: 'job-10-modeled-data',
  comparison: current.runId,
  verdict: 'inconclusive',
  costUsd: 1,
  observedSetup: setup,
  comparisonMetrics: [metric],
  evidence: {
    revision: 7,
    arm: arm.name,
    runtimeDigest: 'c'.repeat(64),
    suiteDigest: 'd'.repeat(64),
    passRate: 0.75,
    baselineRate: 0.5,
    delta: 0.25,
    low: -0.1,
    high: 0.6,
    tasks: ['a', 'b'].map((name) => ({ name, checksum: name.repeat(64), metrics: ['checks'] })),
  },
};
const payload = (runs: unknown[]) => ({ state: 'partial', studyId: study.study_id, runs });
const state = (runs: StudyReadoutRun[]) => ({ kind: 'partial' as const, runs });
const display = (runs: StudyReadoutRun[], spec = study, guided = true) =>
  renderToStaticMarkup(<StudyReadoutView study={spec} guided={guided} loadState={state(runs)} />);

function downloadReport() {
  const createObjectURL = vi.fn<(blob: Blob) => string>().mockReturnValue('blob:report');
  vi.stubGlobal('document', { createElement: () => ({ click: vi.fn() }) });
  vi.stubGlobal('window', { setTimeout: (fn: () => void) => fn() });
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
  report.mock.calls[0][0]();
  return createObjectURL.mock.calls[0][0].text();
}

afterEach(() => {
  report.mockClear();
  vi.unstubAllGlobals();
});

describe('verified data comparison readout', () => {
  it('keeps the first current run, paired scores and actual tool coverage separate in both views and downloads', async () => {
    const candidateSetup = {
      ...setup,
      study_reader_id: '8'.repeat(64),
      study_reader_pair: pair,
      readerId: 'private-identity',
      mcpUsage: {
        knownTrials: 2,
        usedTrials: 1,
        services: [{ name: 'system_ai_genie_one_mcp', trials: 1, tools: [{ name: 'ontology_search', trials: 1 }] }],
      },
    };
    const runs = [current, { ...candidate, observedSetup: candidateSetup }];
    const parsed = parseStudyReadoutResponse(payload(runs), study.study_id);
    if (parsed.state !== 'partial') throw new Error('Expected paired reader evidence');
    const json = studyResultsV1(study, state(runs));
    expect(json).toEqual(studyResultsV1(study, state(parsed.runs)));
    expect(json).toMatchObject({
      runs: [
        { dataSetup: 'Current data', evidence: null, observedSetup: { readerPairRevision: 7, noPriorBaseline: true } },
        { dataSetup: 'Modeled data', evidence: { baselineRate: 0.5, delta: 0.25 }, comparisonMetrics: [metric] },
      ],
    });
    expect(setupComparisons(study, parsed.runs)[0].mcp).toBeUndefined();
    const html = display(runs);
    const detail = display(runs, study, false);
    const text = await downloadReport();
    expect(text).toContain('The rates come from the matched comparison.');
    expect(text).toContain('The current run has an incomplete standalone verdict because it has no prior baseline.');
    expect(text).not.toContain('No verified score available.');
    for (const value of [html, detail, text]) {
      expect(value).toContain('Current data');
      expect(value).toContain('Modeled data');
      expect(value).toContain('distinct data readers');
      expect(value).toContain('same three read-only Unity Ontology tools');
      expect(value).toContain('Unity Ontology calls recorded in 0 of 4 trials with tool records');
      expect(value).toContain('Unity Ontology calls recorded in 1 of 2 trials with tool records');
      expect(value).toContain('No Unity Ontology search or asset lookup was recorded');
      expect(value).toContain('Unity Ontology search or asset lookup was recorded. Tool records cover 2 of 4');
    }
    for (const value of [html, text]) {
      expect(value).toContain('50.0% with the current data reader and 75.0% with the modeled data reader');
      expect(value).toContain('inconclusive');
    }
    for (const value of [html, detail, text, JSON.stringify(parsed), JSON.stringify(json)]) {
      expect(value).not.toMatch(
        /configured but unused|Current · control|Candidate MCP use|mcpInterpretation|study_reader|private-identity/
      );
      expect(value).not.toContain(pair);
      expect(value).not.toContain('8'.repeat(64));
    }
  });

  it('keeps a missing score explicit when the first current run has no verified comparison', async () => {
    display([current, { ...candidate, verdict: 'incomplete', evidence: undefined, comparisonMetrics: undefined }]);
    const text = await downloadReport();
    expect(text).toContain('No verified score available.');
    expect(text).not.toContain('The rates come from the matched comparison.');
  });

  it('distinguishes domain discovery, partial and absent telemetry on either side', () => {
    expect(ontologyUsage({ ...setup, mcpUsage: null })).toContain('calls unknown');
    const usage = {
      knownTrials: 2,
      usedTrials: 1,
      services: [{ name: STUDIO_MCP_SERVER, trials: 1, tools: [{ name: 'ontology_list_domains', trials: 1 }] }],
    };
    expect(ontologyUsage({ ...setup, mcpUsage: usage })).toContain(
      'Domain discovery was recorded. Search and asset lookup remain unverified'
    );
    expect(ontologyUsage({ ...setup, mcpUsage: { ...usage, knownTrials: 4 } })).toContain(
      'No Unity Ontology search or asset lookup'
    );
    expect(measurementSummary(study, [current, candidate])).not.toMatch(/unused|tool|access helped/);
  });

  it('binds a scored current run to the same suite and preserves uncertainty for a tie', () => {
    const evidence = { ...candidate.evidence, arm: 'current', baselineRate: null, delta: null, low: null, high: null };
    const measured = { ...current, observedSetup: setup, verdict: 'measured', evidence };
    const tied = { ...candidate, evidence: { ...candidate.evidence, baselineRate: 0.75, delta: 0, low: 0, high: 0 } };
    expect(measurementSummary(study, [measured, tied])).toContain(
      'The pass rates tied. The comparison is inconclusive.'
    );
    expect(display([measured, tied])).not.toContain('configured but unused');
    for (const change of [{ passRate: 0.5 }, { revision: 6 }, { suiteDigest: '9'.repeat(64) }]) {
      expect(studyResultsV1(study, state([{ ...measured, evidence: { ...evidence, ...change } }, tied]))).toBeNull();
    }
  });

  it('withholds every score, verdict and download if the reader evidence is incomplete, mixed or stale', () => {
    const invalid: StudyReadoutRun[][] = [
      [candidate],
      [current, candidate, candidate],
      [{ ...current, observedSetup: { ...current.observedSetup, readerPairRevision: 6 } }, candidate],
      [
        {
          ...current,
          observedSetup: {
            ...current.observedSetup,
            readerPairRevision: undefined,
            ontologyReadOnly: undefined,
            mcpServers: [],
          },
        },
        candidate,
      ],
      [current, { ...candidate, observedSetup: undefined }],
      [current, { ...candidate, runId: 'job-10-different' }],
      [current, { ...candidate, comparison: 'job-11' }],
      [current, { ...candidate, evidence: { ...candidate.evidence, revision: 8 } }],
      [current, { ...candidate, evidence: { ...candidate.evidence, baselineRate: null } }],
      ...[
        { readerPairRevision: undefined },
        { readerPairRevision: 6 },
        { modelService: 'other' },
        { harness: 'claude-code' },
        { harnessVersion: '1.2.4' },
        { policyDigestPrefix: '2'.repeat(12) },
        { skills: ['extra'] },
        { mcpServers: ['other'] },
        { ontologyReadOnly: undefined },
        { sdkPackage: 'tool==1.0' },
      ].map((change) => [current, { ...candidate, observedSetup: { ...setup, ...change } }]),
    ];
    for (const runs of invalid) {
      expect(studyResultsV1(study, state(runs))).toBeNull();
      expect(measurementSummary(study, runs)).not.toContain('%');
      expect(setupComparisons(study, runs).some((g) => !!g.paired)).toBe(false);
      expect(display(runs)).not.toMatch(/75.0%|download-study|inconclusive|verified score|paired-rates/);
    }
    const bad = { ...candidate, observedSetup: { ...setup, readerPairRevision: '7' } };
    expect(parseStudyReadoutResponse(payload([current, bad]), study.study_id).state).toBe('query_failed');
  });

  it('requires the sealed reader plan and preserves the legacy tool comparison', () => {
    const legacy = { ...plan, arms: [{ name: arm.name, mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS }] };
    for (const arms_plan of [
      null,
      legacy,
      { ...plan, arms: [{ ...arm, reader_pair: '' }] },
      { ...plan, reasoning_effort: undefined },
      { ...plan, arms: [{ ...arm, kind: 'harness' as const }] },
      { ...plan, n_concurrent: undefined },
    ]) {
      const spec = { ...study, arms_plan };
      expect(studyResultsV1(spec, state([current, candidate]))).toBeNull();
      expect(display([current, candidate], spec)).not.toContain('75.0%');
    }
    const runs = [
      {
        ...current,
        observedSetup: {
          ...current.observedSetup,
          readerPairRevision: undefined,
          ontologyReadOnly: undefined,
          mcpServers: [],
        },
      },
      { ...candidate, observedSetup: { ...setup, readerPairRevision: undefined } },
    ];
    expect(measurementSummary({ ...study, arms_plan: legacy }, runs)).toContain(
      'Unity Ontology was configured but unused'
    );
    expect(studyResultsV1(study, state(runs))).toBeNull();
  });

  it('blocks an old revision on the unscored current run in the hook', async () => {
    const dom = installTestDom();
    const bad = { ...current, observedSetup: { ...current.observedSetup, readerPairRevision: 6 } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(payload([bad, candidate]))));
    function Probe() {
      const { loadState } = useStudyReadout(study.study_id, 7, true, undefined, undefined, plan);
      return <pre>{JSON.stringify(loadState)}</pre>;
    }
    const mounted = mountReact(<Probe />, dom.container);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(dom.container.textContent).toContain('query_failed');
      expect(dom.container.textContent).not.toContain('passRate');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
