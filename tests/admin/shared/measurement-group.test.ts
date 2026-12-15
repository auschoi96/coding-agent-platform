import { describe, expect, it } from 'vitest';
import {
  GUARD_NO_BASELINE_TEXT,
  MISSING_ROSTER_WAITING_TEXT,
  ROSTER_DISAGREEMENT_WAITING_TEXT,
  combineGroupVerdicts,
  extractMeasurementGroups,
  formatDeltaInPoints,
  formatDiagnosticMove,
  formatGuardClearLine,
  formatTieNotice,
  isIntegrityBroken,
  isPlanCheckUnplanned,
  parseCardCostsMore,
  parsePlanCheckMismatchFields,
  rowHasCrossTimeCaveat,
  type MeasurementGroupChildRow,
} from '@app/shared/measurement-group';

function makeChild(overrides: Partial<MeasurementGroupChildRow> = {}): MeasurementGroupChildRow {
  return {
    run_id: 'job-1001',
    suite: 'suites/value-random-16.yaml',
    suite_role: 'value',
    measurement_group: 'grp-1',
    measurement_group_roles: 'value,guard,diagnostic',
    launch_mode: 'measure_first',
    pre_registered_claim: 'better',
    planned_power: '0.84',
    guard_catch_15pt: '0.82',
    false_approve_rate: '0.018',
    false_block_rate: '0.045',
    guard_false_alarm_rate: '0.045',
    sample_seed: '42',
    sample_draws: '1',
    verdict: 'improvement',
    card_verdict: 'safe',
    card_better: 'true',
    card_margin: '0.10',
    card_broken: 'no',
    card_broken_kinds: null,
    reasons: [],
    stable_tasks_broken: [],
    delta: 0.14,
    ci_low: 0.032,
    ci_high: 0.248,
    tasks: 16,
    valid_trials: 80,
    excluded_trials: 0,
    gated_at: '2026-12-03T18:00:00Z',
    ...overrides,
  };
}

