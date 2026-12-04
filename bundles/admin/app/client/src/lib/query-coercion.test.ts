import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { coerceAnalyticsRows, coerceSqlNumber, QUERY_NUMERIC_COLUMNS, type CoercibleQueryKey } from './query-coercion';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, '../../..');
const ANALYTICS_DTS = readFileSync(resolve(APP_ROOT, 'shared/appkit-types/analytics.d.ts'), 'utf8');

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

  it('(c) guards against bypassing the coerced useSwrAnalyticsQuery boundary or re-adding ad-hoc numeric coercion on SQL rows in pages/components', () => {
    const dirs = [resolve(APP_ROOT, 'client/src/pages'), resolve(APP_ROOT, 'client/src/components')];
    const violations: string[] = [];

    for (const dir of dirs) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue;
        if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
        const src = readFileSync(resolve(dir, file), 'utf8');
        if (/\buseAnalyticsQuery\b/.test(src)) {
          violations.push(`${file}: direct useAnalyticsQuery call bypasses coerced useSwrAnalyticsQuery boundary`);
        }
        if (/\btoFiniteNumber\b/.test(src)) {
          violations.push(`${file}: per-site toFiniteNumber helper must not mask uncoerced SQL cells`);
        }
        if (/Number\.isFinite\(\s*[a-zA-Z_$][\w$]*\.sampled_cost\b/.test(src)) {
          violations.push(
            `${file}: Number.isFinite on sampled_cost fails on raw SQL strings; rely on boundary coercion`
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
