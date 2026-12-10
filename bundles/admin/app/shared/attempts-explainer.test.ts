import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeAttemptsExplainer,
  computeMinAttemptsForSafe,
  DEFAULT_HYGIENE_MARGIN,
  evaluateMdeCaveat,
  GATE_Z_80,
  GATE_Z_95,
  HYGIENE_FLOOR_TRIALS,
  MDE_CAVEAT_SATURATED_SHARE,
  PLANNING_ESTIMATE_NOTE,
  TASKS_BEAT_ATTEMPTS_NOTE,
} from './attempts-explainer';
import { canonicalCostPreviewPayload, previewCost, type HistoryRow, type PriceEntry } from './cost-preview';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

describe('attempts-explainer math & hygiene floor', () => {
  it('computes tasks × attempts, planning ±range, smallest confirmable lift, hygiene floor, and explicit planning-estimate note', () => {
    // 10 tasks × 4 attempts = 40 per arm at p = 0.80:
    // SE = sqrt(2 * 0.8 * 0.2 / 40) = sqrt(0.008) = 0.0894427...
    // ±range = 1.959964 * SE * 100 = 17.53 -> 17.5 pts
    // approx MDE = (1.959964 + 0.841621) * SE * 100 = 25.06 -> 25.1 pts
    const res = computeAttemptsExplainer({
      tasks: 10,
      attempts: 4,
      basePassRate: 0.8,
    });
    expect(res).not.toBeNull();
    expect(res!.trialsPerArm).toBe(40);
    expect(res!.sizeLabel).toBe('10 tasks × 4 attempts = 40 per arm');
    expect(res!.suppressed).toBe(false);
    expect(res!.basePassRateSource).toBe('observed');
    expect(res!.basePassRatePct).toBe(80);
    expect(res!.rangeSource).toBe('normal_approx');
    expect(res!.expectedRangePts).toBe(17.5);
    expect(res!.approxMdePts).toBe(25.1);
    expect(res!.confirmableLiftPts).toBe(25.1);
    expect(res!.confirmableLiftSource).toBe('normal_approx');
    expect(res!.usesPlanningEstimate).toBe(true);
    expect(res!.planningEstimateNote).toBe(PLANNING_ESTIMATE_NOTE);
    expect(res!.planningEstimateNote).toBe(
      'planning estimate (normal approximation; assumes independent attempts at the base pass rate; ignores task differences)'
    );
    expect(res!.hygieneFloor).toBe(36);
    expect(res!.meetsHygieneFloor).toBe(true);
    expect(res!.hygieneLabel).toContain('40 ≥ 36');
    expect(res!.tasksBeatAttemptsNote).toBe(TASKS_BEAT_ATTEMPTS_NOTE);
    expect(res!.tasksBeatAttemptsNote).toContain('Adding tasks narrows the range faster than adding attempts.');
  });

  it('enforces the hygiene floor boundary at 36 (default margin 0.10) and raises it for tighter margins (72 at 0.05)', () => {
    expect(HYGIENE_FLOOR_TRIALS).toBe(36);
    expect(computeMinAttemptsForSafe(DEFAULT_HYGIENE_MARGIN)).toBe(36);
    expect(computeMinAttemptsForSafe(0.05)).toBe(72);

    const below36 = computeAttemptsExplainer({ tasks: 7, attempts: 5, basePassRate: 0.5 });
    expect(below36!.trialsPerArm).toBe(35);
    expect(below36!.meetsHygieneFloor).toBe(false);
    expect(below36!.hygieneLabel).toContain('Below hygiene floor (35 < 36');

    const at36 = computeAttemptsExplainer({ tasks: 9, attempts: 4, basePassRate: 0.5 });
    expect(at36!.trialsPerArm).toBe(36);
    expect(at36!.meetsHygieneFloor).toBe(true);
    expect(at36!.hygieneLabel).toContain('Hygiene floor met (36 ≥ 36');

    // Tighter suite margin (0.05 -> 72) raises the floor above 36.
    const below72 = computeAttemptsExplainer({ tasks: 14, attempts: 5, basePassRate: 0.5, margin: 0.05 });
    expect(below72!.trialsPerArm).toBe(70);
    expect(below72!.hygieneFloor).toBe(72);
    expect(below72!.meetsHygieneFloor).toBe(false);

    const at72 = computeAttemptsExplainer({ tasks: 18, attempts: 4, basePassRate: 0.5, margin: 0.05 });
    expect(at72!.trialsPerArm).toBe(72);
    expect(at72!.hygieneFloor).toBe(72);
    expect(at72!.meetsHygieneFloor).toBe(true);

    // Wider suite margin (0.20 -> 17) never lowers the hygiene floor below 36.
    const wideMargin = computeAttemptsExplainer({ tasks: 6, attempts: 5, basePassRate: 0.5, margin: 0.2 });
    expect(wideMargin!.hygieneFloor).toBe(36);
    expect(wideMargin!.meetsHygieneFloor).toBe(false);
  });

  it('MUST-2(a) & MUST-2(b): suppresses BOTH range and lift when suppressed, pairs measured CI with measured MDE post-run, and handles boundary/missing rates honestly', () => {
    // Post-run card with measured CI + measured MDE: uses gate's own CI (never mixes normal ±range with measured MDE).
    const postRunMeasured = computeAttemptsExplainer({
      tasks: 12,
      validTrials: 60,
      basePassRate: 0.75,
      measuredCiLow: -0.08,
      measuredCiHigh: 0.14,
      measuredMde: 0.142,
    });
    expect(postRunMeasured!.sizeLabel).toBe('12 tasks × 5 attempts = 60 per arm');
    expect(postRunMeasured!.rangeSource).toBe('measured_ci');
    expect(postRunMeasured!.measuredCiLowPts).toBe(-8.0);
    expect(postRunMeasured!.measuredCiHighPts).toBe(14.0);
    expect(postRunMeasured!.measuredHalfWidthPts).toBe(11.0);
    expect(postRunMeasured!.confirmableLiftPts).toBe(14.2);
    expect(postRunMeasured!.confirmableLiftSource).toBe('measured_mde');
    expect(postRunMeasured!.usesPlanningEstimate).toBe(false);
    expect(postRunMeasured!.planningEstimateNote).toBeNull();

    // Post-run card with measured MDE but missing CI: flags usesPlanningEstimate so UI separates & labels planning range.
    const measuredMdeNoCi = computeAttemptsExplainer({
      tasks: 12,
      validTrials: 60,
      basePassRate: 0.75,
      measuredMde: 0.142,
    });
    expect(measuredMdeNoCi!.rangeSource).toBe('normal_approx');
    expect(measuredMdeNoCi!.confirmableLiftSource).toBe('measured_mde');
    expect(measuredMdeNoCi!.usesPlanningEstimate).toBe(true);
    expect(measuredMdeNoCi!.planningEstimateNote).toBe(PLANNING_ESTIMATE_NOTE);

    // MUST-2(a): Suppressed run (Incomplete / replay-only) emits NEITHER range NOR confirmable lift (no fallthrough!).
    const suppressed = computeAttemptsExplainer({
      tasks: 12,
      validTrials: 60,
      basePassRate: 0.75,
      measuredCiLow: -0.08,
      measuredCiHigh: 0.14,
      measuredMde: 0.142,
      suppressMeasuredEffect: true,
    });
    expect(suppressed!.suppressed).toBe(true);
    expect(suppressed!.rangeSource).toBe('suppressed');
    expect(suppressed!.confirmableLiftSource).toBe('suppressed');
    expect(suppressed!.expectedRangePts).toBeNull();
    expect(suppressed!.measuredCiLowPts).toBeNull();
    expect(suppressed!.measuredCiHighPts).toBeNull();
    expect(suppressed!.measuredHalfWidthPts).toBeNull();
    expect(suppressed!.approxMdePts).toBeNull();
    expect(suppressed!.confirmableLiftPts).toBeNull();
    expect(suppressed!.usesPlanningEstimate).toBe(false);
    expect(suppressed!.planningEstimateNote).toBeNull();

    // Boundary pass rate (0 or 1) never prints ±0.0 pts.
    const boundary = computeAttemptsExplainer({ tasks: 10, attempts: 4, basePassRate: 1.0 });
    expect(boundary!.basePassRateSource).toBe('boundary');
    expect(boundary!.rangeSource).toBe('unavailable');
    expect(boundary!.expectedRangePts).toBeNull();
    expect(boundary!.confirmableLiftPts).toBeNull();
    expect(boundary!.confirmableLiftSource).toBe('unavailable');
    expect(boundary!.usesPlanningEstimate).toBe(false);

    // Missing base pass rate clearly labels worst-case 50% assumption + planning note.
    // 20 × 5 = 100 at p = 0.5 -> SE = sqrt(0.5/100) = 0.07071 -> ±13.9 pts, MDE 19.8 pts
    const noBase = computeAttemptsExplainer({ tasks: 20, attempts: 5, basePassRate: null });
    expect(noBase!.basePassRateSource).toBe('worst_case_50');
    expect(noBase!.rangeSource).toBe('worst_case_50');
    expect(noBase!.expectedRangePts).toBe(13.9);
    expect(noBase!.confirmableLiftPts).toBe(19.8);
    expect(noBase!.confirmableLiftSource).toBe('worst_case_50');
    expect(noBase!.usesPlanningEstimate).toBe(true);
    expect(noBase!.planningEstimateNote).toBe(PLANNING_ESTIMATE_NOTE);

    // Non-integer validTrials / tasks (when some trials were excluded) formats honestly.
    const partial = computeAttemptsExplainer({ tasks: 10, validTrials: 38, basePassRate: 0.6 });
    expect(partial!.sizeLabel).toBe('10 tasks × ~3.8 attempts (38 valid per arm)');
    expect(partial!.meetsHygieneFloor).toBe(true);

    // Missing both size inputs returns null cleanly.
    expect(computeAttemptsExplainer({ tasks: null, attempts: null, validTrials: null })).toBeNull();
  });

  it('reuses Q-4 MDE caveat logic (> 30% saturated at n >= 2) and falls back to gate reasons on older rows', () => {
    // 7 of 10 informative -> 3/10 = 30.0% saturated (NOT > 0.30) -> no caveat.
    const atBoundary = evaluateMdeCaveat({ cardInformativeTasks: '7 of 10' });
    expect(atBoundary).toEqual({
      active: false,
      informative: 7,
      total: 10,
      saturated: 3,
      message: null,
    });

    // 6 of 10 informative -> 4/10 = 40.0% saturated (> 0.30) -> caveat active.
    const triggered = evaluateMdeCaveat({ cardInformativeTasks: '6 of 10' });
    expect(triggered?.active).toBe(true);
    expect(triggered?.saturated).toBe(4);
    expect(triggered?.message).toContain(
      'MDE caveat: 4 of 10 tasks sat at 0/k or k/k on both arms (6 of 10 informative)'
    );

    // Single task (total < 2) does not fire Q-4 caveat (matches gate.py:1015).
    const singleTask = evaluateMdeCaveat({ cardInformativeTasks: '0 of 1' });
    expect(singleTask?.active).toBe(false);

    // Older row lacking card.informative_tasks reuses existing gate.py reason line verbatim.
    const legacy = evaluateMdeCaveat({
      cardInformativeTasks: null,
      reasons: [
        'pass@1 +2.0% on 10 tasks',
        'MDE caveat: 5 of 10 tasks sat at 0/k or k/k on both arms (5 of 10 informative); MDE and interval coverage may be misleading',
      ],
    });
    expect(legacy?.active).toBe(true);
    expect(legacy?.message).toContain('MDE caveat: 5 of 10 tasks sat at 0/k or k/k on both arms');
  });

  it('pins Z_95, Z_80, MDE caveat threshold (0.30), and boundary tie formula to Python gate.py and plan_suite.py', () => {
    const gatePy = fs.readFileSync(path.join(REPO_ROOT, 'evals/harbor/gate.py'), 'utf8');
    expect(gatePy).toContain(`Z_95, Z_80 = ${GATE_Z_95}, ${GATE_Z_80}`);
    expect(gatePy).toContain(`if sat / n > ${MDE_CAVEAT_SATURATED_SHARE.toFixed(2)}:`);

    const planSuitePy = fs.readFileSync(path.join(REPO_ROOT, 'evals/harbor/cap_harbor/plan_suite.py'), 'utf8');
    expect(planSuitePy).toContain('math.ceil(math.log(alpha / 2.0) / math.log(1.0 - margin))');
  });

  it('reuses cost_preview matched history for base_pass_rate without altering canonicalCostPreviewPayload', () => {
    const prices: Record<string, PriceEntry> = {
      'synthetic-model-a': { input: 2.0, cache_read: 0.2, output: 10.0, kind: 'fitted', source: 'fixture' },
    };
    const history: HistoryRow[] = [
      {
        model: 'cat.cap_gateway.coding_default',
        suite: 'suites/calibrated.yaml',
        destination_models: ['synthetic-model-a'],
        reward_valid: true,
        reward: 1,
        input_tokens: 100000,
        cache_tokens: 0,
        output_tokens: 10000,
        duration_sec: 100,
      },
      {
        model: 'cat.cap_gateway.coding_default',
        suite: 'suites/calibrated.yaml',
        destination_models: ['synthetic-model-a'],
        reward_valid: true,
        reward: 1,
        input_tokens: 100000,
        cache_tokens: 0,
        output_tokens: 10000,
        duration_sec: 100,
      },
      {
        model: 'cat.cap_gateway.coding_default',
        suite: 'suites/calibrated.yaml',
        destination_models: ['synthetic-model-a'],
        reward_valid: true,
        reward: 0,
        input_tokens: 100000,
        cache_tokens: 0,
        output_tokens: 10000,
        duration_sec: 100,
      },
      {
        model: 'cat.cap_gateway.coding_default',
        suite: 'suites/calibrated.yaml',
        destination_models: ['synthetic-model-a'],
        reward_valid: true,
        reward: 1,
        input_tokens: 100000,
        cache_tokens: 0,
        output_tokens: 10000,
        duration_sec: 100,
      },
    ];
    const preview = previewCost({
      tasks: 10,
      attempts: 4,
      model: 'cat.cap_gateway.coding_default',
      suite: 'suites/calibrated.yaml',
      prices,
      history,
    });
    expect(preview.base_pass_rate).toBe(0.75);
    expect(canonicalCostPreviewPayload(preview)).not.toContain('base_pass_rate');

    const explainer = computeAttemptsExplainer({
      tasks: preview.tasks,
      attempts: preview.attempts,
      basePassRate: preview.base_pass_rate,
    });
    expect(explainer!.basePassRatePct).toBe(75);
    expect(explainer!.basePassRateSource).toBe('observed');
    expect(explainer!.meetsHygieneFloor).toBe(true);
  });
});
