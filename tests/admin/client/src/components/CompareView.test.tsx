import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { buildCompareModel, type CompareMeasurementInput, type EvalCompareTaskRow } from '@app/shared/evals-compare';
import type { ConfigVersionRow } from '@app/shared/evals-config-version';
import type { MeasurementListItem } from '@app/shared/evals-measurements';
import { installTestDom, mountReact } from '../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => <span {...props}>{children}</span>,
  Button: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => (
    <button {...props}>{children}</button>
  ),
  Table: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => (
    <table {...props}>{children}</table>
  ),
  TableHeader: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => (
    <thead {...props}>{children}</thead>
  ),
  TableBody: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => (
    <tbody {...props}>{children}</tbody>
  ),
  TableRow: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => <tr {...props}>{children}</tr>,
  TableHead: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => <th {...props}>{children}</th>,
  TableCell: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => <td {...props}>{children}</td>,
}));

import { CompareView, type CompareViewProps } from '@/components/CompareView';

function makeTaskRow(overrides: Partial<EvalCompareTaskRow> = {}): EvalCompareTaskRow {
  return {
    measurement_id: 'm1',
    run_id: 'r1-ref',
    suite: 'example-evaluation',
    suite_digest: 'a'.repeat(16),
    task_name: 'task-01',
    task_checksum: 'b'.repeat(16),
    is_reference: true,
    is_sandbox_void: false,
    is_withheld: false,
    is_quarantined: false,
    card_quarantined_tasks: null,
    score_status: 'verified',
    pass_count: 1,
    trial_count: 4,
    agent_p50_sec: 65,
    ...overrides,
  };
}

function makeMeasurement(overrides: Partial<CompareMeasurementInput> = {}): CompareMeasurementInput {
  return {
    measurementId: 'm1',
    suite: 'example-evaluation',
    suiteDigest: 'a'.repeat(16),
    latestGatedAt: '2026-12-10T20:00:00Z',
    isSandboxVoid: false,
    isWithheld: false,
    arms: [
      {
        runId: 'r1-ref',
        isReference: true,
        armLabel: 'current',
        isWithheld: false,
        isSandboxVoid: false,
        configFingerprint: 'fp-sonnet-base',
        configVersionName: 'Claude Code · claude-sonnet-5-5 · Dec 9',
        gatedPassAt1: 0.25,
        gatedBaselinePassAt1: null,
        gatedDelta: null,
        gatedTasks: 3,
        estListCostPerSuccess: 11.2,
      },
      {
        runId: 'r1-cand',
        isReference: false,
        armLabel: 'sonnet-example',
        isWithheld: false,
        isSandboxVoid: false,
        configFingerprint: 'fp-sonnet-skill',
        configVersionName: 'Claude Code · claude-sonnet-5-5 + example-skill · Dec 9',
        gatedPassAt1: 0.85,
        gatedBaselinePassAt1: 0.25,
        gatedDelta: 0.6,
        gatedTasks: 10,
        estListCostPerSuccess: 2.35,
      },
    ],
    ...overrides,
  };
}

