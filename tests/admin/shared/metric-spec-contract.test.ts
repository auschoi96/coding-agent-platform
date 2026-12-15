import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createMetricDraftRow,
  FORBIDDEN_UNICODE_RE,
  formatMetricDeclarationSummary,
  GATING_COLLECTOR_PROVENANCES,
  MAX_METRIC_DESCRIPTION_CHARS,
  MAX_METRIC_UNIT_CHARS,
  MAX_METRICS_JSON_BYTES,
  MAX_REQUESTED_METRICS,
  METRIC_COLLECTOR_PROVENANCES,
  METRIC_DIRECTIONS,
  METRIC_KINDS,
  METRIC_NAME_RE,
  METRIC_REQUEST_ALLOWED_KEYS,
  METRIC_SOURCES,
  metricDraftRowError,
  serializeMetricRowForWire,
  validateRequestedMetricsSpec,
} from '@app/shared/metric-spec-contract';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');
const PY_METRICS_PATH = path.join(REPO_ROOT, 'evals/harbor/cap_harbor/benchmark_metrics.py');

function findPythonBin(): string {
  const candidates = [
    process.env.CAP_HARBOR_PYTHON?.trim(),
    process.env.HOME ? path.join(process.env.HOME, '.cap-dev/.venv-evals-v026/bin/python') : undefined,
    '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
    '/opt/anaconda3/bin/python',
  ].filter((p): p is string => Boolean(p) && fs.existsSync(p!));
  return candidates[0] ?? 'python3';
}

