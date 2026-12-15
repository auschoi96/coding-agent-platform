import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_ARM_NAME_CHARS, MAX_REASON_CHARS } from '@app/shared/action-types';
import {
  buildShakedownVariant,
  evaluatePilotRecommendation,
  formatSkipPilotReason,
  hasContinuousMetricInMetricsJson,
  isPilotTrialIntegrityValid,
  isShakedownVariant,
  MAX_SHAKEDOWN_VARIANT_CHARS,
  PILOT_NO_AUTO_DROP_NOTE,
  summarizePilotTaskReadout,
} from '@app/shared/pilot-shakedown';

// Mirror of broker.ts:84 VARIANT_RE so buildShakedownVariant is always broker-accepted.
const BROKER_VARIANT_RE = /^[a-z0-9][a-z0-9._:@/+-]{0,79}$/;

describe('pilot-shakedown helpers', () => {
  it('formats shakedown-<suite-slug>-<UTC date> matching broker VARIANT_RE and gate non-baseline prefix', () => {
    const fixedDate = new Date('2026-12-09T23:59:59Z');
    const v = buildShakedownVariant('envs/prod/suites/Structure_Pred.v2.yaml', fixedDate);
    expect(MAX_SHAKEDOWN_VARIANT_CHARS).toBe(35);
    expect(v).toBe('shakedown-structure-pred-2026-12-09');
    expect(v.length).toBeLessThanOrEqual(MAX_SHAKEDOWN_VARIANT_CHARS);
    expect(BROKER_VARIANT_RE.test(v)).toBe(true);
    expect(isShakedownVariant(v)).toBe(true);

    // Long suite name is truncated cleanly within 35 chars (slug <= 14) without trailing hyphen,
    // so arms.py:76 `f"{variant}+arm:{name}"` with a max-length 40-char arm name fits within 80 chars!
    const longSuite = `envs/prod/suites/${'structure-prediction-benchmark-'.repeat(5)}.yaml`;
    const vLong = buildShakedownVariant(longSuite, fixedDate);
    expect(vLong.length).toBeLessThanOrEqual(35);
    expect(vLong.endsWith('-2026-12-09')).toBe(true);
    expect(vLong.includes('--2026-12-09')).toBe(false);
    expect(BROKER_VARIANT_RE.test(vLong)).toBe(true);
    const longestArmName = `c${'a'.repeat(MAX_ARM_NAME_CHARS - 1)}`;
    const combinedArmVariant = `${vLong}+arm:${longestArmName}`;
    expect(combinedArmVariant.length).toBeLessThanOrEqual(80);
    expect(BROKER_VARIANT_RE.test(combinedArmVariant)).toBe(true);

    // Empty / punctuation-only suite falls back cleanly to "suite".
    expect(buildShakedownVariant('///---.yaml', fixedDate)).toBe('shakedown-suite-2026-12-09');
  });

  it('recognizes shakedown and shakedown-* variants case-insensitively and rejects non-shakedown variants', () => {
    expect(isShakedownVariant('shakedown')).toBe(true);
    expect(isShakedownVariant('shakedown-structure-pred-2026-12-09')).toBe(true);
    expect(isShakedownVariant('SHAKEDOWN-custom')).toBe(true);
    expect(isShakedownVariant('candidate')).toBe(false);
    expect(isShakedownVariant('my-shakedown')).toBe(false);
    expect(isShakedownVariant('')).toBe(false);
    expect(isShakedownVariant(null)).toBe(false);
    expect(isShakedownVariant(undefined)).toBe(false);
  });

  it('detects continuous metrics in tests/metrics.json (object-keyed, array, or wrapped) and fails soft', () => {
    const structurePredMetrics = JSON.stringify({
      rmsd_angstrom: {
        description: 'Backbone RMSD in Angstroms',
        kind: 'continuous',
        direction: 'lower_is_better',
        source: 'collector',
        range: [0, 50],
        unit: 'Å',
      },
      valid_structure: {
        description: 'Output parses as valid PDB',
        kind: 'gating',
        tests: ['test_valid_pdb'],
      },
    });
    expect(hasContinuousMetricInMetricsJson(structurePredMetrics)).toBe(true);

    const binaryOnlyMetrics = JSON.stringify({
      valid_structure: {
        description: 'Output parses as valid PDB',
        kind: 'gating',
        tests: ['test_valid_pdb'],
      },
      clash_notes: {
        description: 'Steric clash fraction',
        kind: 'side',
        tests: ['test_clashes'],
      },
    });
    expect(hasContinuousMetricInMetricsJson(binaryOnlyMetrics)).toBe(false);

    // Array and wrapped shapes + fail-soft inputs
    expect(hasContinuousMetricInMetricsJson(JSON.stringify([{ name: 'tm_score', kind: 'continuous' }]))).toBe(true);
    expect(hasContinuousMetricInMetricsJson(JSON.stringify({ metrics: [{ kind: 'CONTINUOUS' }] }))).toBe(true);
    expect(hasContinuousMetricInMetricsJson('not valid json {')).toBe(false);
    expect(hasContinuousMetricInMetricsJson('')).toBe(false);
    expect(hasContinuousMetricInMetricsJson(null)).toBe(false);
  });

  it('keeps pilot OFF by default for curated binary suites and recommends ON only for continuous metrics or value suites', () => {
    // Curated binary suite (guard or unlabeled): OFF by default.
    expect(
      evaluatePilotRecommendation({
        suiteInfo: { hasContinuousMetrics: false, profile: null },
      })
    ).toEqual({ recommended: false, reasons: [] });
    expect(
      evaluatePilotRecommendation({
        suiteInfo: { hasContinuousMetrics: false, profile: { suite_role: 'guard' } },
      })
    ).toEqual({ recommended: false, reasons: [] });
    expect(
      evaluatePilotRecommendation({
        suiteInfo: { hasContinuousMetrics: false, profile: { suite_role: 'diagnostic' } },
      })
    ).toEqual({ recommended: false, reasons: [] });

    // Continuous metrics suite -> recommended ON.
    const contRec = evaluatePilotRecommendation({
      suiteInfo: { hasContinuousMetrics: true, profile: null },
    });
    expect(contRec.recommended).toBe(true);
    expect(contRec.reasons).toContain('suite declares continuous metrics');

    // Population value suite -> recommended ON.
    const valRec = evaluatePilotRecommendation({
      suiteInfo: { hasContinuousMetrics: false, profile: { suite_role: 'value' } },
    });
    expect(valRec.recommended).toBe(true);
    expect(valRec.reasons).toContain('population value suite');

    // Group with only guard binary suite -> OFF; group with value suite -> ON.
    expect(
      evaluatePilotRecommendation({
        groupSuites: [{ role: 'guard', suiteInfo: { hasContinuousMetrics: false, profile: { suite_role: 'guard' } } }],
      }).recommended
    ).toBe(false);
    expect(
      evaluatePilotRecommendation({
        groupSuites: [
          { role: 'value', suiteInfo: { hasContinuousMetrics: false, profile: { suite_role: 'value' } } },
          { role: 'guard', suiteInfo: { hasContinuousMetrics: false, profile: { suite_role: 'guard' } } },
        ],
      }).recommended
    ).toBe(true);
  });

  it('formats skip-pilot audit reason without double prefix and within MAX_REASON_CHARS', () => {
    expect(formatSkipPilotReason('  already shakedown tested  ')).toBe('skip-pilot: already shakedown tested');
    expect(formatSkipPilotReason('skip-pilot: already verified')).toBe('skip-pilot: already verified');
    expect(formatSkipPilotReason('   ')).toBe('');
    const huge = formatSkipPilotReason('x'.repeat(300));
    expect(huge.length).toBeLessThanOrEqual(MAX_REASON_CHARS);
    expect(huge.startsWith('skip-pilot: ')).toBe(true);
  });

  it('summarizes multi-arm pilot readout with aced/failed advisories and never auto-drops any task', () => {
    const summary = summarizePilotTaskReadout(
      [
        // Aced by every arm (100% on both current and cand-fold-v2)
        {
          run_id: 'job-900',
          comparison: 'job-900',
          arm: 'current',
          task_name: 'fold-helix-easy',
          pass_count: 3,
          trial_count: 3,
        },
        {
          run_id: 'job-900-cand-fold-v2',
          comparison: 'job-900',
          arm: 'cand-fold-v2',
          task_name: 'fold-helix-easy',
          pass_count: 3,
          trial_count: 3,
        },
        // Failed by every arm (0% on both arms)
        {
          run_id: 'job-900',
          comparison: 'job-900',
          arm: 'current',
          task_name: 'fold-knot-hard',
          pass_count: 0,
          trial_count: 3,
        },
        {
          run_id: 'job-900-cand-fold-v2',
          comparison: 'job-900',
          arm: 'cand-fold-v2',
          task_name: 'fold-knot-hard',
          pass_count: 0,
          trial_count: 3,
        },
        // Discriminating task (current 1/3, candidate 3/3) -> NO flag!
        {
          run_id: 'job-900',
          comparison: 'job-900',
          arm: 'current',
          task_name: 'fold-beta-sheet',
          pass_count: 1,
          trial_count: 3,
        },
        {
          run_id: 'job-900-cand-fold-v2',
          comparison: 'job-900',
          arm: 'cand-fold-v2',
          task_name: 'fold-beta-sheet',
          pass_count: 3,
          trial_count: 3,
        },
        // Partial coverage (only current ran, candidate missing) -> must NOT falsely flag aced/failed every arm!
        {
          run_id: 'job-900',
          comparison: 'job-900',
          arm: 'current',
          task_name: 'fold-partial-arm',
          pass_count: 2,
          trial_count: 2,
        },
        // Unrelated run must be ignored
        {
          run_id: 'job-999',
          comparison: 'job-999',
          arm: 'current',
          task_name: 'unrelated-task',
          pass_count: 1,
          trial_count: 1,
        },
      ],
      { selectedRunId: 'job-900-cand-fold-v2', comparisonId: 'job-900' }
    );

    // current arm always listed first
    expect(summary.arms).toEqual(['current', 'cand-fold-v2']);
    // All 4 tasks kept — zero auto-dropping!
    expect(summary.tasks.map((t) => t.taskName)).toEqual([
      'fold-beta-sheet',
      'fold-helix-easy',
      'fold-knot-hard',
      'fold-partial-arm',
    ]);
    expect(summary.acedCount).toBe(1);
    expect(summary.failedCount).toBe(1);

    const byName = new Map(summary.tasks.map((t) => [t.taskName, t]));
    expect(byName.get('fold-helix-easy')?.flag).toBe('aced_all_arms');
    expect(byName.get('fold-helix-easy')?.flagLabel).toBe('aced by every arm');
    expect(byName.get('fold-knot-hard')?.flag).toBe('failed_all_arms');
    expect(byName.get('fold-knot-hard')?.flagLabel).toBe('failed by every arm');
    expect(byName.get('fold-beta-sheet')?.flag).toBeNull();
    expect(byName.get('fold-partial-arm')?.flag).toBeNull();
    expect(PILOT_NO_AUTO_DROP_NOTE).toContain('no task is auto-dropped');
  });

  it('pins eval_pilot_task_rates.obo.sql shakedown scoping, integrity filters, and zero LATERAL VIEW', () => {
    const sqlPath = path.resolve(process.cwd(), 'config/queries/eval_pilot_task_rates.obo.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toMatch(/LOWER\(COALESCE\(lg\.variant,\s*''\)\)\s*=\s*'shakedown'/);
    expect(sql).toMatch(/LOWER\(COALESCE\(lg\.variant,\s*''\)\)\s*LIKE\s*'shakedown-%'/);
    // MUST: missing integrity key in rewards map MUST be counted (only integrity == 0 is a failure, matching gate.py:2729).
    expect(sql).toMatch(/COALESCE\(try_element_at\(t\.rewards,\s*'integrity'\),\s*1\)\s*<>\s*0/);
    expect(sql).not.toMatch(/COALESCE\(try_element_at\(t\.rewards,\s*'integrity'\),\s*0\)\s*=\s*1/);

    expect(isPilotTrialIntegrityValid({ reward: 1 })).toBe(true);
    expect(isPilotTrialIntegrityValid({ reward: 1, integrity: 1 })).toBe(true);
    expect(isPilotTrialIntegrityValid({ reward: 1, integrity: 0 })).toBe(false);
    expect(sql).toContain('t.reward_valid = true');
    expect(sql).toContain("COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0");
    expect(sql).toContain("COALESCE(li.verdict, '') <> 'hack'");
    expect(sql).not.toMatch(/LATERAL\s+VIEW/i);
  });
});
