// G3 declarative MetricTemplateSpec validator and metrics.json v2 + collectors.json compiler (Phase 1, P1-1; Next12 Head 2).
//
// Enforces next9-suite-generator-spec-v2.md §3.2 & next12-studio-design.md:
// - Closed executable allowlist (no shells; no relative or absolute shadow paths in argv[0]).
// - Unconditional refusal of inline-code flags (-c, -e, --eval, -p, --print, -m, -) on interpreters
//   (python3, node), requiring an explicit script path strictly under /tests/ (never /app/).
// - Declarative collector templates unconditionally refuse 'oracle-recomputed' (only hand-authored
//   split-phase oracle_eval.py tasks emit oracle-recomputed provenance).
// - Gating collector metrics require Tier-2 ('parent-process') provenance, explicit gating_threshold,
//   and fail_closed parse handling; 'in-container' and 'oracle-recomputed' gating collectors are refused.
// - LLM judge metric names cannot be gating (G4: LLM judges are strictly report-only).

import type { BenchmarkMetricSpec } from '../shared/benchmark-types';
import { MAX_REQUESTED_METRICS, validateRequestedMetricsSpec } from '../shared/metric-spec-contract';
import {
  BANNED_SHELL_EXECUTABLES,
  BUILTIN_ALLOWED_EXECUTABLES,
  validateG3CollectorArgv,
  type MetricParseMode,
  type StudyMetricTemplateSpec,
} from '../shared/study-types';

export type MetricTemplateSpec = StudyMetricTemplateSpec;
export { BANNED_SHELL_EXECUTABLES, BUILTIN_ALLOWED_EXECUTABLES };

const SAFE_TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_REL_PRISTINE_PATH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SAFE_TEST_ID_RE = /^[A-Za-z0-9_.:/\-[\]]{1,200}$/;
const VALID_PARSE_MODES: ReadonlySet<MetricParseMode> = new Set([
  'exit_code_binary',
  'json_path_number',
  'json_path_ratio',
  'regex_count',
]);
// Declarative collector templates ONLY support Tier-2 'parent-process' for gating metrics.
// 'oracle-recomputed' is unconditionally refused in declarative collector declarations.
const DECLARATIVE_GATING_PROVENANCE_SET: ReadonlySet<string> = new Set(['parent-process']);
const JUDGE_NAME_RE = /(?:^|_)(?:llm_)?judge(?:$|_)/i;

export interface MetricTemplateValidationOptions {
  /** Additional subject-pinned CLI basenames declared in Step 6 environment manifest (`allowed_cli_executables`). */
  subjectAllowedExecutables?: readonly string[];
}

export interface CompileMetricArtifactsOptions extends MetricTemplateValidationOptions {
  /** Required per-metric test IDs for any `source: 'tests'` metric so `tests/metrics.json` v2 stays valid. */
  testIdsByMetric?: Readonly<Record<string, readonly string[]>>;
}

export interface CompiledMetricsV2Entry {
  description: string;
  kind: 'gating' | 'side' | 'continuous';
  direction: 'higher_is_better' | 'lower_is_better';
  range: [number, number];
  unit?: string;
  source: 'tests' | 'collector';
  provenance?: 'in-container' | 'parent-process';
  gating_threshold?: number;
  tests?: string[];
}

export interface CompiledMetricsV2Doc {
  schema_version: 2;
  metrics: Record<string, CompiledMetricsV2Entry>;
}

export interface CompiledCollectorEntry {
  name: string;
  kind: 'gating' | 'side' | 'continuous';
  source: 'collector';
  provenance: 'in-container' | 'parent-process';
  range: [number, number];
  gating_threshold?: number;
  command: NonNullable<MetricTemplateSpec['command']>;
  parse: NonNullable<MetricTemplateSpec['parse']>;
}

export interface CompiledCollectorsDoc {
  schema_version: 1;
  allowed_cli_executables?: string[];
  collectors: CompiledCollectorEntry[];
}

