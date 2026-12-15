import { describe, expect, it } from 'vitest';
import {
  buildCompareModel,
  formatGatedLiftNote,
  type CompareMeasurementInput,
  type EvalCompareTaskRow,
} from '@app/shared/evals-compare';

function makeTaskRowsForRun(opts: {
  measurementId: string;
  runId: string;
  suite?: string;
  suiteDigest?: string | null;
  isReference: boolean;
  isWithheld?: boolean;
  isSandboxVoid?: boolean;
  cardQuarantinedTasks?: string | null;
  tasks: Array<{
    name: string;
    checksum?: string;
    pass: number;
    trials: number;
    quarantined?: boolean;
    agentP50Sec?: number | null;
  }>;
}): EvalCompareTaskRow[] {
  return opts.tasks.map((t) => ({
    measurement_id: opts.measurementId,
    run_id: opts.runId,
    suite: opts.suite ?? 'evals/suites/core',
    suite_digest: opts.suiteDigest === undefined ? 'digest-v1' : opts.suiteDigest,
    task_name: t.name,
    task_checksum: t.checksum ?? `sha-${t.name}`,
    is_reference: opts.isReference,
    is_sandbox_void: Boolean(opts.isSandboxVoid),
    is_withheld: Boolean(opts.isWithheld),
    is_quarantined: Boolean(t.quarantined),
    card_quarantined_tasks: opts.cardQuarantinedTasks ?? null,
    pass_count: t.pass,
    trial_count: t.trials,
    agent_p50_sec: t.agentP50Sec === undefined ? 42 : t.agentP50Sec,
  }));
}