describe('measurement-group (E8 v2/v3 pre-registered combination rule & 19:14Z D1–D8, G9)', () => {
  it('approves iff value passes pre-registered claim, guard is clear, roster is complete, and zero integrity Broken exist', () => {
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
        }),
        makeChild({
          run_id: 'job-d',
          suite: 'suites/targeted.yaml',
          suite_role: 'diagnostic',
          card_verdict: 'safe',
          card_better: 'true',
        }),
      ],
    });
    expect(res.status).toBe('approve');
    expect(res.canApprove).toBe(true);
    expect(res.rosterMissing).toBe(false);
    expect(res.claim).toBe('better');
    expect(res.launchMode).toBe('measure_first');
    expect(res.showCrossTimeCaveat).toBe(false);
    expect(res.falseApproveLabel).toBe('P(false approve) ≤ 1.8%');
    expect(res.falseBlockLabel).toBe('P(false block) ≈ 4.5%');
    expect(res.guardFalseAlarmLabel).toBe('Guard false-alarm rate ≈ 4.5%');
    expect(res.blockingReasons).toEqual([]);

    // Claim = 'better' refuses Safe (non-Better) value suite
    const safeOnBetterClaim = combineGroupVerdicts({
      groupId: 'grp-safe-fail',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: 'value',
          pre_registered_claim: 'better',
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
    });
    expect(safeOnBetterClaim.canApprove).toBe(false);
    expect(safeOnBetterClaim.status).toBe('blocked');

    // Claim = 'safe' approves Safe value suite
    const safeOnSafeClaim = combineGroupVerdicts({
      groupId: 'grp-safe-ok',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: 'value',
          pre_registered_claim: 'safe',
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
    });
    expect(safeOnSafeClaim.canApprove).toBe(true);
    expect(safeOnSafeClaim.status).toBe('approve');

    // G9: missing pre_registered_claim defaults to strict ('better'), so Safe alone is blocked
    const missingClaim = combineGroupVerdicts({
      groupId: 'grp-g9-default-claim',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: 'value',
          pre_registered_claim: null,
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
    });
    expect(missingClaim.claim).toBe('better');
    expect(missingClaim.canApprove).toBe(false);
    expect(missingClaim.status).toBe('blocked');
  });

  it('blocks on guard Worse and guard Broken; D6 fails closed on guard no_baseline and unknown', () => {
    const guardWorse = combineGroupVerdicts({
      groupId: 'grp-gw',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard' }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
          delta: -0.2,
          ci_low: -0.35,
          ci_high: -0.05,
          reasons: ['anchor task dropped'],
        }),
      ],
    });
    expect(guardWorse.canApprove).toBe(false);
    expect(guardWorse.status).toBe('blocked');
    expect(guardWorse.blockingReasons.some((r) => r.includes('Guard suite'))).toBe(true);

    // D6: guard with no_baseline fails closed
    const guardNoBaseline = combineGroupVerdicts({
      groupId: 'grp-gnb',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard' }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          verdict: 'no_baseline',
          card_verdict: 'incomplete',
          card_better: 'false',
        }),
      ],
    });
    expect(guardNoBaseline.canApprove).toBe(false);
    expect(guardNoBaseline.status).toBe('blocked');
    expect(guardNoBaseline.guardChild?.rung).toBe('no_baseline');
    expect(guardNoBaseline.blockingReasons).toContain(GUARD_NO_BASELINE_TEXT);

    // D6: guard with unknown rung fails closed
    const guardUnknown = combineGroupVerdicts({
      groupId: 'grp-gunk',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard' }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          verdict: 'unrecognized_state',
          card_verdict: null,
          card_better: null,
        }),
      ],
    });
    expect(guardUnknown.canApprove).toBe(false);
    expect(guardUnknown.status).toBe('blocked');
    expect(guardUnknown.guardChild?.rung).toBe('unknown');
    expect(guardUnknown.blockingReasons).toContain(GUARD_NO_BASELINE_TEXT);
  });

  it('D1: decides diagnostic Broken strictly from card.broken_kinds (all four kinds, crash+stable_task, and fail-closed on missing/unknown)', () => {
    // Gate verbatim reason strings for all four kinds
    const canaryReason = 'canary task-secret passed: canary must never pass';
    const hackReason = 'a hack in trial-99 (edited test file)';
    const crashReason = 'the harness failed in 3 of 5 trials (exit 137)';
    const stableReason = 'stable task extract-elf broke (0/5 vs 5/5)';

    // 1. canary -> blocks
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'canary' }).integrityBroken).toBe(true);
    // 2. hack -> blocks
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'hack' }).integrityBroken).toBe(true);
    // 2b. sandbox_void -> blocks unconditionally (Spec 1 Head 3; kills H3_M2)
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'sandbox_void' })).toEqual({
      integrityBroken: true,
      stableTaskBrokenOnly: false,
      brokenKinds: ['sandbox_void'],
    });
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'sandbox_void,stable_task' }).integrityBroken).toBe(
      true
    );
    // 3. crash (even with gate's exact "the harness failed in N of M trials" reason) -> blocks
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'crash' }).integrityBroken).toBe(true);
    // 4. crash + stable_task combination -> MUST block (not stable-task only!)
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'crash,stable_task' })).toEqual({
      integrityBroken: true,
      stableTaskBrokenOnly: false,
      brokenKinds: ['crash', 'stable_task'],
    });
    // 5. stable_task ONLY -> does not block on diagnostic
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'stable_task' })).toEqual({
      integrityBroken: false,
      stableTaskBrokenOnly: true,
      brokenKinds: ['stable_task'],
    });
    // 6. Missing, empty, or unknown card.broken_kinds -> fail closed (blocks!)
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: null }).integrityBroken).toBe(true);
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: '' }).integrityBroken).toBe(true);
    expect(isIntegrityBroken({ rung: 'broken', cardBrokenKinds: 'stable_task,unknown_kind' }).integrityBroken).toBe(
      true
    );

    const checkDiag = (kinds: string | null, reasons: string[]) =>
      combineGroupVerdicts({
        groupId: 'grp-d1',
        rows: [
          makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,diagnostic' }),
          makeChild({
            run_id: 'job-d',
            suite_role: 'diagnostic',
            measurement_group_roles: 'value,diagnostic',
            verdict: 'regression',
            card_verdict: 'broken',
            card_better: 'false',
            card_broken_kinds: kinds,
            reasons,
            stable_tasks_broken: kinds?.includes('stable_task') ? ['extract-elf'] : [],
          }),
        ],
      });

    expect(checkDiag('canary', [canaryReason]).canApprove).toBe(false);
    expect(checkDiag('hack', [hackReason]).canApprove).toBe(false);
    expect(checkDiag('sandbox_void', ['sandbox exploit voided run']).canApprove).toBe(false);
    expect(checkDiag('sandbox_void', ['sandbox exploit voided run']).status).toBe('blocked');
    expect(checkDiag('crash', [crashReason]).canApprove).toBe(false);
    expect(checkDiag('crash,stable_task', [crashReason, stableReason]).canApprove).toBe(false);
    expect(checkDiag(null, [stableReason]).canApprove).toBe(false);
    expect(checkDiag('stable_task', [stableReason]).canApprove).toBe(true);
    expect(checkDiag('stable_task', [stableReason]).diagnosticChild?.stableTaskBrokenOnly).toBe(true);

    // Diagnostic-only Better NEVER approves (No decision)
    const diagOnly = combineGroupVerdicts({
      groupId: 'grp-diag-only',
      rows: [
        makeChild({
          run_id: 'job-d',
          suite_role: 'diagnostic',
          measurement_group_roles: 'diagnostic',
          card_verdict: 'safe',
          card_better: 'true',
        }),
      ],
    });
    expect(diagOnly.canApprove).toBe(false);
    expect(diagOnly.status).toBe('no_decision');
  });

  it('D2: enforces no-peeking (missing measurement_group_roles roster fails closed; missing expected child waits; Incomplete blocks group)', () => {
    // Missing measurement_group_roles with gated value Better -> NEVER approve
    const missingRoster = combineGroupVerdicts({
      groupId: 'grp-no-roster',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: null,
          card_verdict: 'safe',
          card_better: 'true',
        }),
      ],
    });
    expect(missingRoster.canApprove).toBe(false);
    expect(missingRoster.status).toBe('running');
    expect(missingRoster.rosterMissing).toBe(true);
    expect(missingRoster.blockingReasons).toContain(MISSING_ROSTER_WAITING_TEXT);

    // Roster says value,guard but guard row hasn't landed yet -> waiting
    const waitingForGuard = combineGroupVerdicts({
      groupId: 'grp-wait-guard',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: 'value,guard',
          card_verdict: 'safe',
          card_better: 'true',
        }),
      ],
    });
    expect(waitingForGuard.canApprove).toBe(false);
    expect(waitingForGuard.status).toBe('running');
    expect(waitingForGuard.rosterMissing).toBe(false);
    expect(waitingForGuard.runningRoles).toEqual(['guard']);

    // Any Incomplete child makes entire group Incomplete
    const incomplete = combineGroupVerdicts({
      groupId: 'grp-inc',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard' }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
        }),
      ],
    });
    expect(incomplete.status).toBe('incomplete');
    expect(incomplete.canApprove).toBe(false);
  });

  it('D3, D5, D7, D8: structured tie notices in points, not-recorded error rates, missing launch_mode cross-time caveat, and costs-more prefix rule', () => {
    // D3: one pinned text per kind from structured card.tie_* labels, NEVER parsing prose
    expect(
      formatTieNotice({
        tieKind: 'mid',
        tieTask: 'task-alpha',
        tieScore: '3/5',
      })
    ).toBe(
      "No task changed. Task task-alpha sits mid-range (3/5 both times), and with no spread between tasks the gate can't bound a drop there. More attempts or tasks would resolve it."
    );
    expect(
      formatTieNotice({
        tieKind: 'too_few',
        tieN: '15',
        tieNMin: '36',
        tieMarginPoints: '10',
      })
    ).toBe(
      "Every attempt matched the baseline, but 15 attempts can't rule out a drop larger than 10 points. That needs ≥ 36."
    );
    // Without structured tie labels, formatTieNotice returns null (never parses prose)
    expect(formatTieNotice({ tieKind: null, tieTask: null })).toBeNull();

    // D5 + D7: missing error rates show "not recorded" (no hard-coded fallback percentages) & missing launch_mode flags cross-time
    const unrecorded = combineGroupVerdicts({
      groupId: 'grp-d5-d7',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: 'value,guard',
          launch_mode: null,
          false_approve_rate: null,
          false_block_rate: null,
          guard_false_alarm_rate: null,
        }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          launch_mode: null,
          false_approve_rate: null,
          false_block_rate: null,
          guard_false_alarm_rate: null,
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
    });
    expect(unrecorded.falseApproveLabel).toBe('P(false approve): not recorded');
    expect(unrecorded.falseBlockLabel).toBe('P(false block): not recorded');
    expect(unrecorded.guardFalseAlarmLabel).toBe('Guard false-alarm rate: not recorded');
    expect(unrecorded.rejectHelpfulLabel).toBe('P(reject | helpful): not recorded');
    expect(unrecorded.launchMode).toBe('unknown');
    expect(unrecorded.showCrossTimeCaveat).toBe(true);

    // D8: only parts prefixed "costs more:" count as Costs more; other token notes stay neutral
    const neutralMsg = "Input tokens per trial: +17.0% (95% CI [lo, hi]); a rise past +10% isn't confirmed.";
    expect(parseCardCostsMore(neutralMsg)).toEqual({
      costsMoreReason: null,
      neutralTokenNote: neutralMsg,
    });
    expect(parseCardCostsMore(`costs more: +22% input tokens; ${neutralMsg}`)).toEqual({
      costsMoreReason: '+22% input tokens',
      neutralTokenNote: neutralMsg,
    });
    expect(parseCardCostsMore('no rise in input tokens per trial')).toEqual({
      costsMoreReason: null,
      neutralTokenNote: 'no rise in input tokens per trial',
    });

    // Formatting invariants: points (never %), diagnostic never "improved", guard clear never "Safe", >10% invalid warning
    expect(formatDeltaInPoints(0.14, 0.032, 0.248)).toBe('+14.0 points [+3.2, +24.8]');
    expect(formatDiagnosticMove(0.12, 0.02, 0.22)).toBe('Moved (+12.0 points [+2.0, +22.0])');
    expect(formatDiagnosticMove(0.05, -0.04, 0.14)).toBe('No detectable move (+5.0 points [-4.0, +14.0])');
    expect(formatGuardClearLine(0.82)).toBe(
      'no breakage detected (catches a 15-point easy-task drop about 82% of the time)'
    );
    expect(formatGuardClearLine(0.82)).not.toMatch(/\bSafe\b/i);

    const groups = extractMeasurementGroups([
      makeChild({ run_id: 'job-legacy', measurement_group: null, suite_role: null }),
      makeChild({
        run_id: 'job-v1',
        measurement_group: 'grp-A',
        suite_role: 'value',
        measurement_group_roles: 'value,guard',
      }),
      makeChild({
        run_id: 'job-g1',
        measurement_group: 'grp-A',
        suite_role: 'guard',
        measurement_group_roles: 'value,guard',
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].groupId).toBe('grp-A');
    expect(groups[0].children).toHaveLength(2);
  });

  it('19:33Z rule 3: shows cross-time caveat strictly when card.cross_time_caveat is present OR launch_mode is missing', () => {
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: 'true', launch_mode: 'on_change' })).toBe(true);
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: 'true', launch_mode: 'measure_first' })).toBe(true);
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: null, launch_mode: null })).toBe(true);
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: null, launch_mode: '   ' })).toBe(true);
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: null, launch_mode: 'measure_first' })).toBe(false);
    // Not derived from launch_mode when card.cross_time_caveat is absent
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: null, launch_mode: 'on_change' })).toBe(false);
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: 'false', launch_mode: 'measure_first' })).toBe(false);
    expect(rowHasCrossTimeCaveat({ card_cross_time_caveat: 'false', launch_mode: null })).toBe(true);
  });

  it('20:10Z polish: takes union of rosters across rows and fails closed to Waiting when any two rosters disagree', () => {
    // Union: first row missing roster, second row carries 'value,guard' -> uses union ['value', 'guard'] and approves when both are present
    const unionFromLaterRow = combineGroupVerdicts({
      groupId: 'grp-union-later',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: null,
          card_verdict: 'safe',
          card_better: 'true',
        }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
    });
    expect(unionFromLaterRow.status).toBe('approve');
    expect(unionFromLaterRow.canApprove).toBe(true);
    expect(unionFromLaterRow.rosterDisagreed).toBe(false);

    // Same roster in different order agrees
    const sameSetDifferentOrder = combineGroupVerdicts({
      groupId: 'grp-order',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard' }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'guard,value',
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
    });
    expect(sameSetDifferentOrder.status).toBe('approve');
    expect(sameSetDifferentOrder.canApprove).toBe(true);
    expect(sameSetDifferentOrder.rosterDisagreed).toBe(false);

    // Disagreement: two rows report different rosters ('value' vs 'value,guard') -> fail closed to Waiting, NEVER approve!
    const disagreed = combineGroupVerdicts({
      groupId: 'grp-disagree',
      rows: [
        makeChild({
          run_id: 'job-v',
          suite_role: 'value',
          measurement_group_roles: 'value',
          card_verdict: 'safe',
          card_better: 'true',
        }),
        makeChild({
          run_id: 'job-g',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
    });
    expect(disagreed.status).toBe('running');
    expect(disagreed.canApprove).toBe(false);
    expect(disagreed.rosterDisagreed).toBe(true);
    expect(disagreed.blockingReasons).toContain(ROSTER_DISAGREEMENT_WAITING_TEXT);
  });
});