export interface CompiledMetricArtifacts {
  /** Wire-level BenchmarkMetricSpec[] from `compileMetricTemplatesToV2`. */
  metrics: BenchmarkMetricSpec[];
  /** Strict v2 `tests/metrics.json` dictionary (zero `command`/`parse` keys). */
  metricsDoc: CompiledMetricsV2Doc;
  /** `tests/collectors.json` list document, or `null` when zero collector metrics are declared. */
  collectorsDoc: CompiledCollectorsDoc | null;
  /** Per-metric declared provenance (`'tests'`, `'in-container'`, or `'parent-process'`). */
  provenanceByMetric: Record<string, 'tests' | 'in-container' | 'parent-process'>;
  metricsJsonText: string;
  collectorsJsonText: string | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function validateMetricTemplate(
  raw: unknown,
  opts: MetricTemplateValidationOptions = {}
): { ok: true; value: MetricTemplateSpec } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['Metric template must be a JSON object.'] };
  }

  if (raw.schema_version !== 1) {
    errors.push('schema_version must be 1.');
  }
  const templateId = typeof raw.template_id === 'string' ? raw.template_id.trim() : '';
  if (!templateId || !SAFE_TEMPLATE_ID_RE.test(templateId)) {
    errors.push(`template_id must match ${SAFE_TEMPLATE_ID_RE.source}.`);
  }

  // Validate base metrics.json v2 contract fields via shared single-source validator.
  const baseSpec: Record<string, unknown> = {
    name: raw.name,
    description: raw.description,
    ...(raw.kind !== undefined ? { kind: raw.kind } : {}),
    ...(raw.direction !== undefined ? { direction: raw.direction } : {}),
    ...(raw.range !== undefined ? { range: raw.range } : {}),
    ...(raw.unit !== undefined && raw.unit !== null ? { unit: raw.unit } : {}),
    ...(raw.source !== undefined ? { source: raw.source } : {}),
    ...(raw.gating_threshold !== undefined && raw.gating_threshold !== null
      ? { gating_threshold: raw.gating_threshold }
      : {}),
    ...(raw.provenance !== undefined ? { provenance: raw.provenance } : {}),
  };
  const baseCheck = validateRequestedMetricsSpec([baseSpec]);
  if (!baseCheck.ok) {
    errors.push(baseCheck.error);
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const kind = typeof raw.kind === 'string' ? raw.kind : 'gating';
  const source = typeof raw.source === 'string' ? raw.source : 'tests';
  const provenance = typeof raw.provenance === 'string' ? raw.provenance : undefined;

  // G4: LLM judges are strictly report-only, never gating.
  if (kind === 'gating' && JUDGE_NAME_RE.test(name)) {
    errors.push(`Gating metric '${name}' cannot be an LLM judge (G4: LLM judges are report-only).`);
  }

  // Unconditionally refuse unsupported 'oracle-recomputed' in declarative metric templates (Next12 Head 2).
  if (provenance === 'oracle-recomputed') {
    errors.push(
      `Metric '${name}' cannot declare unsupported provenance 'oracle-recomputed' in a declarative template (use 'parent-process' for gating collectors, or author a custom split-phase oracle_eval.py task).`
    );
  }

  if (source === 'collector') {
    if (kind === 'gating') {
      if (!provenance || !DECLARATIVE_GATING_PROVENANCE_SET.has(provenance)) {
        errors.push(
          `Gating collector metric '${name}' must use provenance 'parent-process' (G3; 'in-container' and 'oracle-recomputed' refused).`
        );
      }
      if (typeof raw.gating_threshold !== 'number' || !Number.isFinite(raw.gating_threshold)) {
        errors.push(`Gating collector metric '${name}' requires a finite gating_threshold.`);
      }
    }

    if (!isPlainObject(raw.command)) {
      errors.push(`Collector metric '${name}' requires a command object.`);
    } else {
      const rawArgv = raw.command.argv;
      const isNonEmptyStrings = (val: unknown): val is string[] =>
        Array.isArray(val) && val.length > 0 && val.every((a): a is string => typeof a === 'string' && a.length > 0);
      if (!isNonEmptyStrings(rawArgv)) {
        errors.push(`command.argv must be a non-empty array of non-empty strings.`);
      } else {
        errors.push(...validateG3CollectorArgv(rawArgv, opts.subjectAllowedExecutables ?? []));
      }

      if (raw.command.cwd !== undefined) {
        if (typeof raw.command.cwd !== 'string' || !raw.command.cwd.startsWith('/') || raw.command.cwd.includes('..')) {
          errors.push('command.cwd must be an absolute path without traversal.');
        }
      }
      if (raw.command.timeout_sec !== undefined) {
        if (
          typeof raw.command.timeout_sec !== 'number' ||
          !Number.isInteger(raw.command.timeout_sec) ||
          raw.command.timeout_sec < 1 ||
          raw.command.timeout_sec > 600
        ) {
          errors.push('command.timeout_sec must be an integer between 1 and 600.');
        }
      }
      if (raw.command.restore_pristine_paths !== undefined) {
        if (!Array.isArray(raw.command.restore_pristine_paths)) {
          errors.push('command.restore_pristine_paths must be an array of relative paths.');
        } else {
          for (const p of raw.command.restore_pristine_paths) {
            if (typeof p !== 'string' || !SAFE_REL_PRISTINE_PATH_RE.test(p) || p.startsWith('/') || p.includes('..')) {
              errors.push(`Invalid restore_pristine_paths entry ${JSON.stringify(p)}.`);
            }
          }
        }
      }
    }

    if (!isPlainObject(raw.parse)) {
      errors.push(`Collector metric '${name}' requires a parse specification.`);
    } else {
      const mode = typeof raw.parse.mode === 'string' ? (raw.parse.mode as MetricParseMode) : null;
      if (!mode || !VALID_PARSE_MODES.has(mode)) {
        errors.push(`parse.mode must be one of: ${Array.from(VALID_PARSE_MODES).join(', ')}.`);
      } else if (mode === 'json_path_ratio') {
        if (typeof raw.parse.passed_expr !== 'string' || !raw.parse.passed_expr.trim()) {
          errors.push('parse.passed_expr is required for json_path_ratio.');
        }
        if (typeof raw.parse.total_expr !== 'string' || !raw.parse.total_expr.trim()) {
          errors.push('parse.total_expr is required for json_path_ratio.');
        }
      } else if (mode === 'json_path_number') {
        if (typeof raw.parse.value_expr !== 'string' || !raw.parse.value_expr.trim()) {
          errors.push('parse.value_expr is required for json_path_number.');
        }
      } else if (mode === 'regex_count') {
        if (typeof raw.parse.pattern !== 'string' || !raw.parse.pattern.trim()) {
          errors.push('parse.pattern is required for regex_count.');
        }
      }
      if (kind === 'gating' && raw.parse.on_parse_error !== undefined && raw.parse.on_parse_error !== 'fail_closed') {
        errors.push(`Gating metric '${name}' must use parse.on_parse_error = 'fail_closed'.`);
      }
    }
  }

  if (errors.length > 0 || !baseCheck.ok) return { ok: false, errors };
  const base = baseCheck.value[0];
  const normalized: MetricTemplateSpec = {
    schema_version: 1,
    template_id: templateId,
    name: base.name,
    description: base.description,
    kind: base.kind ?? 'gating',
    direction: base.direction ?? 'higher_is_better',
    range: base.range ? [base.range[0], base.range[1]] : [0, 1],
    unit: base.unit ?? null,
    ...(base.gating_threshold !== undefined ? { gating_threshold: base.gating_threshold } : {}),
    source: base.source ?? 'tests',
    ...(base.provenance !== undefined ? { provenance: base.provenance } : {}),
    ...(isPlainObject(raw.command)
      ? {
          command: {
            argv: (raw.command.argv as string[]).slice(),
            ...(typeof raw.command.cwd === 'string' ? { cwd: raw.command.cwd } : {}),
            ...(typeof raw.command.timeout_sec === 'number' ? { timeout_sec: raw.command.timeout_sec } : {}),
            ...(Array.isArray(raw.command.restore_pristine_paths)
              ? { restore_pristine_paths: (raw.command.restore_pristine_paths as string[]).slice() }
              : {}),
          },
        }
      : {}),
    ...(isPlainObject(raw.parse)
      ? {
          parse: {
            mode: raw.parse.mode as MetricParseMode,
            ...(typeof raw.parse.passed_expr === 'string' ? { passed_expr: raw.parse.passed_expr } : {}),
            ...(typeof raw.parse.total_expr === 'string' ? { total_expr: raw.parse.total_expr } : {}),
            ...(typeof raw.parse.value_expr === 'string' ? { value_expr: raw.parse.value_expr } : {}),
            ...(typeof raw.parse.pattern === 'string' ? { pattern: raw.parse.pattern } : {}),
            ...(raw.parse.on_parse_error === 'fail_closed' || raw.parse.on_parse_error === 'null'
              ? { on_parse_error: raw.parse.on_parse_error }
              : {}),
          },
        }
      : {}),
  };
  return { ok: true, value: normalized };
}

