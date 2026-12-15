import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DISCARD_DRAFT_BASELINE_LABEL,
  PROMOTE_BASELINE_LOCK_NOTICE,
  canonicalMetricSpecSha256,
  evaluateLockedMetricChanges,
  evaluateSuiteMetricLock,
  formatPythonFloatJson,
  parseAcceptedYamlEntries,
  parseMetricsJsonDeclarations,
  removeRunIdsFromAcceptedYaml,
  suggestNextMetricVersionName,
  validateMetricUnit,
} from '@app/shared/metric-lock';

function findPythonBin(): string {
  const candidates = [
    process.env.CAP_HARBOR_PYTHON,
    path.join(os.homedir(), '.cap-dev/.venv-evals-v026/bin/python'),
    '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
    '/opt/anaconda3/bin/python',
    'python3',
  ].filter((c): c is string => Boolean(c));
  for (const bin of candidates) {
    if (bin === 'python3' || fs.existsSync(bin)) return bin;
  }
  return 'python3';
}

describe('shared/metric-lock', () => {
  it('canonicalMetricSpecSha256 matches Python hashlib + json.dumps(sort_keys=True, separators=(",", ":")) byte-for-byte', () => {
    const cases: Array<{ name: string; spec: Record<string, unknown> }> = [
      { name: 'accuracy', spec: { kind: 'gating', direction: 'higher_is_better', range: [0, 1], unit: null } },
      { name: 'latency_ms', spec: { kind: 'side', direction: 'lower_is_better', range: [0, 5000.5], unit: 'ms' } },
      {
        name: 'cost_usd',
        spec: { kind: 'continuous', direction: 'lower_is_better', range_min: 0, range_max: 25, unit: 'USD' },
      },
      { name: 'temp_c', spec: { kind: 'side', direction: 'lower_is_better', range: [-10, 100], unit: '°C' } },
      { name: 'tiny_err', spec: { kind: 'continuous', direction: 'lower_is_better', range: [1e-7, 1e-5], unit: null } },
      { name: 'huge_16', spec: { kind: 'continuous', direction: 'higher_is_better', range: [0, 1e16], unit: null } },
      { name: 'huge_17', spec: { kind: 'continuous', direction: 'higher_is_better', range: [0, 1e17], unit: null } },
      { name: 'neg_sci', spec: { kind: 'side', direction: 'higher_is_better', range: [-1e16, -1e-5], unit: 'u' } },
      {
        name: 'boundary_fixed',
        spec: { kind: 'side', direction: 'higher_is_better', range: [1e-4, 1e15], unit: null },
      },
      {
        name: 'extreme_sci',
        spec: { kind: 'continuous', direction: 'higher_is_better', range: [1e-100, 1e100], unit: null },
      },
    ];

    const pyBin = findPythonBin();
    const pyOut = execFileSync(
      pyBin,
      [
        '-c',
        `import hashlib, json, sys
cases = json.loads(sys.argv[1])
out = []
for c in cases:
    s = c["spec"]
    rng = s.get("range")
    lo = float(rng[0]) if rng is not None else float(s.get("range_min", 0.0))
    hi = float(rng[1]) if rng is not None else float(s.get("range_max", 1.0))
    canonical = {
        "direction": s.get("direction", "higher_is_better"),
        "kind": s.get("kind", "gating"),
        "name": c["name"],
        "range_max": hi,
        "range_min": lo,
        "unit": s.get("unit"),
    }
    raw = json.dumps(canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    out.append(hashlib.sha256(raw).hexdigest())
print(json.dumps(out))`,
        JSON.stringify(cases),
      ],
      { encoding: 'utf8' }
    );
    const pyHashes = JSON.parse(pyOut.trim()) as string[];
    for (let i = 0; i < cases.length; i++) {
      expect(canonicalMetricSpecSha256(cases[i].name, cases[i].spec)).toBe(pyHashes[i]);
    }

    // Also pin formatPythonFloatJson directly against Python json.dumps(float(v)) across threshold boundaries
    const floatSamples = [
      0, 1, -1, 1.5, 1e-4, 9.9999e-5, 1e-5, 1.23e-5, 1e-6, 1e-7, 1e-100, 1e15, 1e16, 1.23e16, 1e17, 1e20, 1e21, 1e100,
      -1e-5, -1e16,
    ];
    const pyFloats = JSON.parse(
      execFileSync(
        pyBin,
        [
          '-c',
          'import json, sys; print(json.dumps([json.dumps(float(v)) for v in json.loads(sys.argv[1])]))',
          JSON.stringify(floatSamples),
        ],
        { encoding: 'utf8' }
      ).trim()
    ) as string[];
    for (let i = 0; i < floatSamples.length; i++) {
      expect(formatPythonFloatJson(floatSamples[i])).toBe(pyFloats[i]);
    }
  });

  it('rejects forbidden Unicode control/unassigned characters in metric units', () => {
    expect(validateMetricUnit('ms')).toBe('ms');
    expect(validateMetricUnit(null)).toBeNull();
    expect(() => validateMetricUnit('   ')).toThrow(/empty/i);
    expect(() => validateMetricUnit('a\u0007b')).toThrow(/control/i);
    expect(() => validateMetricUnit('x\u0378y')).toThrow(/control|format/i);
  });

  it('evaluates unlocked, locked_baseline_unlinked (discardable), and locked_change_set (non-discardable) states', () => {
    const metrics = parseMetricsJsonDeclarations(
      JSON.stringify({
        schema_version: 2,
        metrics: {
          latency_ms: { kind: 'side', direction: 'lower_is_better', range: [0, 5000], unit: 'ms' },
        },
      })
    );
    expect(metrics).toHaveLength(1);

    const unlocked = evaluateSuiteMetricLock({
      acceptedBaselineRunIds: [],
      linkedChangeIds: [],
      lockedMetrics: metrics,
    });
    expect(unlocked.status).toBe('unlocked');
    expect(unlocked.locked).toBe(false);
    expect(unlocked.canDiscardDraftBaseline).toBe(false);

    const unlinked = evaluateSuiteMetricLock({
      acceptedBaselineRunIds: ['job-1001'],
      linkedChangeIds: [],
      lockedMetrics: metrics,
    });
    expect(unlinked.status).toBe('locked_baseline_unlinked');
    expect(unlinked.locked).toBe(true);
    expect(unlinked.canDiscardDraftBaseline).toBe(true);

    const linked = evaluateSuiteMetricLock({
      acceptedBaselineRunIds: ['job-1001'],
      linkedChangeIds: ['chg-model-upgrade-1'],
      lockedMetrics: metrics,
    });
    expect(linked.status).toBe('locked_change_set');
    expect(linked.locked).toBe(true);
    expect(linked.canDiscardDraftBaseline).toBe(false);
  });

  it('flags changed metric declarations on a locked suite as creating a new metric version with its own history', () => {
    const lockedMetrics = parseMetricsJsonDeclarations(
      JSON.stringify({
        schema_version: 2,
        metrics: {
          latency_ms: { kind: 'side', direction: 'lower_is_better', range: [0, 5000], unit: 'ms' },
          score_v2: { kind: 'continuous', direction: 'higher_is_better', range: [0, 1], unit: null },
        },
      })
    );
    const lock = evaluateSuiteMetricLock({
      acceptedBaselineRunIds: ['job-2001'],
      linkedChangeIds: ['chg-1'],
      lockedMetrics,
    });

    // Identical declaration -> unchanged
    const sameEval = evaluateLockedMetricChanges(lock, lockedMetrics);
    expect(sameEval.requiresNewVersion).toBe(false);
    expect(sameEval.changes.every((c) => c.outcome === 'unchanged')).toBe(true);

    // Changed range on latency_ms and score_v2 -> new_metric_version latency_ms_v2 & score_v3
    const changed = parseMetricsJsonDeclarations(
      JSON.stringify({
        schema_version: 2,
        metrics: {
          latency_ms: { kind: 'side', direction: 'lower_is_better', range: [0, 10000], unit: 'ms' },
          score_v2: { kind: 'continuous', direction: 'higher_is_better', range: [0, 100], unit: 'pts' },
        },
      })
    );
    const diffEval = evaluateLockedMetricChanges(lock, changed);
    expect(diffEval.requiresNewVersion).toBe(true);
    expect(diffEval.notice).toContain('new metric version');
    expect(diffEval.changes.find((c) => c.metricName === 'latency_ms')?.suggestedVersionName).toBe('latency_ms_v2');
    expect(diffEval.changes.find((c) => c.metricName === 'score_v2')?.suggestedVersionName).toBe('score_v3');
    expect(suggestNextMetricVersionName('foo')).toBe('foo_v2');
    expect(suggestNextMetricVersionName('foo_v4')).toBe('foo_v5');
    expect(PROMOTE_BASELINE_LOCK_NOTICE).toContain('locks');
    expect(DISCARD_DRAFT_BASELINE_LABEL).toBe('Discard draft baseline & edit metrics');
  });

  it('parses and removes run_ids from plain-YAML accepted.yaml cleanly', () => {
    const yaml = [
      '- run_id: "job-1001"',
      '  accepted_on: "2026-12-08"',
      '  reason: "Baseline A"',
      '- run_id: "job-1002"',
      '  accepted_on: "2026-12-09"',
      '  reason: "Baseline B"',
      '',
    ].join('\n');
    const parsed = parseAcceptedYamlEntries(yaml);
    expect(parsed.map((e) => e.run_id)).toEqual(['job-1001', 'job-1002']);

    const removedOne = removeRunIdsFromAcceptedYaml(yaml, new Set(['job-1001']));
    expect(removedOne.removedRunIds).toEqual(['job-1001']);
    expect(removedOne.remainingCount).toBe(1);
    expect(parseAcceptedYamlEntries(removedOne.updatedYaml).map((e) => e.run_id)).toEqual(['job-1002']);

    const removedAll = removeRunIdsFromAcceptedYaml(yaml, new Set(['job-1001', 'job-1002']));
    expect(removedAll.remainingCount).toBe(0);
    expect(removedAll.updatedYaml).toBe('[]\n');

    // SHOULD 1: `#` inside quoted scalars (e.g. `reason: "Release Y baseline — fix #123"`) is preserved intact
    const yamlWithHash = [
      '- run_id: "job-1001"',
      '  accepted_on: "2026-12-08"',
      '  reason: "Draft baseline for suite A" # trailing comment',
      '- run_id: "job-9999"',
      '  accepted_on: "2026-12-09"',
      '  reason: "Release Y baseline — fix #123"',
      '  by: "admin@example.com"',
      '',
    ].join('\n');
    const parsedHash = parseAcceptedYamlEntries(yamlWithHash);
    expect(parsedHash[0]?.reason).toBe('Draft baseline for suite A');
    expect(parsedHash[1]?.reason).toBe('Release Y baseline — fix #123');

    const keptHash = removeRunIdsFromAcceptedYaml(yamlWithHash, new Set(['job-1001']));
    expect(keptHash.removedRunIds).toEqual(['job-1001']);
    expect(keptHash.remainingCount).toBe(1);
    expect(keptHash.updatedYaml).toContain('reason: "Release Y baseline — fix #123"');
    expect(keptHash.updatedYaml).toContain('by: "admin@example.com"');
    expect(parseAcceptedYamlEntries(keptHash.updatedYaml)[0]?.reason).toBe('Release Y baseline — fix #123');
  });
});