describe("WP0.6 plan record: card.plan_check refuses a value run that doesn't match its pre-registered plan", () => {
  const roster = { measurement_group_roles: 'value,guard' };
  const guard = makeChild({
    run_id: 'job-g',
    suite: 'suites/guard.yaml',
    suite_role: 'guard',
    card_verdict: 'safe',
    card_better: 'false',
    ...roster,
  });

  it('a mismatch cannot approve, whatever the value run read, and the reason names the fields', () => {
    const clean = combineGroupVerdicts({
      groupId: 'grp-plan',
      rows: [makeChild({ ...roster, card_plan_check: 'ok:16/16' }), guard],
    });
    expect(clean.canApprove).toBe(true);

    const mismatched = combineGroupVerdicts({
      groupId: 'grp-plan',
      rows: [makeChild({ ...roster, card_plan_check: 'mismatch:claim,margin' }), guard],
    });
    expect(mismatched.canApprove).toBe(false);
    expect(mismatched.status).toBe('blocked');
    expect(mismatched.blockingReasons).toContain(
      "Value suite (job-1001) doesn't match its pre-registered plan (claim, margin)"
    );
    expect(mismatched.valueChild?.planMismatchFields).toEqual(['claim', 'margin']);
    expect(mismatched.valueChild?.planCheck).toBe('mismatch:claim,margin');
  });

  it('none, a missing label and a short run do not block (a short run keeps its power caveat)', () => {
    for (const planCheck of [null, undefined, 'none', 'short:30/60']) {
      const res = combineGroupVerdicts({
        groupId: 'grp-plan',
        rows: [makeChild({ ...roster, card_plan_check: planCheck }), guard],
      });
      expect(res.canApprove, String(planCheck)).toBe(true);
      expect(res.valueChild?.planMismatchFields, String(planCheck)).toEqual([]);
    }
  });

  it('parses only mismatch labels into field names', () => {
    expect(parsePlanCheckMismatchFields('mismatch:measure,claim')).toEqual(['measure', 'claim']);
    expect(parsePlanCheckMismatchFields('mismatch:record')).toEqual(['record']);
    for (const raw of ['ok:16/16', 'none', 'short:3/60', '', null, undefined]) {
      expect(parsePlanCheckMismatchFields(raw), String(raw)).toEqual([]);
    }
  });

  it('v3.7: unplanned (no pre-registered claim) cannot approve and reads as not a planned measurement, never a mismatch', () => {
    const res = combineGroupVerdicts({
      groupId: 'grp-plan',
      rows: [makeChild({ ...roster, card_plan_check: 'unplanned' }), guard],
    });
    expect(res.canApprove).toBe(false);
    expect(res.status).toBe('blocked');
    expect(res.blockingReasons).toContain('Not a planned measurement: the value suite run has no pre-registered claim');
    expect(res.blockingReasons.join(' ')).not.toMatch(/mismatch|doesn't match/);
    expect(res.valueChild?.planUnplanned).toBe(true);
    expect(res.valueChild?.planMismatchFields).toEqual([]);
    expect(isPlanCheckUnplanned('unplanned')).toBe(true);
    expect(isPlanCheckUnplanned('mismatch:claim')).toBe(false);
    expect(isPlanCheckUnplanned(null)).toBe(false);
  });
});
