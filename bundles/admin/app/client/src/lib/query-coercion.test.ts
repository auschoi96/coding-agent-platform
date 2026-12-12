import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  coerceAnalyticsRows,
  coerceSqlArray,
  coerceSqlBoolean,
  coerceSqlNumber,
  QUERY_ARRAY_COLUMNS,
  QUERY_BOOLEAN_COLUMNS,
  QUERY_NUMERIC_COLUMNS,
  type CoercibleQueryKey,
} from './query-coercion';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, '../../..');
const ANALYTICS_DTS = readFileSync(resolve(APP_ROOT, 'shared/appkit-types/analytics.d.ts'), 'utf8');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      if (!entry.name.endsWith('.test.ts') && !entry.name.endsWith('.test.tsx')) {
        out.push(full);
      }
    }
  }
  return out;
}

function extractAnalyticsNumericColumns(dts: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const queryRe = /^ {4}([a-z0-9_]+): \{\n([\s\S]*?)^ {6}\};/gm;
  let m: RegExpExecArray | null;
  while ((m = queryRe.exec(dts)) !== null) {
    const queryKey = m[1];
    const body = m[2];
    const resultMatch = /result: Array<\{([\s\S]*?)\}>/.exec(body);
    const cols: string[] = [];
    if (resultMatch) {
      const fieldRe = /^\s+(\w+):\s*([^;]+);/gm;
      let fm: RegExpExecArray | null;
      while ((fm = fieldRe.exec(resultMatch[1])) !== null) {
        const typeExpr = fm[2].trim();
        if (typeExpr === 'number' || typeExpr === 'number | null') {
          cols.push(fm[1]);
        }
      }
    }
    out[queryKey] = cols;
  }
  return out;
}

function extractAnalyticsArrayColumns(dts: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const queryRe = /^ {4}([a-z0-9_]+): \{\n([\s\S]*?)^ {6}\};/gm;
  let m: RegExpExecArray | null;
  while ((m = queryRe.exec(dts)) !== null) {
    const queryKey = m[1];
    const body = m[2];
    const resultMatch = /result: Array<\{([\s\S]*?)\}>/.exec(body);
    const cols: string[] = [];
    if (resultMatch) {
      const lines = resultMatch[1].split('\n');
      let sawSqlArrayComment = false;
      for (const line of lines) {
        if (/@sqlType\s+ARRAY\b/i.test(line)) {
          sawSqlArrayComment = true;
          continue;
        }
        const fm = /^\s+(\w+):\s*([^;]+);/.exec(line);
        if (fm) {
          const typeExpr = fm[2].trim();
          if (sawSqlArrayComment || /\[\](\s*\|\s*null)?$/.test(typeExpr)) {
            cols.push(fm[1]);
          }
          sawSqlArrayComment = false;
        } else if (line.trim() !== '' && !line.trim().startsWith('/**') && !line.trim().startsWith('*')) {
          sawSqlArrayComment = false;
        }
      }
    }
    out[queryKey] = cols;
  }
  return out;
}

function extractAnalyticsBooleanColumns(dts: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const queryRe = /^ {4}([a-z0-9_]+): \{\n([\s\S]*?)^ {6}\};/gm;
  let m: RegExpExecArray | null;
  while ((m = queryRe.exec(dts)) !== null) {
    const queryKey = m[1];
    const body = m[2];
    const resultMatch = /result: Array<\{([\s\S]*?)\}>/.exec(body);
    const cols: string[] = [];
    if (resultMatch) {
      const lines = resultMatch[1].split('\n');
      let sawSqlBoolComment = false;
      for (const line of lines) {
        if (/@sqlType\s+BOOLEAN\b/i.test(line)) {
          sawSqlBoolComment = true;
          continue;
        }
        const fm = /^\s+(\w+):\s*([^;]+);/.exec(line);
        if (fm) {
          const typeExpr = fm[2].trim();
          if (sawSqlBoolComment || typeExpr === 'boolean' || typeExpr === 'boolean | null') {
            cols.push(fm[1]);
          }
          sawSqlBoolComment = false;
        } else if (line.trim() !== '' && !line.trim().startsWith('/**') && !line.trim().startsWith('*')) {
          sawSqlBoolComment = false;
        }
      }
    }
    out[queryKey] = cols;
  }
  return out;
}