describe('CompareView (Head C)', () => {
  it('C_M1 guard: renders CompareRefused when selected measurements have different suite digests', () => {
    const m1 = makeMeasurement({ measurementId: 'm1', suiteDigest: 'a'.repeat(16), suite: 'example-evaluation' });
    const m2 = makeMeasurement({ measurementId: 'm2', suiteDigest: 'a'.repeat(16), suite: 'example-evaluation' });
    const m3 = makeMeasurement({ measurementId: 'm3', suiteDigest: 'c'.repeat(16), suite: 'general-guardrail' });

    const model = buildCompareModel({ measurements: [m1, m2, m3], taskRows: [] });
    const html = renderToStaticMarkup(
      <CompareView
        model={model}
        measurementsById={new Map<string, MeasurementListItem>()}
        configByRunId={new Map<string, ConfigVersionRow>()}
        onBackToList={() => {}}
        onCompareMatching={() => {}}
        onOpenMeasurement={() => {}}
        onCopyLink={() => {}}
      />
    );

    expect(html).toContain('data-testid="compare-refused-view"');
    expect(html).toContain('These measurements can&#x27;t be compared');
    expect(html).toContain('Different task set');
    expect(html).toContain('Compare the 2 that match');
    expect(html).not.toContain('data-testid="compare-ready-view"');
  });

  it('C_M2 / C_M3 / C_M4 guards: renders gated lift note, Different runs without Verdict/Approve, automatic drift check, and withheld arm preserving agentP50Sec', () => {
    const m1 = makeMeasurement({ measurementId: 'm1' });
    const m2 = makeMeasurement({
      measurementId: 'm2',
      arms: [
        {
          runId: 'r2-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-sonnet-base', // Same baseline fingerprint -> automatic drift check!
          configVersionName: 'Claude Code · claude-sonnet-5-5 · Dec 9',
          gatedPassAt1: 0.25,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 3,
          estListCostPerSuccess: 13.6,
        },
        {
          runId: 'r2-cand',
          isReference: false,
          armLabel: 'opus-example',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-opus-skill',
          configVersionName: 'Claude Code · claude-opus-4-6 + example-skill · Dec 10',
          gatedPassAt1: 0.75,
          gatedBaselinePassAt1: 0.25,
          gatedDelta: 0.5,
          gatedTasks: 3,
          estListCostPerSuccess: null,
        },
      ],
    });
    const m3 = makeMeasurement({
      measurementId: 'm3',
      isWithheld: true,
      arms: [
        {
          runId: 'r3-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: true,
          isSandboxVoid: false,
          configFingerprint: 'fp-codex-base',
          configVersionName: 'Codex · gpt-5.4 · Dec 10',
          gatedPassAt1: null,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 3,
          estListCostPerSuccess: null,
        },
        {
          runId: 'r3-cand',
          isReference: false,
          armLabel: 'codex-example',
          isWithheld: true,
          isSandboxVoid: false,
          configFingerprint: 'fp-codex-skill',
          configVersionName: 'Codex · gpt-5.4 + example-skill · Dec 10',
          gatedPassAt1: null,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 3,
          estListCostPerSuccess: null,
        },
      ],
    });

    const taskRows: EvalCompareTaskRow[] = [
      // Shared tasks: task-01, task-02; Quarantined in m2: task-03
      makeTaskRow({
        measurement_id: 'm1',
        run_id: 'r1-ref',
        task_name: 'task-01',
        pass_count: 1,
        trial_count: 4,
        agent_p50_sec: 61,
      }),
      makeTaskRow({
        measurement_id: 'm1',
        run_id: 'r1-ref',
        task_name: 'task-02',
        pass_count: 0,
        trial_count: 4,
        agent_p50_sec: 61,
      }),
      makeTaskRow({
        measurement_id: 'm1',
        run_id: 'r1-ref',
        task_name: 'task-03',
        pass_count: 0,
        trial_count: 4,
        agent_p50_sec: 61,
      }),
      makeTaskRow({
        measurement_id: 'm1',
        run_id: 'r1-cand',
        is_reference: false,
        task_name: 'task-01',
        pass_count: 4,
        trial_count: 4,
        agent_p50_sec: 65,
      }),
      makeTaskRow({
        measurement_id: 'm1',
        run_id: 'r1-cand',
        is_reference: false,
        task_name: 'task-02',
        pass_count: 3,
        trial_count: 4,
        agent_p50_sec: 65,
      }),
      makeTaskRow({
        measurement_id: 'm1',
        run_id: 'r1-cand',
        is_reference: false,
        task_name: 'task-03',
        pass_count: 4,
        trial_count: 4,
        agent_p50_sec: 65,
      }),

      makeTaskRow({
        measurement_id: 'm2',
        run_id: 'r2-ref',
        task_name: 'task-01',
        pass_count: 1,
        trial_count: 4,
        agent_p50_sec: 63,
      }),
      makeTaskRow({
        measurement_id: 'm2',
        run_id: 'r2-ref',
        task_name: 'task-02',
        pass_count: 1,
        trial_count: 4,
        agent_p50_sec: 63,
      }),
      makeTaskRow({
        measurement_id: 'm2',
        run_id: 'r2-ref',
        task_name: 'task-03',
        is_quarantined: true,
        card_quarantined_tasks: 'task-03@deadbeef',
        pass_count: 0,
        trial_count: 0,
        agent_p50_sec: 63,
      }),
      makeTaskRow({
        measurement_id: 'm2',
        run_id: 'r2-cand',
        is_reference: false,
        task_name: 'task-01',
        pass_count: 3,
        trial_count: 4,
        agent_p50_sec: 58,
      }),
      makeTaskRow({
        measurement_id: 'm2',
        run_id: 'r2-cand',
        is_reference: false,
        task_name: 'task-02',
        pass_count: 3,
        trial_count: 4,
        agent_p50_sec: 58,
      }),
      makeTaskRow({
        measurement_id: 'm2',
        run_id: 'r2-cand',
        is_reference: false,
        task_name: 'task-03',
        is_quarantined: true,
        card_quarantined_tasks: 'task-03@deadbeef',
        pass_count: 0,
        trial_count: 0,
        agent_p50_sec: 58,
      }),

      // Withheld m3 preserves agent_p50_sec = 80s (1m 20s) while hiding pass rate
      makeTaskRow({
        measurement_id: 'm3',
        run_id: 'r3-ref',
        is_withheld: true,
        task_name: 'task-01',
        pass_count: 0,
        trial_count: 0,
        agent_p50_sec: 80,
      }),
      makeTaskRow({
        measurement_id: 'm3',
        run_id: 'r3-cand',
        is_reference: false,
        is_withheld: true,
        task_name: 'task-01',
        pass_count: 0,
        trial_count: 0,
        agent_p50_sec: 69,
      }),
    ];

    const model = buildCompareModel({ measurements: [m1, m2, m3], taskRows });
    const html = renderToStaticMarkup(
      <CompareView
        model={model}
        measurementsById={new Map<string, MeasurementListItem>()}
        configByRunId={new Map<string, ConfigVersionRow>()}
        onBackToList={() => {}}
        onCompareMatching={() => {}}
        onOpenMeasurement={() => {}}
        onCopyLink={() => {}}
        reviewQueuesHref="https://ws.invalid/ml/experiments/1/review-queues"
      />
    );

    expect(html).toContain('data-testid="compare-ready-view"');

    // C_M3 guard (Austin decision #1): gated lift note shown when shared-task lift differs from gated lift
    expect(html).toContain('data-testid="compare-gated-lift-note-r1-cand"');
    expect(html).toContain('gated: +60 on 10 tasks');

    // C_M4 guard: withheld measurement hides pass rate ("Withheld"), preserves agent time median ("1m 20s" / "1m 09s")
    expect(html).toContain('data-testid="compare-withheld-banner"');
    const r3PassIdx = html.indexOf('data-testid="compare-arm-passrate-r3-cand"');
    expect(r3PassIdx).toBeGreaterThan(-1);
    expect(html.slice(r3PassIdx, r3PassIdx + 120)).toContain('Withheld');
    const r3TimeIdx = html.indexOf('data-testid="compare-arm-time-r3-cand"');
    expect(r3TimeIdx).toBeGreaterThan(-1);
    expect(html.slice(r3TimeIdx, r3TimeIdx + 100)).toContain('1m 09s');

    // C_M2 guard: Across-runs card is labelled "Different runs", has automatic drift check, and has NO verdict or Approve
    const acrossIdx = html.indexOf('data-testid="compare-across-runs-card"');
    const sharedIdx = html.indexOf('data-testid="compare-shared-tasks-card"');
    const withinIdx = html.indexOf('data-testid="compare-within-run-card"');
    expect(sharedIdx).toBeGreaterThan(html.indexOf('data-testid="compare-withheld-banner"'));
    expect(withinIdx).toBeGreaterThan(sharedIdx);
    expect(acrossIdx).toBeGreaterThan(withinIdx);
    const acrossSection = html.slice(acrossIdx);
    expect(acrossSection).toContain('data-testid="compare-different-runs-badge"');
    expect(acrossSection).toContain('Different runs');
    expect(acrossSection).toContain('There is no verdict here.');
    expect(acrossSection).toContain('Same configuration in two runs: the drift check.');
    expect(acrossSection).not.toContain('Approve');
    expect(acrossSection).not.toContain('Propose this change');

    // Excluded quarantined task listed with exact reason and header pill
    expect(html).toContain('data-testid="compare-excluded-tasks"');
    expect(html).toContain('task-03@deadbeef');
    expect(html).toContain('data-testid="compare-meas-quarantined-m2"');
    expect(html).toContain('1 quarantined');
    expect(html).not.toContain('data-testid="compare-meas-missing-trials-m2"');
  });

  it('labels missing-trials exclusions separately and never shows "quarantined" when only missing_trials exist', () => {
    const m1 = makeMeasurement({
      measurementId: 'm-full',
      arms: [
        {
          runId: 'full-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-ref',
          configVersionName: 'Claude Code · Sonnet 4.6 · Dec 10',
          gatedPassAt1: 0.25,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 3,
          estListCostPerSuccess: 0.5,
        },
      ],
    });
    const m2 = makeMeasurement({
      measurementId: 'm-partial',
      arms: [
        {
          runId: 'partial-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-ref',
          configVersionName: 'Claude Code · Sonnet 4.6 · Dec 11',
          gatedPassAt1: 0.5,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 2,
          estListCostPerSuccess: 0.4,
        },
      ],
    });
    const taskRows: EvalCompareTaskRow[] = [
      makeTaskRow({
        measurement_id: 'm-full',
        run_id: 'full-ref',
        task_name: 'task-01',
        pass_count: 1,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-full',
        run_id: 'full-ref',
        task_name: 'task-02',
        pass_count: 1,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-full',
        run_id: 'full-ref',
        task_name: 'task-03',
        pass_count: 1,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-partial',
        run_id: 'partial-ref',
        task_name: 'task-01',
        pass_count: 2,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-partial',
        run_id: 'partial-ref',
        task_name: 'task-02',
        pass_count: 2,
        trial_count: 4,
      }),
      // task-03 has zero valid trials in m-partial (missing_trials, NOT quarantined)
      makeTaskRow({
        measurement_id: 'm-partial',
        run_id: 'partial-ref',
        task_name: 'task-03',
        pass_count: 0,
        trial_count: 0,
      }),
    ];

    const model = buildCompareModel({ measurements: [m1, m2], taskRows });
    const html = renderToStaticMarkup(
      <CompareView
        model={model}
        measurementsById={new Map<string, MeasurementListItem>()}
        configByRunId={new Map<string, ConfigVersionRow>()}
        onBackToList={() => {}}
        onCompareMatching={() => {}}
        onOpenMeasurement={() => {}}
        onCopyLink={() => {}}
      />
    );

    expect(html).toContain('data-testid="compare-meas-missing-trials-m-partial"');
    expect(html).toContain('1 missing trials');
    expect(html).not.toContain('data-testid="compare-meas-quarantined-m-partial"');
    expect(html.toLowerCase()).not.toContain('quarantined');
  });

  it('renders separate pills when a measurement has both quarantined and missing_trials exclusions', () => {
    const m1 = makeMeasurement({
      measurementId: 'm-base',
      arms: [
        {
          runId: 'base-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-ref',
          configVersionName: 'Claude Code · Sonnet 4.6 · Dec 10',
          gatedPassAt1: 0.5,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 3,
          estListCostPerSuccess: 0.4,
        },
      ],
    });
    const m2 = makeMeasurement({
      measurementId: 'm-both',
      arms: [
        {
          runId: 'both-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-ref',
          configVersionName: 'Claude Code · Sonnet 4.6 · Dec 11',
          gatedPassAt1: 0.5,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 1,
          estListCostPerSuccess: 0.4,
        },
      ],
    });
    const taskRows: EvalCompareTaskRow[] = [
      makeTaskRow({
        measurement_id: 'm-base',
        run_id: 'base-ref',
        task_name: 'task-01',
        pass_count: 2,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-base',
        run_id: 'base-ref',
        task_name: 'task-02',
        pass_count: 2,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-base',
        run_id: 'base-ref',
        task_name: 'task-03',
        pass_count: 2,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-both',
        run_id: 'both-ref',
        task_name: 'task-01',
        pass_count: 2,
        trial_count: 4,
      }),
      makeTaskRow({
        measurement_id: 'm-both',
        run_id: 'both-ref',
        task_name: 'task-02',
        is_quarantined: true,
        card_quarantined_tasks: 'task-02@cafebabe',
        pass_count: 0,
        trial_count: 0,
      }),
      makeTaskRow({
        measurement_id: 'm-both',
        run_id: 'both-ref',
        task_name: 'task-03',
        pass_count: 0,
        trial_count: 0,
      }),
    ];

    const model = buildCompareModel({ measurements: [m1, m2], taskRows });
    const html = renderToStaticMarkup(
      <CompareView
        model={model}
        measurementsById={new Map<string, MeasurementListItem>()}
        configByRunId={new Map<string, ConfigVersionRow>()}
        onBackToList={() => {}}
        onCompareMatching={() => {}}
        onOpenMeasurement={() => {}}
        onCopyLink={() => {}}
      />
    );

    expect(html).toContain('data-testid="compare-meas-quarantined-m-both"');
    expect(html).toContain('1 quarantined');
    expect(html).toContain('data-testid="compare-meas-missing-trials-m-both"');
    expect(html).toContain('1 missing trials');
  });
});