describe('metric-spec-contract (A2b requested metrics v1 + v2 wire shape)', () => {
  it('accepts empty/null/undefined and preserves v1 {name, description} items unchanged', () => {
    expect(validateRequestedMetricsSpec(undefined)).toEqual({ ok: true, value: [] });
    expect(validateRequestedMetricsSpec(null)).toEqual({ ok: true, value: [] });
    expect(validateRequestedMetricsSpec([])).toEqual({ ok: true, value: [] });

    const v1 = validateRequestedMetricsSpec([{ name: 'schema_ok', description: '  Checks view schema  ' }]);
    expect(v1).toEqual({
      ok: true,
      value: [{ name: 'schema_ok', description: 'Checks view schema' }],
    });
  });

  it('validates the synthetic structure-prediction fixture (continuous lower_is_better Å, TM-score [0,1], gating tests, side collector with in-container provenance)', () => {
    const fixture = [
      {
        name: 'rmsd_angstrom',
        description: 'Backbone heavy-atom RMSD against reference fold',
        kind: 'continuous',
        direction: 'lower_is_better',
        range: [0, 20],
        unit: 'Å',
        source: 'collector',
      },
      {
        name: 'tm_score',
        description: 'Template modeling score between 0 and 1',
        kind: 'continuous',
        direction: 'higher_is_better',
        range: [0, 1],
        source: 'collector',
        provenance: 'in-container',
      },
      {
        name: 'valid_structure',
        description: 'Output PDB parses with zero steric clashes',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0, 1],
        source: 'tests',
      },
      {
        name: 'clash_notes',
        description: 'Report-only count of minor sidechain warnings',
        kind: 'side',
        direction: 'lower_is_better',
        range: [0, 50],
        unit: 'clashes',
        source: 'collector',
      },
    ];
    const res = validateRequestedMetricsSpec(fixture);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toHaveLength(4);
      expect(res.value[0].unit).toBe('Å');
      expect(res.value[0].provenance).toBe('in-container');
      expect(res.value[1].provenance).toBe('in-container');
      expect(res.value[2].provenance).toBeUndefined();
      expect(res.value[3].provenance).toBe('in-container');
    }
  });

  it('refuses unknown keys, missing required keys, bad enums, bad ranges, bad units, gating+collector, gating_threshold, and invalid provenance', () => {
    // Unknown key refused
    const unknownKey = validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', bogus_field: 123 }]);
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) expect(unknownKey.error).toContain('unknown key');

    // Missing required key
    expect(validateRequestedMetricsSpec([{ name: 'm1' }]).ok).toBe(false);
    expect(validateRequestedMetricsSpec([{ description: 'only desc' }]).ok).toBe(false);

    // Bad enums
    expect(validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', kind: 'primary' }]).ok).toBe(false);
    expect(validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', direction: 'sideways' }]).ok).toBe(false);
    expect(validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', source: 'judge' }]).ok).toBe(false);

    // Bad ranges (inverted, equal, non-finite, boolean, wrong arity)
    for (const badRange of [
      [1, 0],
      [5, 5],
      [Number.NaN, 1],
      [0, Number.POSITIVE_INFINITY],
      [true, 1],
      [0],
      [0, 1, 2],
      '0..1',
    ]) {
      const r = validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', range: badRange }]);
      expect(r.ok).toBe(false);
    }

    // Bad unit (> 16 chars, empty, control char, invisible format char, non-string)
    for (const badUnit of ['', '   ', '12345678901234567', 'ms\x07', 'Å\u200b', 'pct\u202e', 42]) {
      const r = validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', unit: badUnit }]);
      expect(r.ok).toBe(false);
    }
    // Exact 16-char unit succeeds
    expect(validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', unit: '1234567890123456' }]).ok).toBe(true);

    // kind='gating' (explicit or default) with source='collector' and in-container (or omitted) provenance is REFUSED
    const explicitGatingCollector = validateRequestedMetricsSpec([
      { name: 'm1', description: 'ok', kind: 'gating', source: 'collector' },
    ]);
    expect(explicitGatingCollector.ok).toBe(false);
    if (!explicitGatingCollector.ok) expect(explicitGatingCollector.error).toContain("source='collector'");

    const inContainerGatingCollector = validateRequestedMetricsSpec([
      { name: 'm1', description: 'ok', kind: 'gating', source: 'collector', provenance: 'in-container' },
    ]);
    expect(inContainerGatingCollector.ok).toBe(false);

    const defaultGatingCollector = validateRequestedMetricsSpec([
      { name: 'm1', description: 'ok', source: 'collector' },
    ]);
    expect(defaultGatingCollector.ok).toBe(false);

    // A1b: kind='gating' + source='collector' WITH parent-process or oracle-recomputed provenance SUCCEEDS (with optional in-range gating_threshold)
    const parentGating = validateRequestedMetricsSpec([
      {
        name: 'latency_gate',
        description: 'P95 latency measured by parent process',
        kind: 'gating',
        direction: 'lower_is_better',
        range: [0, 500],
        unit: 'ms',
        source: 'collector',
        provenance: 'parent-process',
        gating_threshold: 100,
      },
    ]);
    expect(parentGating).toEqual({
      ok: true,
      value: [
        {
          name: 'latency_gate',
          description: 'P95 latency measured by parent process',
          kind: 'gating',
          direction: 'lower_is_better',
          range: [0, 500],
          unit: 'ms',
          source: 'collector',
          provenance: 'parent-process',
          gating_threshold: 100,
        },
      ],
    });

    const oracleGating = validateRequestedMetricsSpec([
      {
        name: 'accuracy_gate',
        description: 'Oracle-recomputed accuracy floor',
        kind: 'gating',
        source: 'collector',
        provenance: 'oracle-recomputed',
        gating_threshold: 0.85,
      },
    ]);
    expect(oracleGating.ok).toBe(true);
    if (oracleGating.ok) {
      expect(oracleGating.value[0].provenance).toBe('oracle-recomputed');
      expect(oracleGating.value[0].gating_threshold).toBe(0.85);
    }

    // gating_threshold is REFUSED unless kind='gating', source='collector', valid gating provenance, finite, and within range
    for (const withBadThreshold of [
      { name: 'm1', description: 'ok', kind: 'side', source: 'collector', gating_threshold: 0.5 },
      { name: 'm1', description: 'ok', kind: 'continuous', source: 'collector', gating_threshold: 0.5 },
      { name: 'm1', description: 'ok', kind: 'gating', source: 'tests', gating_threshold: 0.5 },
      { name: 'm1', description: 'ok', kind: 'gating', source: 'collector', gating_threshold: 0.5 },
      {
        name: 'm1',
        description: 'ok',
        kind: 'gating',
        source: 'collector',
        provenance: 'parent-process',
        range: [0, 100],
        gating_threshold: 101,
      },
      {
        name: 'm1',
        description: 'ok',
        kind: 'gating',
        source: 'collector',
        provenance: 'oracle-recomputed',
        gating_threshold: -0.1,
      },
      {
        name: 'm1',
        description: 'ok',
        kind: 'gating',
        source: 'collector',
        provenance: 'parent-process',
        gating_threshold: Number.NaN,
      },
      {
        name: 'm1',
        description: 'ok',
        kind: 'gating',
        source: 'collector',
        provenance: 'parent-process',
        gating_threshold: true,
      },
    ]) {
      expect(validateRequestedMetricsSpec([withBadThreshold]).ok).toBe(false);
    }

    // provenance is allowed ONLY for source='collector' and must be in VALID_COLLECTOR_PROVENANCES ('in-container')
    expect(
      validateRequestedMetricsSpec([
        { name: 'm1', description: 'ok', kind: 'gating', source: 'tests', provenance: 'in-container' },
      ]).ok
    ).toBe(false);
    expect(
      validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', kind: 'side', provenance: 'in-container' }]).ok
    ).toBe(false);
    expect(
      validateRequestedMetricsSpec([
        { name: 'm1', description: 'ok', kind: 'continuous', source: 'collector', provenance: 'parent' },
      ]).ok
    ).toBe(false);
    expect(
      validateRequestedMetricsSpec([
        { name: 'm1', description: 'ok', kind: 'continuous', source: 'collector', provenance: 123 },
      ]).ok
    ).toBe(false);

    // > MAX_REQUESTED_METRICS refused
    expect(
      validateRequestedMetricsSpec(
        Array.from({ length: MAX_REQUESTED_METRICS + 1 }, (_, i) => ({ name: `m_${i}`, description: `d ${i}` }))
      ).ok
    ).toBe(false);
  });

  it('pins sample Unicode \\p{Cn} unassigned code points (plus Cc/Cf/Zl/Zp) in both TS and Python', () => {
    // Explicit Unicode unassigned (\p{Cn}) code points: U+0378 (reserved Greek), U+0530 (reserved Armenian), U+FDD0 (permanent noncharacter, since Unicode 17 assigned U+088F)
    const cnSamples = ['\u0378', '\u0530', '\ufdd0'];
    for (const ch of cnSamples) {
      expect(FORBIDDEN_UNICODE_RE.test(ch)).toBe(true);
      expect(validateRequestedMetricsSpec([{ name: 'm1', description: `bad ${ch} desc` }]).ok).toBe(false);
      expect(validateRequestedMetricsSpec([{ name: 'm1', description: 'ok', unit: `u${ch}` }]).ok).toBe(false);
    }
    // Control/format/line/paragraph separators
    for (const ch of ['\u0007', '\u200b', '\u2028', '\u2029']) {
      expect(FORBIDDEN_UNICODE_RE.test(ch)).toBe(true);
      expect(validateRequestedMetricsSpec([{ name: 'm1', description: `bad ${ch}` }]).ok).toBe(false);
    }
    // Plain printable Unicode units (e.g. Å, μs) remain allowed
    expect(FORBIDDEN_UNICODE_RE.test('Å')).toBe(false);
    expect(FORBIDDEN_UNICODE_RE.test('μs')).toBe(false);
  });

  it('draft row serialization emits pure v1 for defaults and explicit v2 (with provenance) when customized', () => {
    const basic = createMetricDraftRow('k1', { name: 'schema_ok', description: 'Checks schema' });
    expect(metricDraftRowError(basic, 0, [basic])).toBeNull();
    expect(serializeMetricRowForWire(basic)).toEqual({ name: 'schema_ok', description: 'Checks schema' });

    const rmsd = createMetricDraftRow('k2', {
      name: 'rmsd_angstrom',
      description: 'Heavy-atom RMSD',
      kind: 'continuous',
      direction: 'lower_is_better',
      range: [0, 20],
      unit: 'Å',
      source: 'collector',
    });
    expect(metricDraftRowError(rmsd, 0, [rmsd])).toBeNull();
    const wireRmsd = serializeMetricRowForWire(rmsd);
    expect(wireRmsd).toEqual({
      name: 'rmsd_angstrom',
      description: 'Heavy-atom RMSD',
      kind: 'continuous',
      direction: 'lower_is_better',
      range: [0, 20],
      unit: 'Å',
      source: 'collector',
      provenance: 'in-container',
    });
    expect(validateRequestedMetricsSpec([wireRmsd]).ok).toBe(true);
    expect(formatMetricDeclarationSummary(wireRmsd)).toContain('lower is better');
    expect(formatMetricDeclarationSummary(wireRmsd)).toContain('[0, 20] Å');
    expect(formatMetricDeclarationSummary(wireRmsd)).toContain('in-container');

    // Draft validation catches inverted range, >16 unit, and gating+collector
    expect(metricDraftRowError({ ...rmsd, rangeMin: '20', rangeMax: '10' }, 0, [rmsd])).toContain('must be less than');
    expect(metricDraftRowError({ ...rmsd, unit: 'x'.repeat(MAX_METRIC_UNIT_CHARS + 1) }, 0, [rmsd])).toContain('<= 16');
    const badGatingCollector = createMetricDraftRow('k3', {
      name: 'energy_gate',
      description: 'Collector gating',
      kind: 'gating',
      source: 'collector',
    });
    expect(metricDraftRowError(badGatingCollector, 0, [badGatingCollector])).toContain("source 'collector'");
  });

  it('TS<->Python parity: reads evals/harbor/cap_harbor/benchmark_metrics.py constants and matches validate_requested_metrics decisions', () => {
    expect(fs.existsSync(PY_METRICS_PATH)).toBe(true);
    const pyBin = findPythonBin();
    const harborDir = path.join(REPO_ROOT, 'evals/harbor');

    const cases: Array<{ label: string; payload: unknown }> = [
      { label: 'v1_pure', payload: [{ name: 'schema_ok', description: 'Checks view schema' }] },
      {
        label: 'v2_continuous_collector_auto_prov',
        payload: [
          {
            name: 'rmsd_angstrom',
            description: 'Backbone heavy-atom RMSD',
            kind: 'continuous',
            direction: 'lower_is_better',
            range: [0, 20],
            unit: 'Å',
            source: 'collector',
          },
        ],
      },
      {
        label: 'v2_side_collector_explicit_prov',
        payload: [
          {
            name: 'clash_notes',
            description: 'Minor steric warnings',
            kind: 'side',
            direction: 'lower_is_better',
            range: [0, 50],
            unit: 'clashes',
            source: 'collector',
            provenance: 'in-container',
          },
        ],
      },
      {
        label: 'v2_gating_collector_parent_process_with_threshold',
        payload: [
          {
            name: 'latency_gate',
            description: 'Parent-measured p95 latency',
            kind: 'gating',
            direction: 'lower_is_better',
            range: [0, 500],
            unit: 'ms',
            source: 'collector',
            provenance: 'parent-process',
            gating_threshold: 100,
          },
        ],
      },
      {
        label: 'v2_gating_collector_oracle_recomputed_default_range',
        payload: [
          {
            name: 'acc_gate',
            description: 'Oracle recomputed score',
            kind: 'gating',
            source: 'collector',
            provenance: 'oracle-recomputed',
            gating_threshold: 0.9,
          },
        ],
      },
      {
        label: 'v2_continuous_collector_oracle_recomputed',
        payload: [
          {
            name: 'score_cont',
            description: 'Oracle recomputed continuous score',
            kind: 'continuous',
            source: 'collector',
            provenance: 'oracle-recomputed',
          },
        ],
      },
      {
        label: 'refuse_gating_collector_explicit',
        payload: [{ name: 'm1', description: 'ok', kind: 'gating', source: 'collector' }],
      },
      {
        label: 'refuse_gating_collector_in_container',
        payload: [{ name: 'm1', description: 'ok', kind: 'gating', source: 'collector', provenance: 'in-container' }],
      },
      {
        label: 'refuse_gating_collector_default_kind',
        payload: [{ name: 'm1', description: 'ok', source: 'collector' }],
      },
      {
        label: 'refuse_gating_threshold_on_side',
        payload: [{ name: 'm1', description: 'ok', kind: 'side', source: 'collector', gating_threshold: 0.5 }],
      },
      {
        label: 'refuse_gating_threshold_out_of_range',
        payload: [
          {
            name: 'm1',
            description: 'ok',
            kind: 'gating',
            source: 'collector',
            provenance: 'parent-process',
            range: [0, 100],
            gating_threshold: 150,
          },
        ],
      },
      {
        label: 'refuse_provenance_on_tests',
        payload: [{ name: 'm1', description: 'ok', kind: 'gating', source: 'tests', provenance: 'in-container' }],
      },
      {
        label: 'refuse_bad_provenance',
        payload: [{ name: 'm1', description: 'ok', kind: 'continuous', source: 'collector', provenance: 'host' }],
      },
      {
        label: 'refuse_unknown_key',
        payload: [{ name: 'm1', description: 'ok', mystery: 1 }],
      },
      {
        label: 'refuse_cn_unassigned_u0378',
        payload: [{ name: 'm1', description: 'has unassigned \u0378 char' }],
      },
      {
        label: 'refuse_cn_unassigned_u0530_in_unit',
        payload: [{ name: 'm1', description: 'ok', unit: 'u\u0530' }],
      },
    ];

    const pyRaw = execFileSync(
      pyBin,
      [
        '-c',
        `import json, sys
from cap_harbor import benchmark_metrics as bm
cases = json.loads(sys.argv[1])
results = {}
for c in cases:
    try:
        val = bm.validate_requested_metrics(c["payload"])
        results[c["label"]] = {"ok": True, "value": val}
    except ValueError as exc:
        results[c["label"]] = {"ok": False, "error": str(exc)}
print(json.dumps({
    "constants": {
        "METRIC_NAME_RE": bm.METRIC_NAME_RE.pattern,
        "MAX_REQUESTED_METRICS": bm.MAX_REQUESTED_METRICS,
        "MAX_DESCRIPTION_CHARS": bm.MAX_DESCRIPTION_CHARS,
        "MAX_UNIT_CHARS": bm.MAX_UNIT_CHARS,
        "MAX_METRICS_JSON_BYTES": bm.MAX_METRICS_JSON_BYTES,
        "VALID_METRIC_KINDS": list(bm.VALID_METRIC_KINDS),
        "VALID_METRIC_DIRECTIONS": list(bm.VALID_METRIC_DIRECTIONS),
        "VALID_METRIC_SOURCES": list(bm.VALID_METRIC_SOURCES),
        "VALID_COLLECTOR_PROVENANCES": list(bm.VALID_COLLECTOR_PROVENANCES),
        "GATING_COLLECTOR_PROVENANCES": list(bm.GATING_COLLECTOR_PROVENANCES),
        "REQUESTED_V2_KEYS": sorted(bm._REQUESTED_V2_KEYS),
        "FORBIDDEN_UNICODE_CATEGORIES": sorted(bm._FORBIDDEN_UNICODE_CATEGORIES),
    },
    "results": results,
}))`,
        JSON.stringify(cases),
      ],
      { env: { ...process.env, PYTHONPATH: harborDir }, encoding: 'utf8' }
    );

    const py = JSON.parse(pyRaw.trim()) as {
      constants: {
        METRIC_NAME_RE: string;
        MAX_REQUESTED_METRICS: number;
        MAX_DESCRIPTION_CHARS: number;
        MAX_UNIT_CHARS: number;
        MAX_METRICS_JSON_BYTES: number;
        VALID_METRIC_KINDS: string[];
        VALID_METRIC_DIRECTIONS: string[];
        VALID_METRIC_SOURCES: string[];
        VALID_COLLECTOR_PROVENANCES: string[];
        GATING_COLLECTOR_PROVENANCES: string[];
        REQUESTED_V2_KEYS: string[];
        FORBIDDEN_UNICODE_CATEGORIES: string[];
      };
      results: Record<string, { ok: boolean; value?: unknown; error?: string }>;
    };

    // 1. Exact constant parity with Python benchmark_metrics.py
    expect(METRIC_NAME_RE.source).toBe(py.constants.METRIC_NAME_RE);
    expect(MAX_REQUESTED_METRICS).toBe(py.constants.MAX_REQUESTED_METRICS);
    expect(MAX_METRIC_DESCRIPTION_CHARS).toBe(py.constants.MAX_DESCRIPTION_CHARS);
    expect(MAX_METRIC_UNIT_CHARS).toBe(py.constants.MAX_UNIT_CHARS);
    expect(MAX_METRICS_JSON_BYTES).toBe(py.constants.MAX_METRICS_JSON_BYTES);
    expect([...METRIC_KINDS]).toEqual(py.constants.VALID_METRIC_KINDS);
    expect([...METRIC_DIRECTIONS]).toEqual(py.constants.VALID_METRIC_DIRECTIONS);
    expect([...METRIC_SOURCES]).toEqual(py.constants.VALID_METRIC_SOURCES);
    expect([...METRIC_COLLECTOR_PROVENANCES]).toEqual(py.constants.VALID_COLLECTOR_PROVENANCES);
    expect([...GATING_COLLECTOR_PROVENANCES]).toEqual(py.constants.GATING_COLLECTOR_PROVENANCES);
    expect([...METRIC_REQUEST_ALLOWED_KEYS].sort()).toEqual(py.constants.REQUESTED_V2_KEYS);
    for (const cat of py.constants.FORBIDDEN_UNICODE_CATEGORIES) {
      expect(FORBIDDEN_UNICODE_RE.source).toContain(`\\p{${cat}}`);
    }

    // 2. Exact accept/reject and normalized output parity on every shared test vector
    for (const c of cases) {
      const tsRes = validateRequestedMetricsSpec(c.payload);
      const pyRes = py.results[c.label];
      expect(tsRes.ok, `TS/Python parity mismatch on case ${c.label}`).toBe(pyRes.ok);
      if (tsRes.ok && pyRes.ok) {
        expect(tsRes.value, `Normalized output mismatch on case ${c.label}`).toEqual(pyRes.value);
      }
    }
  });
});
