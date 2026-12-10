// Single-module contract for requested benchmark metrics (v1 + v2 wire shape).
// Mirrors evals/harbor/cap_harbor/benchmark_metrics.py validate_requested_metrics so
// wizard UI validation and server /api/cc/benchmarks/generate validation cannot drift.

import type {
  BenchmarkMetricDirection,
  BenchmarkMetricKind,
  BenchmarkMetricProvenance,
  BenchmarkMetricSource,
  BenchmarkMetricSpec,
} from './benchmark-types';

export const METRIC_NAME_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;
export const MAX_REQUESTED_METRICS = 5;
export const MAX_METRIC_DESCRIPTION_CHARS = 200;
export const MAX_METRIC_UNIT_CHARS = 16;
export const MAX_METRICS_JSON_BYTES = 4096;
export const FORBIDDEN_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;

export const METRIC_KINDS = ['gating', 'side', 'continuous'] as const satisfies readonly BenchmarkMetricKind[];
export const METRIC_DIRECTIONS = [
  'higher_is_better',
  'lower_is_better',
] as const satisfies readonly BenchmarkMetricDirection[];
export const METRIC_SOURCES = ['tests', 'collector'] as const satisfies readonly BenchmarkMetricSource[];
export const METRIC_COLLECTOR_PROVENANCES = [
  'in-container',
  'parent-process',
  'oracle-recomputed',
] as const satisfies readonly BenchmarkMetricProvenance[];
export const GATING_COLLECTOR_PROVENANCES = [
  'parent-process',
  'oracle-recomputed',
] as const satisfies readonly BenchmarkMetricProvenance[];

export const DEFAULT_METRIC_KIND: BenchmarkMetricKind = 'gating';
export const DEFAULT_METRIC_DIRECTION: BenchmarkMetricDirection = 'higher_is_better';
export const DEFAULT_METRIC_SOURCE: BenchmarkMetricSource = 'tests';
export const DEFAULT_METRIC_RANGE: readonly [number, number] = [0, 1];

export const METRIC_REQUEST_REQUIRED_KEYS = ['name', 'description'] as const;
export const METRIC_REQUEST_OPTIONAL_KEYS = [
  'kind',
  'direction',
  'range',
  'unit',
  'source',
  'gating_threshold',
  'provenance',
] as const;
export const METRIC_REQUEST_ALLOWED_KEYS = [...METRIC_REQUEST_REQUIRED_KEYS, ...METRIC_REQUEST_OPTIONAL_KEYS] as const;

