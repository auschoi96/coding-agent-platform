import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCompareModel,
  type CompareMeasurementInput,
  type EvalCompareTaskRow,
} from '../../../shared/evals-compare';
import type { ConfigVersionRow } from '../../../shared/evals-config-version';
import type { MeasurementListItem } from '../../../shared/evals-measurements';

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

import { CompareView } from './CompareView';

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
    const acrossSection = html.slice(acrossIdx, sharedIdx);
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