function comparisonProps(tasks: { name: string; passes: number[]; attempts?: number[] }[]) {
  const first = makeMeasurement();
  const second = makeMeasurement({
    measurementId: 'm2',
    arms: [{ ...first.arms[0], runId: 'r2-ref' }],
  });
  const measurements = [first, second];
  const runs = measurements.flatMap((measurement) =>
    measurement.arms.map((arm) => ({
      measurement_id: measurement.measurementId,
      run_id: arm.runId,
      is_reference: arm.isReference,
    }))
  );
  const taskRows = tasks.flatMap(({ name, passes, attempts }) =>
    runs.map((run, index) =>
      makeTaskRow({
        ...run,
        task_name: name,
        pass_count: passes[index],
        trial_count: attempts?.[index] ?? 4,
      })
    )
  );
  const model = buildCompareModel({ measurements, taskRows });
  if (model.status !== 'ready') throw new Error('Expected matching measurements');
  return {
    model,
    measurementsById: new Map<string, MeasurementListItem>(),
    configByRunId: new Map<string, ConfigVersionRow>(),
    onBackToList: vi.fn(),
    onCompareMatching: vi.fn(),
    onOpenMeasurement: vi.fn(),
    onCopyLink: vi.fn(),
  } satisfies CompareViewProps;
}