const METRIC_KIND_SET = new Set<string>(METRIC_KINDS);
const METRIC_DIRECTION_SET = new Set<string>(METRIC_DIRECTIONS);
const METRIC_SOURCE_SET = new Set<string>(METRIC_SOURCES);
const METRIC_PROVENANCE_SET = new Set<string>(METRIC_COLLECTOR_PROVENANCES);
const GATING_PROVENANCE_SET = new Set<string>(GATING_COLLECTOR_PROVENANCES);
const ALLOWED_KEY_SET = new Set<string>(METRIC_REQUEST_ALLOWED_KEYS);

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseFiniteNumberInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function validateRequestedMetricsSpec(
  raw: unknown
): { ok: true; value: BenchmarkMetricSpec[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ok: true, value: [] };
    if (new TextEncoder().encode(raw).length > MAX_METRICS_JSON_BYTES) {
      return { ok: false, error: `metrics_json exceeds ${MAX_METRICS_JSON_BYTES} bytes` };
    }
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, error: 'metrics_json must be valid JSON' };
    }
  }
  if (!Array.isArray(parsed)) return { ok: false, error: 'metrics must be an array of metric spec objects' };
  if (parsed.length === 0) return { ok: true, value: [] };
  if (parsed.length > MAX_REQUESTED_METRICS) {
    return { ok: false, error: `at most ${MAX_REQUESTED_METRICS} metrics are allowed` };
  }

  const seen = new Set<string>();
  const out: BenchmarkMetricSpec[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const item: unknown = parsed[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `metrics[${i}] must be an object` };
    }
    const rec = item as Record<string, unknown>;
    const keys = Object.keys(rec);
    const unknownKeys = keys.filter((k) => !ALLOWED_KEY_SET.has(k));
    if (unknownKeys.length > 0) {
      return { ok: false, error: `metrics[${i}] has unknown key(s): ${unknownKeys.sort().join(', ')}` };
    }
    if (
      !Object.prototype.hasOwnProperty.call(rec, 'name') ||
      !Object.prototype.hasOwnProperty.call(rec, 'description')
    ) {
      return { ok: false, error: `metrics[${i}] must include required keys 'name' and 'description'` };
    }

    if (typeof rec.name !== 'string' || !METRIC_NAME_RE.test(rec.name)) {
      return { ok: false, error: `metrics[${i}].name must match ^[a-z0-9][a-z0-9_]{0,63}$` };
    }
    if (seen.has(rec.name)) {
      return { ok: false, error: `duplicate metric name '${rec.name}'` };
    }
    seen.add(rec.name);

    if (typeof rec.description !== 'string' || FORBIDDEN_UNICODE_RE.test(rec.description)) {
      return { ok: false, error: `metrics[${i}].description must be plain text without control characters` };
    }
    const desc = rec.description.trim();
    if (!desc || codePointLength(desc) > MAX_METRIC_DESCRIPTION_CHARS) {
      return {
        ok: false,
        error: `metrics[${i}].description must be 1..${MAX_METRIC_DESCRIPTION_CHARS} characters`,
      };
    }

    let kind: BenchmarkMetricKind | undefined;
    if (Object.prototype.hasOwnProperty.call(rec, 'kind') && rec.kind !== undefined) {
      if (typeof rec.kind !== 'string' || !METRIC_KIND_SET.has(rec.kind)) {
        return { ok: false, error: `metrics[${i}].kind must be one of: ${METRIC_KINDS.join(', ')}` };
      }
      kind = rec.kind as BenchmarkMetricKind;
    }
    const effectiveKind = kind ?? DEFAULT_METRIC_KIND;

    let direction: BenchmarkMetricDirection | undefined;
    if (Object.prototype.hasOwnProperty.call(rec, 'direction') && rec.direction !== undefined) {
      if (typeof rec.direction !== 'string' || !METRIC_DIRECTION_SET.has(rec.direction)) {
        return { ok: false, error: `metrics[${i}].direction must be one of: ${METRIC_DIRECTIONS.join(', ')}` };
      }
      direction = rec.direction as BenchmarkMetricDirection;
    }

    let source: BenchmarkMetricSource | undefined;
    if (Object.prototype.hasOwnProperty.call(rec, 'source') && rec.source !== undefined && rec.source !== null) {
      if (typeof rec.source !== 'string' || !METRIC_SOURCE_SET.has(rec.source)) {
        return { ok: false, error: `metrics[${i}].source must be one of: ${METRIC_SOURCES.join(', ')}` };
      }
      source = rec.source as BenchmarkMetricSource;
    }

    let range: [number, number] | undefined;
    if (Object.prototype.hasOwnProperty.call(rec, 'range') && rec.range !== undefined) {
      if (!Array.isArray(rec.range) || rec.range.length !== 2) {
        return { ok: false, error: `metrics[${i}].range must be a [min, max] pair of finite numbers` };
      }
      const [lo, hi] = rec.range as [unknown, unknown];
      if (!isFiniteNumber(lo) || !isFiniteNumber(hi)) {
        return { ok: false, error: `metrics[${i}].range bounds must be finite numbers` };
      }
      if (!(lo < hi)) {
        return { ok: false, error: `metrics[${i}].range must satisfy min < max (got [${lo}, ${hi}])` };
      }
      range = [lo, hi];
    }

    let unit: string | undefined;
    if (Object.prototype.hasOwnProperty.call(rec, 'unit') && rec.unit !== undefined && rec.unit !== null) {
      if (typeof rec.unit !== 'string' || FORBIDDEN_UNICODE_RE.test(rec.unit)) {
        return { ok: false, error: `metrics[${i}].unit must be plain text without control characters` };
      }
      const cleanedUnit = rec.unit.trim();
      if (!cleanedUnit || codePointLength(cleanedUnit) > MAX_METRIC_UNIT_CHARS) {
        return { ok: false, error: `metrics[${i}].unit must be 1..${MAX_METRIC_UNIT_CHARS} characters` };
      }
      unit = cleanedUnit;
    }

    let provenance: BenchmarkMetricProvenance | undefined;
    const rawProv = Object.prototype.hasOwnProperty.call(rec, 'provenance') ? rec.provenance : undefined;
    if (source === 'collector') {
      if (rawProv !== undefined && rawProv !== null) {
        if (typeof rawProv !== 'string' || !METRIC_PROVENANCE_SET.has(rawProv)) {
          return {
            ok: false,
            error: `metrics[${i}].provenance must be one of: ${METRIC_COLLECTOR_PROVENANCES.join(', ')}`,
          };
        }
        provenance = rawProv as BenchmarkMetricProvenance;
      } else {
        provenance = 'in-container';
      }
      if (effectiveKind === 'gating' && !GATING_PROVENANCE_SET.has(provenance)) {
        return {
          ok: false,
          error: `metrics[${i}]: kind='gating' with source='collector' requires provenance in ${GATING_COLLECTOR_PROVENANCES.join(', ')}; '${provenance}' is refused`,
        };
      }
    } else if (rawProv !== undefined && rawProv !== null) {
      return { ok: false, error: `metrics[${i}].provenance is only supported for source='collector'` };
    }

    let gatingThreshold: number | undefined;
    if (
      Object.prototype.hasOwnProperty.call(rec, 'gating_threshold') &&
      rec.gating_threshold !== undefined &&
      rec.gating_threshold !== null
    ) {
      if (source !== 'collector' || effectiveKind !== 'gating') {
        return {
          ok: false,
          error: `metrics[${i}].gating_threshold requires kind='gating' and source='collector'`,
        };
      }
      if (!isFiniteNumber(rec.gating_threshold)) {
        return {
          ok: false,
          error: `metrics[${i}].gating_threshold must be a finite number`,
        };
      }
      const effRange = range ?? DEFAULT_METRIC_RANGE;
      if (!(effRange[0] <= rec.gating_threshold && rec.gating_threshold <= effRange[1])) {
        return {
          ok: false,
          error: `metrics[${i}].gating_threshold ${rec.gating_threshold} must lie within range [${effRange[0]}, ${effRange[1]}]`,
        };
      }
      gatingThreshold = rec.gating_threshold;
    }

    const cleaned: BenchmarkMetricSpec = { name: rec.name, description: desc };
    if (kind !== undefined) cleaned.kind = kind;
    if (direction !== undefined) cleaned.direction = direction;
    if (range !== undefined) cleaned.range = range;
    if (unit !== undefined) cleaned.unit = unit;
    if (source !== undefined) cleaned.source = source;
    if (provenance !== undefined) cleaned.provenance = provenance;
    if (gatingThreshold !== undefined) cleaned.gating_threshold = gatingThreshold;
    out.push(cleaned);
  }

  const byteLen = new TextEncoder().encode(JSON.stringify(out)).length;
  if (byteLen > MAX_METRICS_JSON_BYTES) {
    return { ok: false, error: `metrics payload exceeds ${MAX_METRICS_JSON_BYTES} bytes` };
  }
  return { ok: true, value: out };
}