export function validateMetricTemplates(
  rawList: unknown,
  opts: MetricTemplateValidationOptions = {}
): { ok: true; value: MetricTemplateSpec[] } | { ok: false; errors: string[] } {
  if (!Array.isArray(rawList)) {
    return { ok: false, errors: ['metrics must be an array of MetricTemplateSpec objects.'] };
  }
  if (rawList.length > MAX_REQUESTED_METRICS) {
    return { ok: false, errors: [`At most ${MAX_REQUESTED_METRICS} metrics are allowed per study.`] };
  }
  const errors: string[] = [];
  const out: MetricTemplateSpec[] = [];
  const seenNames = new Set<string>();

  for (let i = 0; i < rawList.length; i += 1) {
    const res = validateMetricTemplate(rawList[i], opts);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `metrics[${i}]: ${e}`));
      continue;
    }
    if (seenNames.has(res.value.name)) {
      errors.push(`Duplicate metric name '${res.value.name}'.`);
      continue;
    }
    seenNames.add(res.value.name);
    out.push(res.value);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: out };
}

/**
 * Compiles validated `MetricTemplateSpec[]` into `metrics.json` v2 wire entries (`BenchmarkMetricSpec[]`).
 */
export function compileMetricTemplatesToV2(
  rawList: unknown,
  opts: MetricTemplateValidationOptions = {}
): { ok: true; metrics: BenchmarkMetricSpec[] } | { ok: false; errors: string[] } {
  const checked = validateMetricTemplates(rawList, opts);
  if (!checked.ok) return checked;

  const wireEntries = checked.value.map((t) => ({
    name: t.name,
    description: t.description,
    kind: t.kind,
    direction: t.direction,
    range: t.range,
    ...(t.unit ? { unit: t.unit } : {}),
    source: t.source,
    ...(t.gating_threshold !== undefined && t.gating_threshold !== null
      ? { gating_threshold: t.gating_threshold }
      : {}),
    ...(t.provenance ? { provenance: t.provenance } : {}),
  }));

  const v2 = validateRequestedMetricsSpec(wireEntries);
  if (!v2.ok) {
    return { ok: false, errors: [v2.error] };
  }
  return { ok: true, metrics: v2.value };
}