type ElementNode = ReturnType<typeof installTestDom>['container'];

function elements(root: ElementNode): ElementNode[] {
  return [root, ...root.childNodes.filter((node): node is ElementNode => 'tagName' in node).flatMap(elements)];
}

function control(root: ElementNode, name: string) {
  const element = elements(root).find(
    (node) =>
      (node.tagName === 'BUTTON' && node.textContent === name) ||
      node.getAttribute('aria-label') === name ||
      (node.tagName === 'INPUT' && node.closest('label')?.textContent === name)
  );
  if (!element) throw new Error(`Missing control ${name}`);
  const key = Object.keys(element).find((key) => key.startsWith('__reactProps$'))!;
  return Reflect.get(element, key) as {
    onClick: () => void;
    onChange: (event: { target: { value?: string; checked?: boolean } }) => void;
  };
}

describe('Task outcomes by configuration', () => {
  it('switches to counts, compares exact rates, searches tasks and opens the selected run', () => {
    const props = comparisonProps([
      { name: 'billing', passes: [0, 3, 4] },
      { name: 'imports', passes: [1, 2, 4], attempts: [2, 4, 8] },
      { name: 'reporting', passes: [1, 1, 0] },
    ]);
    const dom = installTestDom();
    const mounted = mountReact(<CompareView {...props} />, dom.container);
    try {
      const card = elements(dom.container).find(
        (node) => node.getAttribute('data-testid') === 'compare-shared-tasks-card'
      )!;
      const click = (name: string) => act(() => control(card, name).onClick());
      const search = (value: string) => act(() => control(card, 'Search tasks').onChange({ target: { value } }));
      const intervals = elements(dom.container).find(
        (node) => node.getAttribute('data-testid') === 'compare-within-run-card'
      )!;
      const original = intervals.textContent;
      expect(card.textContent).toContain('Task outcomes by configuration');
      expect(card.textContent).toContain('custom business metrics');
      expect(card.textContent).toContain('Public examples');
      expect(card.textContent).toContain('Current · r1-ref');
      expect(card.textContent).toContain('Candidate · r1-cand');
      expect(card.textContent).toContain('Current · r2-ref');
      expect(card.textContent).toContain('claude-sonnet-5-5 + example-skill');
      const billing = elements(card).find((node) => node.getAttribute('data-testid') === 'compare-task-row-billing')!;
      const scores = () =>
        elements(billing)
          .filter((node) => node.tagName === 'BUTTON')
          .map((node) => node.textContent);
      expect(scores()).toEqual(['0%', '75%', '100%']);
      click('Passes / attempts');
      expect(scores()).toEqual(['0/4', '3/4', '4/4']);
      act(() => control(card, 'Different rates only').onChange({ target: { checked: true } }));
      expect(card.textContent).toContain('2 of 3 shared tasks');
      expect(card.textContent).not.toContain('imports');
      search(' BILL ');
      expect(card.textContent).toContain('1 of 3 shared tasks');
      expect(card.textContent).not.toContain('reporting');
      click('3/4');
      expect(props.onOpenMeasurement).toHaveBeenCalledWith('r1-cand');
      click('Pass rate');
      click('100%');
      expect(props.onOpenMeasurement).toHaveBeenLastCalledWith('r2-ref');
      search('imports');
      expect(card.textContent).toContain('No matching tasks have two different recorded pass rates');
      click('Clear filters');
      expect(card.textContent).toContain('3 of 3 shared tasks');
      expect(card.textContent).toContain('imports');
      expect(intervals.textContent).toBe(original);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('keeps unavailable cells out of both display modes, difference detection and run links', () => {
    const props = comparisonProps([
      { name: 'audited', passes: [0, 3, 4] },
      { name: 'missing', passes: [0, 3, 4] },
      { name: 'unscored', passes: [0, 3, 4] },
    ]);
    const [audited, missing, unscored] = props.model.taskMatrix;
    // Supply nonzero values behind flags to exercise the UI guards independently of the model builder.
    audited.cells['r1-cand'].isWithheld = true;
    audited.cells['r2-ref'].isSandboxVoid = true;
    delete missing.cells['r1-cand'];
    missing.cells['r2-ref'].trialCount = 0;
    unscored.cells['r1-cand'].passRate = null;
    unscored.cells['r2-ref'].isQuarantined = true;

    const dom = installTestDom();
    const mounted = mountReact(<CompareView {...props} />, dom.container);
    try {
      const table = elements(dom.container).find(
        (node) => node.getAttribute('data-testid') === 'compare-shared-tasks-table'
      )!;
      const dataCells = () =>
        elements(table)
          .filter((node) => node.tagName === 'TD')
          .map((node) => node.textContent);
      expect(dataCells()).toEqual([
        '0%',
        'Withheld',
        'Run void',
        '0%',
        'No evidence',
        'No evidence',
        '0%',
        'No evidence',
        'Quarantined',
      ]);
      act(() => control(dom.container, 'Passes / attempts').onClick());
      const buttons = elements(table).filter((node) => node.tagName === 'BUTTON');
      expect(buttons.map((node) => node.textContent)).toEqual(['0/4', '0/4', '0/4']);
      for (const button of buttons) {
        expect(button.getAttribute('aria-label')).toContain('Open run r1-ref');
      }
      act(() => control(dom.container, 'Different rates only').onChange({ target: { checked: true } }));
      expect(dom.container.textContent).toContain('0 of 3 shared tasks');
      expect(props.onOpenMeasurement).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('keeps empty, loading, failed and refused comparisons distinct from measured zero', () => {
    const props = comparisonProps([{ name: 'missing', passes: [0, 0, 0], attempts: [0, 4, 4] }]);
    const empty = renderToStaticMarkup(<CompareView {...props} />);
    expect(empty).toContain('No shared tasks across these measurements');
    expect(empty).toContain('No valid trials in m1');
    expect(empty).not.toContain('0 of 0');
    expect(empty).not.toContain('compare-shared-tasks-table');
    const loading = renderToStaticMarkup(<CompareView {...props} loading />);
    expect(loading).toContain('Loading shared tasks');
    expect(loading).not.toContain('No shared tasks');
    const failed = renderToStaticMarkup(<CompareView {...props} error="Could not load tasks" />);
    expect(failed).toContain('Could not load tasks');
    expect(failed).not.toContain('compare-shared-tasks-card');
    const model = buildCompareModel({
      measurements: [makeMeasurement(), makeMeasurement({ measurementId: 'm2', suiteDigest: null })],
      taskRows: [],
    });
    const refused = renderToStaticMarkup(<CompareView {...props} model={model} />);
    expect(refused).toContain('Missing task set');
    expect(refused).not.toContain('compare-shared-tasks-card');
  });

  it('paginates the shared tasks and returns to the first page on search', () => {
    const props = comparisonProps(
      Array.from({ length: 11 }, (_, index) => ({
        name: `item-${String(index).padStart(2, '0')}`,
        passes: [2, 2, 2],
      }))
    );
    const dom = installTestDom();
    const mounted = mountReact(<CompareView {...props} />, dom.container);
    try {
      expect(dom.container.textContent).toContain('1–10 of 11');
      expect(dom.container.textContent).not.toContain('item-10');
      act(() => control(dom.container, 'Next').onClick());
      expect(dom.container.textContent).toContain('item-10');
      expect(dom.container.textContent).not.toContain('item-00');
      act(() => control(dom.container, 'Search tasks').onChange({ target: { value: 'item' } }));
      expect(dom.container.textContent).toContain('item-00');
      act(() => control(dom.container, 'Search tasks').onChange({ target: { value: 'other' } }));
      expect(dom.container.textContent).toContain('No tasks match your search');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