export interface MetricDraftRow {
  key: string;
  name: string;
  description: string;
  kind: BenchmarkMetricKind;
  direction: BenchmarkMetricDirection;
  source: BenchmarkMetricSource;
  rangeMin: string;
  rangeMax: string;
  unit: string;
  gatingThreshold: string;
}

export function createMetricDraftRow(key: string, initial?: Partial<BenchmarkMetricSpec>): MetricDraftRow {
  const [defaultLo, defaultHi] = DEFAULT_METRIC_RANGE;
  return {
    key,
    name: initial?.name ?? '',
    description: initial?.description ?? '',
    kind: initial?.kind ?? DEFAULT_METRIC_KIND,
    direction: initial?.direction ?? DEFAULT_METRIC_DIRECTION,
    source: initial?.source ?? DEFAULT_METRIC_SOURCE,
    rangeMin: initial?.range ? String(initial.range[0]) : String(defaultLo),
    rangeMax: initial?.range ? String(initial.range[1]) : String(defaultHi),
    unit: initial?.unit ?? '',
    gatingThreshold: initial?.gating_threshold !== undefined ? String(initial.gating_threshold) : '',
  };
}

function resolveDraftRange(row: MetricDraftRow): { ok: true; value: [number, number] } | { ok: false; error: string } {
  const loRaw = row.rangeMin.trim();
  const hiRaw = row.rangeMax.trim();
  if (!loRaw && !hiRaw) {
    return { ok: true, value: [DEFAULT_METRIC_RANGE[0], DEFAULT_METRIC_RANGE[1]] };
  }
  if (!loRaw || !hiRaw) {
    return { ok: false, error: 'Provide both range min and range max (or leave both blank for [0, 1]).' };
  }
  const lo = parseFiniteNumberInput(loRaw);
  const hi = parseFiniteNumberInput(hiRaw);
  if (lo === null || hi === null) {
    return { ok: false, error: 'Range min and max must be finite numbers.' };
  }
  if (!(lo < hi)) {
    return { ok: false, error: `Range min (${lo}) must be less than range max (${hi}).` };
  }
  return { ok: true, value: [lo, hi] };
}