describe('D5b: query-coercion boundary', () => {
  it('(a) coerces JSON_ARRAY string rows for every SQL numeric type while keeping null, empty, and non-numeric strings as null (never NaN or 0)', () => {
    // INT, BIGINT, DOUBLE, DECIMAL-like strings, negatives, scientific notation, zero
    expect(coerceSqlNumber('0')).toBe(0);
    expect(coerceSqlNumber('42')).toBe(42);
    expect(coerceSqlNumber('-7')).toBe(-7);
    expect(coerceSqlNumber('15889')).toBe(15889);
    expect(coerceSqlNumber('9007199254740991')).toBe(9007199254740991);
    expect(coerceSqlNumber('677.44')).toBe(677.44);
    expect(coerceSqlNumber('1.25e-3')).toBe(0.00125);
    expect(coerceSqlNumber('  12.50  ')).toBe(12.5);
    expect(coerceSqlNumber(3.14)).toBe(3.14);

    // null / undefined / empty / non-numeric MUST stay null (unpriced = unknown, never $0 or NaN)
    expect(coerceSqlNumber(null)).toBeNull();
    expect(coerceSqlNumber(undefined)).toBeNull();
    expect(coerceSqlNumber('')).toBeNull();
    expect(coerceSqlNumber('   ')).toBeNull();
    expect(coerceSqlNumber('N/A')).toBeNull();
    expect(coerceSqlNumber('NaN')).toBeNull();
    expect(coerceSqlNumber('Infinity')).toBeNull();
    expect(coerceSqlNumber('-Infinity')).toBeNull();
    expect(coerceSqlNumber(Number.NaN)).toBeNull();
    expect(coerceSqlNumber(Number.POSITIVE_INFINITY)).toBeNull();

    // Multi-column row coercion across BIGINT + DOUBLE + nullable cost + untouched STRING column
    const rawUsage = [
      {
        service_name: 'system.ai.model-a',
        requests: '15889',
        succeeded: '15870',
        throttled: '0',
        denied: '0',
        server_errors: '19',
        worst_daily_p95_ms: '1600',
        output_tokens: '1234567',
        requesters: '3',
        list_cost: '34.26',
        currency_code: 'USD',
      },
      {
        service_name: 'system.ai.unpriced',
        requests: '100',
        succeeded: '100',
        throttled: '0',
        denied: '0',
        server_errors: '0',
        worst_daily_p95_ms: null,
        output_tokens: '500',
        requesters: '1',
        list_cost: '',
        currency_code: null,
      },
    ];
    const coerced = coerceAnalyticsRows('service_usage_7d', rawUsage as never);
    expect(coerced).toEqual([
      {
        service_name: 'system.ai.model-a',
        requests: 15889,
        succeeded: 15870,
        throttled: 0,
        denied: 0,
        server_errors: 19,
        worst_daily_p95_ms: 1600,
        output_tokens: 1234567,
        requesters: 3,
        list_cost: 34.26,
        currency_code: 'USD',
      },
      {
        service_name: 'system.ai.unpriced',
        requests: 100,
        succeeded: 100,
        throttled: 0,
        denied: 0,
        server_errors: 0,
        worst_daily_p95_ms: null,
        output_tokens: 500,
        requesters: 1,
        list_cost: null,
        currency_code: null,
      },
    ]);
  });

  it('pins QUERY_NUMERIC_COLUMNS 100% key-for-key and column-for-column against shared/appkit-types/analytics.d.ts', () => {
    const expected = extractAnalyticsNumericColumns(ANALYTICS_DTS);
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(QUERY_NUMERIC_COLUMNS).sort();
    expect(actualKeys).toEqual(expectedKeys);

    for (const key of expectedKeys) {
      const actualCols = [...QUERY_NUMERIC_COLUMNS[key as CoercibleQueryKey]].sort();
      const expectedCols = [...expected[key]].sort();
      expect(actualCols, `numeric columns mismatch for query "${key}"`).toEqual(expectedCols);
    }
  });

  it('(c) D5c(a): scans ALL of client/src recursively; allowlists exactly lib/swr-query.ts and lib/kit.ts for useAnalyticsQuery and asserts both call coerceAnalyticsRows', () => {
    const clientSrcRoot = resolve(APP_ROOT, 'client/src');
    const allowlisted = new Set(['lib/swr-query.ts', 'lib/kit.ts']);
    const seenAllowlisted = new Set<string>();
    const violations: string[] = [];

    for (const fullPath of walkTsFiles(clientSrcRoot)) {
      const rel = relative(clientSrcRoot, fullPath).replace(/\\/g, '/');
      const src = readFileSync(fullPath, 'utf8');

      if (/\buseAnalyticsQuery\b/.test(src)) {
        if (allowlisted.has(rel)) {
          seenAllowlisted.add(rel);
          if (!/\bcoerceAnalyticsRows\s*\(/.test(src)) {
            violations.push(`${rel}: allowlisted useAnalyticsQuery wrapper must call coerceAnalyticsRows(...)`);
          }
        } else {
          violations.push(`${rel}: direct useAnalyticsQuery bypasses coerced boundary`);
        }
      }

      if (/\btoFiniteNumber\b/.test(src)) {
        violations.push(`${rel}: per-site toFiniteNumber helper must not mask uncoerced SQL cells`);
      }

      if (/Number\.isFinite\(\s*[a-zA-Z_$][\w$]*\.sampled_cost\b/.test(src)) {
        violations.push(`${rel}: Number.isFinite on sampled_cost fails on raw SQL strings; rely on boundary coercion`);
      }
    }

    for (const rel of allowlisted) {
      expect(seenAllowlisted.has(rel), `expected allowlisted wrapper ${rel} to exist and wrap useAnalyticsQuery`).toBe(
        true
      );
    }
    expect(violations).toEqual([]);
  });

  it('D5c(b): pins QUERY_ARRAY_COLUMNS 100% key-for-key and column-for-column against shared/appkit-types/analytics.d.ts', () => {
    const expected = extractAnalyticsArrayColumns(ANALYTICS_DTS);
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(QUERY_ARRAY_COLUMNS).sort();
    expect(actualKeys).toEqual(expectedKeys);

    for (const key of expectedKeys) {
      const actualCols = [...QUERY_ARRAY_COLUMNS[key as CoercibleQueryKey]].sort();
      const expectedCols = [...expected[key]].sort();
      expect(actualCols, `array columns mismatch for query "${key}"`).toEqual(expectedCols);
    }

    // Explicitly pin the 4 known ARRAY<STRING> columns
    expect(QUERY_ARRAY_COLUMNS.canary_latest).toEqual(['reasons']);
    expect(QUERY_ARRAY_COLUMNS.gate_results).toEqual(['reasons', 'stable_tasks_broken']);
    expect(QUERY_ARRAY_COLUMNS.value_work_type_chips).toEqual(['work_types']);
  });

  it('D5c(b): parses JSON-text ARRAY cells cleanly, passes through real arrays, and returns null (never crashes) on malformed JSON', () => {
    expect(coerceSqlArray('["alpha","beta"]')).toEqual(['alpha', 'beta']);
    expect(coerceSqlArray('[]')).toEqual([]);
    const existing = ['already', 'parsed'];
    expect(coerceSqlArray(existing)).toBe(existing);
    expect(coerceSqlArray(null)).toBeNull();
    expect(coerceSqlArray(undefined)).toBeNull();
    expect(coerceSqlArray('')).toBeNull();
    expect(coerceSqlArray('   ')).toBeNull();
    expect(coerceSqlArray('["unterminated')).toBeNull();
    expect(coerceSqlArray('not-json')).toBeNull();
    expect(coerceSqlArray('{"not":"an-array"}')).toBeNull();
    expect(coerceSqlArray('42')).toBeNull();

    // Test every one of the 4 declared ARRAY columns via coerceAnalyticsRows
    const canary = coerceAnalyticsRows('canary_latest', [
      { harness: 'claude-code', reasons: '["pass@1 dropped 20pp","canary failed"]', pass_at_1: '0.50' },
    ] as never);
    expect(canary?.[0]?.reasons).toEqual(['pass@1 dropped 20pp', 'canary failed']);
    expect(canary?.[0]?.pass_at_1).toBe(0.5);

    const gate = coerceAnalyticsRows('gate_results', [
      {
        run_id: 'job-1',
        reasons: '["stable task extract-elf failed","delta -12pp"]',
        stable_tasks_broken: '["extract-elf","regex-log"]',
        pass_at_1: '0.75',
      },
      {
        run_id: 'job-2',
        reasons: '["broken-json',
        stable_tasks_broken: ['already-parsed'],
        pass_at_1: '0.90',
      },
    ] as never);
    expect(gate?.[0]?.reasons).toEqual(['stable task extract-elf failed', 'delta -12pp']);
    expect(gate?.[0]?.stable_tasks_broken).toEqual(['extract-elf', 'regex-log']);
    expect(gate?.[1]?.reasons).toBeNull();
    expect(gate?.[1]?.stable_tasks_broken).toEqual(['already-parsed']);

    const chips = coerceAnalyticsRows('value_work_type_chips', [
      { suite_slug: 'sql-val', work_types: '["sql-migration","bugfix"]', example_count: '4' },
    ] as never);
    expect(chips?.[0]?.work_types).toEqual(['sql-migration', 'bugfix']);
    expect(chips?.[0]?.example_count).toBe(4);
  });

  it('pins QUERY_BOOLEAN_COLUMNS 100% key-for-key and column-for-column against shared/appkit-types/analytics.d.ts', () => {
    const expected = extractAnalyticsBooleanColumns(ANALYTICS_DTS);
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(QUERY_BOOLEAN_COLUMNS).sort();
    expect(actualKeys).toEqual(expectedKeys);

    for (const key of expectedKeys) {
      const actualCols = [...QUERY_BOOLEAN_COLUMNS[key as CoercibleQueryKey]].sort();
      const expectedCols = [...expected[key]].sort();
      expect(actualCols, `boolean columns mismatch for query "${key}"`).toEqual(expectedCols);
    }

    // Explicitly pin all 6 queries declaring SQL BOOLEAN columns
    expect(QUERY_BOOLEAN_COLUMNS.eval_compare_tasks).toEqual([
      'is_reference',
      'is_sandbox_void',
      'is_withheld',
      'is_quarantined',
    ]);
    expect(QUERY_BOOLEAN_COLUMNS.eval_config_versions).toEqual(['is_reference']);
    expect(QUERY_BOOLEAN_COLUMNS.eval_gate_metric_cis).toEqual(['post_gate_hack', 'baseline_post_gate_hack']);
    expect(QUERY_BOOLEAN_COLUMNS.eval_measurements_list).toEqual([
      'needs_you',
      'measurement_sandbox_void',
      'is_reference',
    ]);
    expect(QUERY_BOOLEAN_COLUMNS.integrity_run_flags).toEqual(['answered']);
    expect(QUERY_BOOLEAN_COLUMNS.secret_expiry).toEqual(['newest']);
  });

  it('coerces SQL JSON_ARRAY string booleans ("true"/"false") to JS booleans and anything else to null', () => {
    expect(coerceSqlBoolean(true)).toBe(true);
    expect(coerceSqlBoolean(false)).toBe(false);
    expect(coerceSqlBoolean('true')).toBe(true);
    expect(coerceSqlBoolean('false')).toBe(false);
    expect(coerceSqlBoolean(' TRUE ')).toBe(true);
    expect(coerceSqlBoolean(' FALSE ')).toBe(false);

    expect(coerceSqlBoolean(null)).toBeNull();
    expect(coerceSqlBoolean(undefined)).toBeNull();
    expect(coerceSqlBoolean('')).toBeNull();
    expect(coerceSqlBoolean('   ')).toBeNull();
    expect(coerceSqlBoolean('1')).toBeNull();
    expect(coerceSqlBoolean('0')).toBeNull();
    expect(coerceSqlBoolean('yes')).toBeNull();
    expect(coerceSqlBoolean('no')).toBeNull();
    expect(coerceSqlBoolean('invalid')).toBeNull();
    expect(coerceSqlBoolean(1)).toBeNull();
    expect(coerceSqlBoolean(0)).toBeNull();
    expect(coerceSqlBoolean({})).toBeNull();

    const compareRows = coerceAnalyticsRows('eval_compare_tasks', [
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001',
        task_name: 'task-alpha',
        is_reference: 'true',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        pass_count: '3',
        trial_count: '4',
        agent_p50_sec: '40.5',
      },
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001-cand',
        task_name: 'task-beta',
        is_reference: 'false',
        is_sandbox_void: 'unexpected',
        is_withheld: null,
        is_quarantined: 'true',
        pass_count: '0',
        trial_count: '4',
        agent_p50_sec: null,
      },
    ] as never);
    expect(compareRows?.[0]?.is_reference).toBe(true);
    expect(compareRows?.[0]?.is_sandbox_void).toBe(false);
    expect(compareRows?.[0]?.is_withheld).toBe(false);
    expect(compareRows?.[0]?.is_quarantined).toBe(false);
    expect(compareRows?.[0]?.pass_count).toBe(3);
    expect(compareRows?.[1]?.is_reference).toBe(false);
    expect(compareRows?.[1]?.is_sandbox_void).toBeNull();
    expect(compareRows?.[1]?.is_withheld).toBeNull();
    expect(compareRows?.[1]?.is_quarantined).toBe(true);

    const listRows = coerceAnalyticsRows('eval_measurements_list', [
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001-cand',
        is_reference: 'false',
        needs_you: 'false',
        measurement_sandbox_void: 'false',
        total_measurements: '1',
      },
    ] as never);
    expect(listRows?.[0]?.is_reference).toBe(false);
    expect(listRows?.[0]?.needs_you).toBe(false);
    expect(listRows?.[0]?.measurement_sandbox_void).toBe(false);

    const cfgRows = coerceAnalyticsRows('eval_config_versions', [
      { run_id: 'job-1001', is_reference: 'false', measurement_count: '2', skills: '["example-skill"]' },
    ] as never);
    expect(cfgRows?.[0]?.is_reference).toBe(false);

    const ciRows = coerceAnalyticsRows('eval_gate_metric_cis', [
      { run_id: 'job-1001', post_gate_hack: 'false', baseline_post_gate_hack: 'true' },
    ] as never);
    expect(ciRows?.[0]?.post_gate_hack).toBe(false);
    expect(ciRows?.[0]?.baseline_post_gate_hack).toBe(true);

    const flagRows = coerceAnalyticsRows('integrity_run_flags', [{ run_id: 'job-1001', answered: 'false' }] as never);
    expect(flagRows?.[0]?.answered).toBe(false);

    const secretRows = coerceAnalyticsRows('secret_expiry', [
      { principal_name: 'cap-probe', newest: 'true', days_left: '45' },
    ] as never);
    expect(secretRows?.[0]?.newest).toBe(true);
  });
});
