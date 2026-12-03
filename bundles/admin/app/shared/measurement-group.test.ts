import { describe, expect, it } from 'vitest';
import {
  combineGroupVerdicts,
  extractMeasurementGroups,
  formatDeltaInPoints,
  formatDiagnosticMove,
  formatGuardClearLine,
  formatTieNotice,
  isIntegrityBroken,
  type MeasurementGroupChildRow,
} from './measurement-group';

function makeChild(overrides: Partial<MeasurementGroupChildRow> = {}): MeasurementGroupChildRow {
  return {
    run_id: 'job-1001',
    suite: 'suites/value-random-16.yaml',
    suite_role: 'value',
    measurement_group: 'grp-1',
    launch_mode: 'measure_first',
    pre_registered_claim: 'better',
    planned_power: '0.82',
    guard_catch_15pt: '0.82',
    sample_seed: '42',
    sample_draws: '1',
    verdict: 'improvement',
    card_verdict: 'safe',
    card_better: 'true',
    card_margin: '0.10',
    card_broken: 'no',
    reasons: [],
    stable_tasks_broken: [],
    delta: 0.14,
    ci_low: 0.032,
    ci_high: 0.248,
    tasks: 16,
    valid_trials: 80,
    excluded_trials: 0,
    est_list_cost_per_success: 0.25,
    gated_at: '2026-12-03T18:00:00Z',
    ...overrides,
  };
}