export function metricDraftRowError(row: MetricDraftRow, idx: number, all: readonly MetricDraftRow[]): string | null {
  const name = row.name.trim();
  const desc = row.description.trim();
  if (!name) return 'Metric name is required.';
  if (!METRIC_NAME_RE.test(name)) return 'Name must match ^[a-z0-9][a-z0-9_]{0,63}$ (lowercase, digits, _).';
  if (all.some((other, i) => i !== idx && other.name.trim() === name)) return `Duplicate metric name '${name}'.`;
  if (FORBIDDEN_UNICODE_RE.test(row.description)) {
    return 'Description must be plain text without control or invisible characters.';
  }
  if (!desc) return 'Description is required.';
  if (codePointLength(desc) > MAX_METRIC_DESCRIPTION_CHARS) {
    return `Description must be <= ${MAX_METRIC_DESCRIPTION_CHARS} characters.`;
  }
  if (!METRIC_KIND_SET.has(row.kind)) {
    return `Kind must be one of: ${METRIC_KINDS.join(', ')}.`;
  }
  if (!METRIC_DIRECTION_SET.has(row.direction)) {
    return `Direction must be one of: ${METRIC_DIRECTIONS.join(', ')}.`;
  }
  if (!METRIC_SOURCE_SET.has(row.source)) {
    return `Source must be one of: ${METRIC_SOURCES.join(', ')}.`;
  }
  if (row.kind === 'gating' && row.source === 'collector') {
    return "Gating metrics with source 'collector' require parent-process or oracle-recomputed provenance (configured in custom oracle_eval.py tasks); choose 'side' or 'continuous', or use source 'tests'.";
  }
  const rangeRes = resolveDraftRange(row);
  if (!rangeRes.ok) return rangeRes.error;

  if (FORBIDDEN_UNICODE_RE.test(row.unit)) {
    return 'Unit must be plain text without control or invisible characters.';
  }
  const cleanedUnit = row.unit.trim();
  if (cleanedUnit && codePointLength(cleanedUnit) > MAX_METRIC_UNIT_CHARS) {
    return `Unit must be <= ${MAX_METRIC_UNIT_CHARS} characters.`;
  }

  const rawThreshold = row.gatingThreshold.trim();
  if (rawThreshold) {
    return "Gating threshold requires kind='gating', source='collector', and parent-process or oracle-recomputed provenance.";
  }
  return null;
}

// Emits clean v1 {name, description} when all optional settings are at defaults,
// and explicit v2 fields whenever any optional declaration is customized.
export function serializeMetricRowForWire(row: MetricDraftRow): BenchmarkMetricSpec {
  const base: BenchmarkMetricSpec = {
    name: row.name.trim(),
    description: row.description.trim(),
  };
  const rangeRes = resolveDraftRange(row);
  const range: [number, number] = rangeRes.ok ? rangeRes.value : [DEFAULT_METRIC_RANGE[0], DEFAULT_METRIC_RANGE[1]];
  const unit = row.unit.trim();

  const isDefaultRange = range[0] === DEFAULT_METRIC_RANGE[0] && range[1] === DEFAULT_METRIC_RANGE[1];
  const hasCustomV2 =
    row.kind !== DEFAULT_METRIC_KIND ||
    row.direction !== DEFAULT_METRIC_DIRECTION ||
    row.source !== DEFAULT_METRIC_SOURCE ||
    !isDefaultRange ||
    Boolean(unit);

  if (!hasCustomV2) return base;

  const out: BenchmarkMetricSpec = {
    ...base,
    kind: row.kind,
    direction: row.direction,
    range,
    source: row.source,
  };
  if (row.source === 'collector') out.provenance = 'in-container';
  if (unit) out.unit = unit;
  return out;
}

export function isUnitIntervalRange(range?: readonly [number, number]): boolean {
  if (!range) return true;
  return range[0] === 0 && range[1] === 1;
}

export function formatMetricDeclarationSummary(spec: BenchmarkMetricSpec): string {
  const parts: string[] = [];
  if (spec.kind) parts.push(spec.kind);
  if (spec.direction === 'lower_is_better') parts.push('lower is better');
  else if (spec.direction === 'higher_is_better') parts.push('higher is better');
  if (spec.range) {
    const unitSuffix = spec.unit ? ` ${spec.unit}` : '';
    parts.push(`[${spec.range[0]}, ${spec.range[1]}]${unitSuffix}`);
  } else if (spec.unit) {
    parts.push(spec.unit);
  }
  if (spec.source) parts.push(spec.source);
  if (spec.provenance) parts.push(spec.provenance);
  return parts.join(' · ');
}