/**
 * Production task-artifact compiler (Next12 Head 2):
 * Calls `compileMetricTemplatesToV2` and emits BOTH:
 * 1. Strict v2 `tests/metrics.json` dictionary (`{ schema_version: 2, metrics: Record<name, ...> }`,
 *    containing ZERO `command`/`parse`/`template_id` keys).
 * 2. `tests/collectors.json` list (`{ schema_version: 1, allowed_cli_executables?, collectors: [...] }`)
 *    matching `evals/harbor/task-template/from-session/tests/run_tests.py:_load_declared_collectors`
 *    and `evals/harbor/cap_harbor/run_metric_collectors.py:validate_collector_spec`, with explicit provenance.
 */
export function compileMetricTemplatesToTaskArtifacts(
  rawList: unknown,
  opts: CompileMetricArtifactsOptions = {}
): { ok: true; value: CompiledMetricArtifacts } | { ok: false; errors: string[] } {
  const v2Res = compileMetricTemplatesToV2(rawList, opts);
  if (!v2Res.ok) return v2Res;
  const checked = validateMetricTemplates(rawList, opts);
  if (!checked.ok) return checked;

  if (checked.value.length === 0) {
    return { ok: false, errors: ['At least one metric template is required to compile tests/metrics.json.'] };
  }

  const errors: string[] = [];
  const metricsDict: Record<string, CompiledMetricsV2Entry> = {};
  const collectors: CompiledCollectorEntry[] = [];
  const provenanceByMetric: Record<string, 'tests' | 'in-container' | 'parent-process'> = {};

  for (const tpl of checked.value) {
    const kind = tpl.kind ?? 'gating';
    const direction = tpl.direction ?? 'higher_is_better';
    const range: [number, number] = [tpl.range[0], tpl.range[1]];

    if (tpl.source === 'collector') {
      const rawProv = tpl.provenance ?? 'in-container';
      if (rawProv !== 'in-container' && rawProv !== 'parent-process') {
        errors.push(`Metric '${tpl.name}' has unsupported collector provenance ${JSON.stringify(rawProv)}.`);
        continue;
      }
      if (!tpl.command || !tpl.parse) {
        errors.push(`Collector metric '${tpl.name}' is missing required command or parse specification.`);
        continue;
      }
      const entry: CompiledMetricsV2Entry = {
        description: tpl.description,
        kind,
        direction,
        range,
        ...(tpl.unit ? { unit: tpl.unit } : {}),
        source: 'collector',
        provenance: rawProv,
        ...(tpl.gating_threshold !== undefined && tpl.gating_threshold !== null
          ? { gating_threshold: tpl.gating_threshold }
          : {}),
      };
      metricsDict[tpl.name] = entry;
      provenanceByMetric[tpl.name] = rawProv;
      collectors.push({
        name: tpl.name,
        kind,
        source: 'collector',
        provenance: rawProv,
        range,
        ...(tpl.gating_threshold !== undefined && tpl.gating_threshold !== null
          ? { gating_threshold: tpl.gating_threshold }
          : {}),
        command: {
          argv: tpl.command.argv.slice(),
          ...(tpl.command.cwd !== undefined ? { cwd: tpl.command.cwd } : {}),
          ...(tpl.command.timeout_sec !== undefined ? { timeout_sec: tpl.command.timeout_sec } : {}),
          ...(tpl.command.restore_pristine_paths !== undefined
            ? { restore_pristine_paths: tpl.command.restore_pristine_paths.slice() }
            : {}),
        },
        parse: {
          mode: tpl.parse.mode,
          ...(tpl.parse.passed_expr !== undefined ? { passed_expr: tpl.parse.passed_expr } : {}),
          ...(tpl.parse.total_expr !== undefined ? { total_expr: tpl.parse.total_expr } : {}),
          ...(tpl.parse.value_expr !== undefined ? { value_expr: tpl.parse.value_expr } : {}),
          ...(tpl.parse.pattern !== undefined ? { pattern: tpl.parse.pattern } : {}),
          on_parse_error: tpl.parse.on_parse_error ?? (kind === 'gating' ? 'fail_closed' : 'null'),
        },
      });
    } else {
      const rawTests = opts.testIdsByMetric?.[tpl.name];
      if (!Array.isArray(rawTests) || rawTests.length === 0) {
        errors.push(
          `Test-backed metric '${tpl.name}' (source='tests') requires non-empty test_ids_by_metric['${tpl.name}'] for tests/metrics.json v2.`
        );
        continue;
      }
      const cleanTests: string[] = [];
      for (const tid of rawTests) {
        if (typeof tid !== 'string' || !SAFE_TEST_ID_RE.test(tid.trim())) {
          errors.push(`Metric '${tpl.name}' has invalid test ID ${JSON.stringify(tid)}.`);
          continue;
        }
        const trimmed = tid.trim();
        if (!cleanTests.includes(trimmed)) cleanTests.push(trimmed);
      }
      if (cleanTests.length === 0) {
        errors.push(`Test-backed metric '${tpl.name}' has no valid test IDs.`);
        continue;
      }
      metricsDict[tpl.name] = {
        description: tpl.description,
        kind,
        direction,
        range,
        ...(tpl.unit ? { unit: tpl.unit } : {}),
        source: 'tests',
        tests: cleanTests,
      };
      provenanceByMetric[tpl.name] = 'tests';
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const metricsDoc: CompiledMetricsV2Doc = {
    schema_version: 2,
    metrics: metricsDict,
  };
  const allowedClis = Array.from(
    new Set(
      (opts.subjectAllowedExecutables ?? [])
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim())
    )
  ).sort();
  const collectorsDoc: CompiledCollectorsDoc | null =
    collectors.length > 0
      ? {
          schema_version: 1,
          ...(allowedClis.length > 0 ? { allowed_cli_executables: allowedClis } : {}),
          collectors,
        }
      : null;

  return {
    ok: true,
    value: {
      metrics: v2Res.metrics,
      metricsDoc,
      collectorsDoc,
      provenanceByMetric,
      metricsJsonText: `${JSON.stringify(metricsDoc, null, 2)}\n`,
      collectorsJsonText: collectorsDoc ? `${JSON.stringify(collectorsDoc, null, 2)}\n` : null,
    },
  };
}