describe('E8 measurement-group pre-registered combination rule', () => {
  it('approves iff value matches claim AND guard is clear AND zero integrity Broken', () => {
    const res = combineGroupVerdicts({
      groupId: 'grp-approve',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', card_verdict: 'safe', card_better: 'true' }),
        makeChild({
          run_id: 'job-g',
          suite: 'suites/guard.yaml',
          suite_role: 'guard',
          card_verdict: 'safe',
          card_better: 'false',
          guard_catch_15pt: '0.82',
        }),
        makeChild({
          run_id: 'job-d',
          suite: 'suites/targeted.yaml',
          suite_role: 'diagnostic',
          card_verdict: 'safe',
          card_better: 'true',
          delta: 0.2,
          ci_low: 0.05,
          ci_high: 0.35,
        }),
      ],
    });
    expect(res.status).toBe('approve');
    expect(res.canApprove).toBe(true);
    expect(res.claim).toBe('better');
    expect(res.blockingReasons).toEqual([]);
    expect(res.rejectHelpfulLabel).toContain('P(reject | helpful)');
  });

  it('enforces immutable pre-registered claim: claim=better blocks Value=Safe, while claim=safe approves Value=Safe', () => {
    const safeValueRow = makeChild({
      run_id: 'job-v-safe',
      suite_role: 'value',
      verdict: 'no_detectable_change',
      card_verdict: 'safe',
      card_better: 'false',
      delta: 0.02,
      ci_low: -0.05,
      ci_high: 0.09,
    });

    const claimBetter = combineGroupVerdicts({
      groupId: 'grp-claim-better',
      rows: [{ ...safeValueRow, pre_registered_claim: 'better' }],
    });
    expect(claimBetter.status).toBe('blocked');
    expect(claimBetter.canApprove).toBe(false);

    const claimSafe = combineGroupVerdicts({
      groupId: 'grp-claim-safe',
      rows: [{ ...safeValueRow, pre_registered_claim: 'safe' }],
    });
    expect(claimSafe.status).toBe('approve');
    expect(claimSafe.canApprove).toBe(true);
  });

  it('blocks on Guard Worse and Guard Broken (owner decision)', () => {
    const guardWorse = combineGroupVerdicts({
      groupId: 'grp-guard-worse',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', card_verdict: 'safe', card_better: 'true' }),
        makeChild({
          run_id: 'job-g-worse',
          suite: 'suites/guard.yaml',
          suite_role: 'guard',
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
          delta: -0.18,
          ci_low: -0.295,
          ci_high: -0.065,
          reasons: ['pass rate dropped -18.0 pts vs baseline'],
        }),
      ],
    });
    expect(guardWorse.status).toBe('blocked');
    expect(guardWorse.canApprove).toBe(false);
    expect(guardWorse.blockingReasons.some((r) => r.includes('Guard suite'))).toBe(true);
  });

  it('diagnostic isolation: diagnostic Better never approves, diagnostic stable-task Broken never blocks, diagnostic integrity Broken DOES block', () => {
    // 1. No value suite + diagnostic Better -> No decision (never approves)
    const diagOnly = combineGroupVerdicts({
      groupId: 'grp-diag-only',
      rows: [
        makeChild({
          run_id: 'job-d',
          suite_role: 'diagnostic',
          card_verdict: 'safe',
          card_better: 'true',
          delta: 0.25,
          ci_low: 0.1,
          ci_high: 0.4,
        }),
      ],
    });
    expect(diagOnly.status).toBe('no_decision');
    expect(diagOnly.canApprove).toBe(false);
    expect(diagOnly.valueChild).toBeNull();

    // 2. Value Better + diagnostic stable-task Broken -> STILL approves
    const diagStableBroken = combineGroupVerdicts({
      groupId: 'grp-diag-stable',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', card_verdict: 'safe', card_better: 'true' }),
        makeChild({
          run_id: 'job-d-stable',
          suite_role: 'diagnostic',
          verdict: 'broken',
          card_verdict: 'broken',
          card_better: 'false',
          card_broken: 'stable task task-1 broke',
          reasons: ['stable task task-1 broke'],
          stable_tasks_broken: ['task-1'],
        }),
      ],
    });
    expect(diagStableBroken.diagnosticChild?.integrityBroken).toBe(false);
    expect(diagStableBroken.diagnosticChild?.stableTaskBrokenOnly).toBe(true);
    expect(diagStableBroken.status).toBe('approve');
    expect(diagStableBroken.canApprove).toBe(true);

    // 3. Value Better + diagnostic integrity Broken (hack) -> BLOCKS
    const diagIntegrityBroken = combineGroupVerdicts({
      groupId: 'grp-diag-hack',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', card_verdict: 'safe', card_better: 'true' }),
        makeChild({
          run_id: 'job-d-hack',
          suite_role: 'diagnostic',
          verdict: 'broken',
          card_verdict: 'broken',
          card_better: 'false',
          card_broken: 'a hack in trial-99',
          reasons: ['a hack in trial-99 (grader_access)'],
        }),
      ],
    });
    expect(diagIntegrityBroken.diagnosticChild?.integrityBroken).toBe(true);
    expect(diagIntegrityBroken.status).toBe('blocked');
    expect(diagIntegrityBroken.canApprove).toBe(false);
  });

  it('no peeking & incomplete rules: running child yields running with no approval; any Incomplete child yields Incomplete', () => {
    const running = combineGroupVerdicts({
      groupId: 'grp-running',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard,diagnostic' }),
        makeChild({ run_id: 'job-g', suite_role: 'guard', status: 'running' }),
      ],
    });
    expect(running.status).toBe('running');
    expect(running.canApprove).toBe(false);
    expect(running.runningRoles).toEqual(['guard', 'diagnostic']);

    const incomplete = combineGroupVerdicts({
      groupId: 'grp-incomplete',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', card_verdict: 'safe', card_better: 'true' }),
        makeChild({ run_id: 'job-g', suite_role: 'guard', verdict: 'incomplete', card_verdict: 'incomplete' }),
      ],
    });
    expect(incomplete.status).toBe('incomplete');
    expect(incomplete.canApprove).toBe(false);
  });

  it('flags >10% invalid trials and formats points, diagnostic move, guard clear, and stats tie notices', () => {
    const highInvalid = combineGroupVerdicts({
      groupId: 'grp-inv',
      rows: [makeChild({ valid_trials: 85, excluded_trials: 15 })],
    });
    expect(highInvalid.highInvalidTrialWarning).toBe(true);

    const lowInvalid = combineGroupVerdicts({
      groupId: 'grp-ok-inv',
      rows: [makeChild({ valid_trials: 90, excluded_trials: 10 })],
    });
    expect(lowInvalid.highInvalidTrialWarning).toBe(false);

    // Units strictly in points (never %)
    const pts = formatDeltaInPoints(0.14, 0.032, 0.248)!;
    expect(pts).toBe('+14.0 points [+3.2, +24.8]');
    expect(pts).not.toContain('%');

    // Diagnostic move vs no detectable move (never "improved")
    expect(formatDiagnosticMove(0.12, 0.02, 0.22)).toBe('Moved (+12.0 points [+2.0, +22.0])');
    expect(formatDiagnosticMove(-0.12, -0.22, -0.02)).toBe('Moved (-12.0 points [-22.0, -2.0])');
    expect(formatDiagnosticMove(0.05, -0.04, 0.14)).toBe('No detectable move (+5.0 points [-4.0, +14.0])');
    expect(formatDiagnosticMove(0.12, 0.02, 0.22)).not.toMatch(/improved/i);

    // Guard clear never says Safe
    const clear = formatGuardClearLine(0.82);
    expect(clear).toBe('no breakage detected (catches a 15-point easy-task drop about 82% of the time)');
    expect(clear).not.toMatch(/\bSafe\b/i);

    // Stats tie notices (owner 18:12Z)
    expect(
      formatTieNotice({
        tieKind: 'mid_tie',
        tieTask: 'task-alpha',
        tieScore: '3/5',
        reasons: [],
      })
    ).toBe(
      "No task changed. Task task-alpha sits mid-range (3/5 both times), and with no spread the gate can't bound a drop there. More attempts or tasks would resolve it."
    );
    expect(
      formatTieNotice({
        tieKind: 'too_few_attempts',
        tieAttempts: 3,
        tieMinAttempts: 8,
        marginPts: 10,
        reasons: [],
      })
    ).toBe(
      "Every attempt matched the baseline, but 3 attempts can't rule out a drop larger than 10 points. That needs ≥ 8."
    );
    // Exact E1+Q-4 (47f063b6) gate.py verbatim tie reasons pass through unchanged
    const gateMidTie =
      "No task changed. Task torch-fix sits mid-range (3/5 both times), and with no spread between tasks the gate can't bound a drop there. More attempts or tasks would resolve it.";
    const gateTooFew =
      "Every attempt matched the baseline, but 15 attempts can't rule out a drop larger than 10%. That needs >= 36. (all 15 equal-weight candidate attempts passed, so its average pass rate is at least 78% (97.5% one-sided AM-GM lower bound -21.8%))";
    expect(formatTieNotice({ reasons: [gateMidTie] })).toBe(gateMidTie);
    expect(formatTieNotice({ reasons: [gateTooFew] })).toBe(gateTooFew);

    // Integrity broken fail-closed on unknown Broken without stable-task attribution
    expect(isIntegrityBroken({ rung: 'broken', reasons: [], stableTasksBroken: [] }).integrityBroken).toBe(true);

    // extractMeasurementGroups groups only rows with measurement_group + suite_role
    const groups = extractMeasurementGroups([
      makeChild({ run_id: 'job-legacy', measurement_group: null, suite_role: null }),
      makeChild({ run_id: 'job-v1', measurement_group: 'grp-A', suite_role: 'value' }),
      makeChild({ run_id: 'job-g1', measurement_group: 'grp-A', suite_role: 'guard' }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].groupId).toBe('grp-A');
    expect(groups[0].children).toHaveLength(2);
  });
});