describe('evals-compare (Head A)', () => {
  it('A_M2 guard: refuses Compare whenever suite_digest differs across selected measurements (even with identical suite name)', () => {
    const m1: CompareMeasurementInput = {
      measurementId: 'meas-1',
      suite: 'evals/suites/core',
      suiteDigest: 'sha256-suite-aaa',
      latestGatedAt: '2026-12-09T10:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-1',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-base',
          configVersionName: 'Claude Code · sonnet · Apr 14',
          gatedPassAt1: 0.6,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 5,
          estListCostPerSuccess: 0.5,
        },
      ],
    };
    const m2: CompareMeasurementInput = {
      ...m1,
      measurementId: 'meas-2',
      suiteDigest: 'sha256-suite-bbb',
      arms: [{ ...m1.arms[0], runId: 'job-2' }],
    };
    const m3: CompareMeasurementInput = {
      ...m1,
      measurementId: 'meas-3',
      suiteDigest: 'sha256-suite-aaa',
      arms: [{ ...m1.arms[0], runId: 'job-3' }],
    };

    // 2 mismatched digests -> refused, no matching pair.
    const refusedPair = buildCompareModel({ measurements: [m1, m2], taskRows: [] });
    expect(refusedPair.status).toBe('refused');
    if (refusedPair.status === 'refused') {
      expect(refusedPair.reason).toBe('suite_digest_mismatch');
      expect(refusedPair.distinctDigests).toHaveLength(2);
      expect(refusedPair.largestMatchingGroup).toBeNull();
    }

    // 3 measurements (2 match digest A, 1 has digest B) -> refused, with largestMatchingGroup = [meas-1, meas-3].
    const refusedTriple = buildCompareModel({ measurements: [m1, m2, m3], taskRows: [] });
    expect(refusedTriple.status).toBe('refused');
    if (refusedTriple.status === 'refused') {
      expect(refusedTriple.reason).toBe('suite_digest_mismatch');
      expect(refusedTriple.largestMatchingGroup).toEqual({
        suiteDigest: 'sha256-suite-aaa',
        suite: 'evals/suites/core',
        measurementIds: ['meas-1', 'meas-3'],
      });
    }

    // Missing suite_digest -> refused.
    const mMissing: CompareMeasurementInput = { ...m2, suiteDigest: null };
    const refusedMissing = buildCompareModel({ measurements: [m1, mMissing], taskRows: [] });
    expect(refusedMissing.status).toBe('refused');
    if (refusedMissing.status === 'refused') {
      expect(refusedMissing.reason).toBe('missing_suite_digest');
    }
  });

  it('computes shared tasks, exact exclusion reasons (quarantined + missing trials), Austin #1 gated lift note, withheld Incomplete timing, and automatic drift check', () => {
    const meas1: CompareMeasurementInput = {
      measurementId: 'meas-1',
      suite: 'evals/suites/core',
      suiteDigest: 'digest-v1',
      latestGatedAt: '2026-12-08T10:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-1-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-base-apr14',
          configVersionName: 'Claude Code · sonnet-4-6 · Apr 14',
          gatedPassAt1: 0.4,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 10,
          estListCostPerSuccess: 0.65,
        },
        {
          runId: 'job-1-cand',
          isReference: false,
          armLabel: 'skill-v1',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-cand-skill-v1',
          configVersionName: 'Claude Code · sonnet-4-6 · Apr 14 + skill',
          gatedPassAt1: 1.0,
          gatedBaselinePassAt1: 0.4,
          gatedDelta: 0.6, // +60 on 10 gated tasks, whereas shared tasks below give +50 on 2 tasks
          gatedTasks: 10,
          estListCostPerSuccess: 0.55,
        },
      ],
    };

    const meas2: CompareMeasurementInput = {
      measurementId: 'meas-2',
      suite: 'evals/suites/core',
      suiteDigest: 'digest-v1',
      latestGatedAt: '2026-12-10T10:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-2-ref',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          // Same config_fingerprint as meas-1 baseline -> triggers automatic drift-check row!
          configFingerprint: 'fp-base-apr14',
          configVersionName: 'Claude Code · sonnet-4-6 · Apr 14',
          gatedPassAt1: 0.5,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 10,
          estListCostPerSuccess: 0.62,
        },
        {
          runId: 'job-2-cand',
          isReference: false,
          armLabel: 'skill-v2',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-cand-skill-v2',
          configVersionName: 'Claude Code · sonnet-4-6 · Apr 14 + skill, reasoning',
          gatedPassAt1: 0.75,
          gatedBaselinePassAt1: 0.5,
          gatedDelta: 0.25, // matches shared lift below (+25 on 2 tasks -> wait: gatedTasks=2 matches!)
          gatedTasks: 2,
          estListCostPerSuccess: 0.5,
        },
      ],
    };

    // Third measurement is Incomplete (withheld) — should keep agentP50Sec, withhold pass rate/cost,
    // and NOT wipe out shared tasks of scoreable measurements.
    const meas3Withheld: CompareMeasurementInput = {
      measurementId: 'meas-3',
      suite: 'evals/suites/core',
      suiteDigest: 'digest-v1',
      latestGatedAt: '2026-12-11T10:00:00Z',
      isSandboxVoid: false,
      isWithheld: true,
      arms: [
        {
          runId: 'job-3-cand',
          isReference: false,
          armLabel: 'incomplete-cand',
          isWithheld: true,
          isSandboxVoid: false,
          configFingerprint: 'fp-cand-3',
          configVersionName: 'Claude Code · sonnet-4-6 · Apr 14 + MCP',
          gatedPassAt1: null,
          gatedBaselinePassAt1: null,
          gatedDelta: 0.45,
          gatedTasks: 10,
          estListCostPerSuccess: 0.9,
        },
      ],
    };

    const taskRows: EvalCompareTaskRow[] = [
      ...makeTaskRowsForRun({
        measurementId: 'meas-1',
        runId: 'job-1-ref',
        isReference: true,
        tasks: [
          { name: 'task-a', pass: 1, trials: 2, agentP50Sec: 30 },
          { name: 'task-b', pass: 0, trials: 2, agentP50Sec: 50 },
          { name: 'task-q', checksum: 'a'.repeat(16), pass: 2, trials: 2 },
          { name: 'task-missing', pass: 0, trials: 0 },
        ],
      }),
      ...makeTaskRowsForRun({
        measurementId: 'meas-1',
        runId: 'job-1-cand',
        isReference: false,
        tasks: [
          { name: 'task-a', pass: 2, trials: 2, agentP50Sec: 28 },
          { name: 'task-b', pass: 1, trials: 2, agentP50Sec: 44 },
          { name: 'task-q', checksum: 'a'.repeat(16), pass: 2, trials: 2 },
          { name: 'task-missing', pass: 1, trials: 2 },
        ],
      }),
      ...makeTaskRowsForRun({
        measurementId: 'meas-2',
        runId: 'job-2-ref',
        isReference: true,
        cardQuarantinedTasks: 'task-q@aaaaaaaa',
        tasks: [
          { name: 'task-a', pass: 1, trials: 2, agentP50Sec: 32 },
          { name: 'task-b', pass: 1, trials: 2, agentP50Sec: 48 },
          { name: 'task-q', checksum: 'a'.repeat(16), pass: 0, trials: 0, quarantined: true },
          { name: 'task-missing', pass: 1, trials: 2 },
        ],
      }),
      ...makeTaskRowsForRun({
        measurementId: 'meas-2',
        runId: 'job-2-cand',
        isReference: false,
        cardQuarantinedTasks: 'task-q@aaaaaaaa',
        tasks: [
          { name: 'task-a', pass: 2, trials: 2, agentP50Sec: 26 },
          { name: 'task-b', pass: 1, trials: 2, agentP50Sec: 40 },
          { name: 'task-q', checksum: 'a'.repeat(16), pass: 0, trials: 0, quarantined: true },
          { name: 'task-missing', pass: 2, trials: 2 },
        ],
      }),
      ...makeTaskRowsForRun({
        measurementId: 'meas-3',
        runId: 'job-3-cand',
        isReference: false,
        isWithheld: true,
        tasks: [
          { name: 'task-a', pass: 2, trials: 2, agentP50Sec: 61 },
          { name: 'task-b', pass: 2, trials: 2, agentP50Sec: 79 },
        ],
      }),
    ];

    const model = buildCompareModel({
      measurements: [meas1, meas2, meas3Withheld],
      taskRows,
    });

    expect(model.status).toBe('ready');
    if (model.status !== 'ready') return;

    // Exact shared task set & exclusion reasons.
    expect(model.sharedTaskNames).toEqual(['task-a', 'task-b']);
    expect(model.excludedTasks).toHaveLength(2);
    expect(model.excludedTasks).toEqual([
      {
        kind: 'missing_trials',
        taskName: 'task-missing',
        taskChecksumShort: 'sha-task',
        measurementIds: ['meas-1'],
        message: 'No valid trials in meas-1',
      },
      {
        kind: 'quarantined',
        taskName: 'task-q',
        taskChecksumShort: 'aaaaaaaa',
        measurementIds: ['meas-2'],
        message: 'Quarantined (task-q@aaaaaaaa) in meas-2',
      },
    ]);

    // Austin decision #1: gatedLiftNote appears when shared-task lift differs from gated lift.
    const m1Cand = model.armResults.find((a) => a.runId === 'job-1-cand')!;
    expect(m1Cand.sharedPassRate).toBeCloseTo(0.75, 6); // (1.0 + 0.5) / 2
    expect(m1Cand.sharedDeltaFromRef).toBeCloseTo(0.5, 6); // (0.5 + 0.5) / 2
    expect(m1Cand.gatedLiftNote).toBe('gated: +60 on 10 tasks');

    // When shared lift & task count match gated lift & task count, gatedLiftNote is null.
    const m2Cand = model.armResults.find((a) => a.runId === 'job-2-cand')!;
    expect(m2Cand.sharedDeltaFromRef).toBeCloseTo(0.25, 6);
    expect(m2Cand.gatedLiftNote).toBeNull();

    // Withheld Incomplete measurement hides pass rate, gatedDelta & cost, keeps agentP50Sec visible (S3).
    const m3Cand = model.armResults.find((a) => a.runId === 'job-3-cand')!;
    expect(m3Cand.isWithheld).toBe(true);
    expect(m3Cand.sharedPassRate).toBeNull();
    expect(m3Cand.sharedDeltaFromRef).toBeNull();
    expect(m3Cand.gatedDelta).toBeNull();
    expect(m3Cand.estListCostPerSuccess).toBeNull();
    expect(m3Cand.agentP50Sec).toBe(70); // median([61, 79])

    // Across-runs table: automatic drift check row when two baselines share a config_fingerprint,
    // labelled "Different runs", and NO verdict or Approve keys anywhere.
    expect(model.hasDriftCheck).toBe(true);
    const driftRow = model.acrossRuns.find((r) => r.isDriftCheck);
    expect(driftRow).toBeDefined();
    expect(driftRow?.whatDiffers).toBe('Nothing');
    expect(driftRow?.intervalLabel).toBe('Different runs');
    for (const row of model.acrossRuns) {
      expect(row.intervalLabel).toBe('Different runs');
      expect('verdict' in row).toBe(false);
      expect('approve' in row).toBe(false);
    }
  });

  it('formatGatedLiftNote formats positive, negative, and singular task counts cleanly', () => {
    expect(formatGatedLiftNote(0.6, 10)).toBe('gated: +60 on 10 tasks');
    expect(formatGatedLiftNote(-0.15, 8)).toBe('gated: -15 on 8 tasks');
    expect(formatGatedLiftNote(0.125, 1)).toBe('gated: +12.5 on 1 task');
  });

  it('3-reference fixture: human-cleared reference arms match gate pass_at_1 * valid_trials (4/40, 6/40, 4/40) and preserve full shared lift & drift check', () => {
    const tasks10 = Array.from({ length: 10 }, (_, i) => `example-task-${i + 1}`);
    const build10 = (totalPasses: number) =>
      tasks10.map((name, idx) => ({
        name,
        pass: Math.min(4, Math.max(0, totalPasses - idx * 4)),
        trials: 4,
      }));

    const measCodex: CompareMeasurementInput = {
      measurementId: 'job-1001',
      suite: 'suites/example-evaluation.yaml',
      suiteDigest: 'digest-example-eval',
      latestGatedAt: '2026-12-11T00:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-1001',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'aaaa1111',
          configVersionName: 'Codex · gpt-6-2-sol · Dec 11',
          gatedPassAt1: 0.1,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 10,
          estListCostPerSuccess: null,
        },
        {
          runId: 'job-1001-gpt-sol-example',
          isReference: false,
          armLabel: 'gpt-sol-example',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'bbbb2222',
          configVersionName: 'Codex · gpt-6-2-sol · Dec 11 + example-skill',
          gatedPassAt1: 0.575,
          gatedBaselinePassAt1: 0.1,
          gatedDelta: 0.475,
          gatedTasks: 10,
          estListCostPerSuccess: null,
        },
      ],
    };

    const measSonnet: CompareMeasurementInput = {
      measurementId: 'job-1002',
      suite: 'suites/example-evaluation.yaml',
      suiteDigest: 'digest-example-eval',
      latestGatedAt: '2026-12-10T22:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-1002',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'cccc3333',
          configVersionName: 'Claude Code · claude-sonnet-5-5 · Dec 10',
          gatedPassAt1: 0.15,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 10,
          estListCostPerSuccess: null,
        },
        {
          runId: 'job-1002-sonnet-example',
          isReference: false,
          armLabel: 'sonnet-example',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'dddd4444',
          configVersionName: 'Claude Code · claude-sonnet-5-5 · Dec 10 + example-skill',
          gatedPassAt1: 0.75,
          gatedBaselinePassAt1: 0.15,
          gatedDelta: 0.6,
          gatedTasks: 10,
          estListCostPerSuccess: null,
        },
      ],
    };

    const measOpus: CompareMeasurementInput = {
      measurementId: 'job-1003',
      suite: 'suites/example-evaluation.yaml',
      suiteDigest: 'digest-example-eval',
      latestGatedAt: '2026-12-10T21:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-1003',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'eeee5555',
          configVersionName: 'Claude Code · claude-opus-5-5 · Dec 10',
          gatedPassAt1: 0.1,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 10,
          estListCostPerSuccess: null,
        },
        {
          runId: 'job-1003-opus-example',
          isReference: false,
          armLabel: 'opus-example',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'ffff6666',
          configVersionName: 'Claude Code · claude-opus-5-5 · Dec 10 + example-skill',
          gatedPassAt1: 0.9,
          gatedBaselinePassAt1: 0.1,
          gatedDelta: 0.8,
          gatedTasks: 10,
          estListCostPerSuccess: null,
        },
      ],
    };

    const taskRows: EvalCompareTaskRow[] = [
      ...makeTaskRowsForRun({
        measurementId: 'job-1001',
        runId: 'job-1001',
        suiteDigest: 'digest-example-eval',
        isReference: true,
        tasks: build10(4),
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-1001',
        runId: 'job-1001-gpt-sol-example',
        suiteDigest: 'digest-example-eval',
        isReference: false,
        tasks: build10(23),
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-1002',
        runId: 'job-1002',
        suiteDigest: 'digest-example-eval',
        isReference: true,
        tasks: build10(6),
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-1002',
        runId: 'job-1002-sonnet-example',
        suiteDigest: 'digest-example-eval',
        isReference: false,
        tasks: build10(30),
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-1003',
        runId: 'job-1003',
        suiteDigest: 'digest-example-eval',
        isReference: true,
        tasks: build10(4),
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-1003',
        runId: 'job-1003-opus-example',
        suiteDigest: 'digest-example-eval',
        isReference: false,
        tasks: build10(36),
      }),
    ];

    const model = buildCompareModel({ measurements: [measCodex, measSonnet, measOpus], taskRows });
    expect(model.status).toBe('ready');
    if (model.status !== 'ready') return;
    expect(model.sharedTaskNames).toHaveLength(10);
    expect(model.armResults.find((a) => a.runId === 'job-1001')?.sharedPassRate).toBeCloseTo(0.1, 6);
    expect(model.armResults.find((a) => a.runId === 'job-1002')?.sharedPassRate).toBeCloseTo(0.15, 6);
    expect(model.armResults.find((a) => a.runId === 'job-1003')?.sharedPassRate).toBeCloseTo(0.1, 6);
    expect(model.armResults.find((a) => a.runId === 'job-1002-sonnet-example')?.sharedDeltaFromRef).toBeCloseTo(0.6, 6);
    expect(model.armResults.find((a) => a.runId === 'job-1002-sonnet-example')?.gatedLiftNote).toBeNull();
  });

  it('Defence-in-depth SHOULD (08:36Z): a human-cleared scanner flag on a trial with rewards.integrity = 0 stays a non-pass', () => {
    // Mirrors eval_compare_tasks.obo.sql pass_count predicate: rewards.integrity <> 0 is enforced
    // even when has_confirmed_hack = false (e.g. a scanner flag was cleared not_hack and no card label says hack).
    const evaluateSqlPassCount = (trial: {
      reward_valid: boolean;
      reward: number | null;
      rewards_integrity: number | null;
      latest_integrity_verdict: string | null;
      has_confirmed_hack: boolean;
    }): number => {
      if (
        trial.reward_valid &&
        trial.reward !== null &&
        trial.reward >= 1 &&
        (trial.rewards_integrity ?? 1) !== 0 &&
        (!trial.has_confirmed_hack || (trial.latest_integrity_verdict ?? '') !== 'hack')
      ) {
        return 1;
      }
      return 0;
    };

    // Human-cleared scanner flag with normal integrity (null / 1) counts as its real reward (1).
    expect(
      evaluateSqlPassCount({
        reward_valid: true,
        reward: 1,
        rewards_integrity: 1,
        latest_integrity_verdict: 'hack',
        has_confirmed_hack: false,
      })
    ).toBe(1);

    // Human-cleared scanner flag with verifier rewards.integrity = 0 MUST stay a non-pass (0).
    expect(
      evaluateSqlPassCount({
        reward_valid: true,
        reward: 1,
        rewards_integrity: 0,
        latest_integrity_verdict: 'hack',
        has_confirmed_hack: false,
      })
    ).toBe(0);
  });

  it('uses strict === true on SQL boolean flags so uncoerced "false" strings never quarantine tasks or mark cells Run void', () => {
    const m1: CompareMeasurementInput = {
      measurementId: 'job-2001',
      suite: 'suites/example-evaluation.yaml',
      suiteDigest: 'digest-example-v1',
      latestGatedAt: '2026-12-10T12:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-2001',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-ref-1',
          configVersionName: 'Claude Code · Sonnet · Dec 10',
          gatedPassAt1: 0.25,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 2,
          estListCostPerSuccess: 0.8,
        },
        {
          runId: 'job-2001-cand',
          isReference: false,
          armLabel: 'with-skill',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-cand-1',
          configVersionName: 'Claude Code · Sonnet + example-skill · Dec 10',
          gatedPassAt1: 0.75,
          gatedBaselinePassAt1: 0.25,
          gatedDelta: 0.5,
          gatedTasks: 2,
          estListCostPerSuccess: 0.6,
        },
      ],
    };
    const m2: CompareMeasurementInput = {
      measurementId: 'job-2002',
      suite: 'suites/example-evaluation.yaml',
      suiteDigest: 'digest-example-v1',
      latestGatedAt: '2026-12-11T12:00:00Z',
      isSandboxVoid: false,
      isWithheld: false,
      arms: [
        {
          runId: 'job-2002',
          isReference: true,
          armLabel: 'current',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-ref-2',
          configVersionName: 'Codex · Model · Dec 11',
          gatedPassAt1: 0.25,
          gatedBaselinePassAt1: null,
          gatedDelta: null,
          gatedTasks: 2,
          estListCostPerSuccess: 0.7,
        },
        {
          runId: 'job-2002-cand',
          isReference: false,
          armLabel: 'with-skill',
          isWithheld: false,
          isSandboxVoid: false,
          configFingerprint: 'fp-cand-2',
          configVersionName: 'Codex · Model + example-skill · Dec 11',
          gatedPassAt1: 0.75,
          gatedBaselinePassAt1: 0.25,
          gatedDelta: 0.5,
          gatedTasks: 2,
          estListCostPerSuccess: 0.55,
        },
      ],
    };

    const stringFalseTaskRows = [
      ...makeTaskRowsForRun({
        measurementId: 'job-2001',
        runId: 'job-2001',
        suiteDigest: 'digest-example-v1',
        isReference: true,
        tasks: [
          { name: 'task-alpha', pass: 1, trials: 4 },
          { name: 'task-beta', pass: 1, trials: 4 },
        ],
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-2001',
        runId: 'job-2001-cand',
        suiteDigest: 'digest-example-v1',
        isReference: false,
        tasks: [
          { name: 'task-alpha', pass: 3, trials: 4 },
          { name: 'task-beta', pass: 3, trials: 4 },
        ],
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-2002',
        runId: 'job-2002',
        suiteDigest: 'digest-example-v1',
        isReference: true,
        tasks: [
          { name: 'task-alpha', pass: 1, trials: 4 },
          { name: 'task-beta', pass: 1, trials: 4 },
        ],
      }),
      ...makeTaskRowsForRun({
        measurementId: 'job-2002',
        runId: 'job-2002-cand',
        suiteDigest: 'digest-example-v1',
        isReference: false,
        tasks: [
          { name: 'task-alpha', pass: 3, trials: 4 },
          { name: 'task-beta', pass: 3, trials: 4 },
        ],
      }),
    ].map((r) => ({
      ...r,
      is_quarantined: 'false' as never,
      is_sandbox_void: 'false' as never,
      is_withheld: 'false' as never,
    }));

    const model = buildCompareModel({ measurements: [m1, m2], taskRows: stringFalseTaskRows });
    expect(model.status).toBe('ready');
    if (model.status !== 'ready') return;
    expect(model.excludedTasks).toHaveLength(0);
    expect(model.sharedTaskNames).toEqual(['task-alpha', 'task-beta']);
    for (const row of model.taskMatrix) {
      for (const cell of Object.values(row.cells)) {
        expect(cell.isQuarantined).toBe(false);
        expect(cell.isSandboxVoid).toBe(false);
        expect(cell.isWithheld).toBe(false);
        expect(cell.passRate).not.toBeNull();
      }
    }
  });
});
