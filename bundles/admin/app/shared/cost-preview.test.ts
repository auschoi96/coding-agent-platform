import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalCostPreviewPayload, previewCost, type HistoryRow, type PriceEntry } from './cost-preview';

interface FixtureCase {
  name: string;
  model: string;
  tasks: number;
  attempts: number;
  n_concurrent?: number;
  suite?: string | null;
  history: HistoryRow[];
  expected: {
    known: boolean;
    sample_trials: number;
    destination_model: string | null;
    estimated_median_usd: number | null;
    estimated_p75_usd: number | null;
    display_contains: string;
    reason_contains: string;
    timing?: {
      known: boolean;
      wall_median_sec: number | null;
      wall_p75_sec: number | null;
    };
  };
}

interface FixtureFile {
  prices: Record<string, PriceEntry>;
  cases: FixtureCase[];
}

const fixturePath = path.resolve(
  import.meta.dirname,
  '../../../../evals/harbor/tests/fixtures/cost-preview-cases.json'
);
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as FixtureFile;

describe('cost-preview Python/TypeScript parity fixture', () => {
  for (const tc of fixture.cases) {
    it(tc.name, () => {
      const out = previewCost({
        tasks: tc.tasks,
        attempts: tc.attempts,
        model: tc.model,
        prices: fixture.prices,
        history: tc.history,
        suite: tc.suite ?? null,
        nConcurrent: tc.n_concurrent ?? null,
      });
      expect(out.known).toBe(tc.expected.known);
      expect(out.sample_trials).toBe(tc.expected.sample_trials);
      expect(out.destination_model).toBe(tc.expected.destination_model);
      expect(out.estimated_median_usd).toBe(tc.expected.estimated_median_usd);
      expect(out.estimated_p75_usd).toBe(tc.expected.estimated_p75_usd);
      expect(out.display).toContain(tc.expected.display_contains);
      if (tc.expected.reason_contains) {
        expect(out.reason).toContain(tc.expected.reason_contains);
      } else {
        expect(out.reason).toBe('');
      }
      if (tc.expected.timing) {
        expect(out.timing?.known).toBe(tc.expected.timing.known);
        expect(out.timing?.wall_median_sec).toBe(tc.expected.timing.wall_median_sec);
        expect(out.timing?.wall_p75_sec).toBe(tc.expected.timing.wall_p75_sec);
      }
    });
  }

  it('produces identical canonical payload for identical previews and differs when cost changes', () => {
    const first = fixture.cases[0];
    const a = previewCost({
      tasks: first.tasks,
      attempts: first.attempts,
      model: first.model,
      prices: fixture.prices,
      history: first.history,
    });
    const b = previewCost({
      tasks: first.tasks,
      attempts: first.attempts,
      model: first.model,
      prices: {},
      history: first.history,
    });
    expect(canonicalCostPreviewPayload(a)).toBe(canonicalCostPreviewPayload({ ...a }));
    expect(canonicalCostPreviewPayload(a)).not.toBe(canonicalCostPreviewPayload(b));
  });
});
