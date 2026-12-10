import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadPricesAsUser } from '../server/benchmarks';
import { applyEditPricesAndDiff, parseEditPricesJson } from '../server/input-edits';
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

  it('end-to-end remove_price leaves prices.yaml empty ({}) and gates cost preview to "unknown" (never $0)', async () => {
    const initialParsed = parseEditPricesJson(
      JSON.stringify([
        {
          op: 'set_price',
          model: 'claude-sonnet-5-5',
          input_per_1m_usd: 3.0,
          output_per_1m_usd: 15.0,
          cache_read_per_1m_usd: 0.3,
          kind: 'list',
          source: 'contracted workspace rate',
        },
      ])
    );
    const initialApplied = applyEditPricesAndDiff({
      target: 'prod',
      currentPrices: {},
      ops: initialParsed.ops,
      editsJson: initialParsed.editsJson,
    });

    const history: HistoryRow[] = Array.from({ length: 3 }, () => ({
      model: 'prod_cat.cap_gateway.coding_default',
      suite: 'suites/calibrated.yaml',
      destination_models: ['claude-sonnet-5-5'],
      reward_valid: true,
      reward: 1,
      input_tokens: 100_000,
      cache_tokens: 20_000,
      output_tokens: 10_000,
      duration_sec: 45,
    }));

    const beforePreview = previewCost({
      tasks: 5,
      attempts: 1,
      model: 'prod_cat.cap_gateway.coding_default',
      prices: initialApplied.newPrices,
      history,
    });
    expect(beforePreview.known).toBe(true);
    expect(beforePreview.estimated_median_usd).toBeGreaterThan(0);

    // Remove the last price via remove_price -> renders "{}\n" -> loadPricesAsUser returns {} -> previewCost is "unknown"
    const rmParsed = parseEditPricesJson(JSON.stringify([{ op: 'remove_price', model: 'claude-sonnet-5-5' }]));
    const rmApplied = applyEditPricesAndDiff({
      target: 'prod',
      currentPrices: initialApplied.newPrices,
      ops: rmParsed.ops,
      editsJson: rmParsed.editsJson,
    });
    expect(rmApplied.renderedYaml).toBe('{}\n');

    const encodedInstallRecord = {
      content: Buffer.from(
        JSON.stringify({ release: 'a'.repeat(64), status: 'finished', inputs_digest: 'b'.repeat(64) }),
        'utf8'
      ).toString('base64'),
    };
    const loadedAfterRemove = await loadPricesAsUser({
      catalog: 'prod_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      runSql: vi.fn().mockResolvedValue([[rmApplied.renderedYaml]]),
      exportWorkspace: vi.fn().mockResolvedValue(encodedInstallRecord),
    });
    expect(loadedAfterRemove.prices).toEqual({});

    const afterPreview = previewCost({
      tasks: 5,
      attempts: 1,
      model: 'prod_cat.cap_gateway.coding_default',
      prices: loadedAfterRemove.prices,
      history,
    });
    expect(afterPreview.known).toBe(false);
    expect(afterPreview.display).toBe('unknown');
    expect(afterPreview.display).not.toContain('$0');
    expect(afterPreview.per_trial_median_usd).toBeNull();
    expect(afterPreview.per_trial_p75_usd).toBeNull();
    expect(afterPreview.estimated_median_usd).toBeNull();
    expect(afterPreview.estimated_p75_usd).toBeNull();
    expect(afterPreview.reason).toContain('claude-sonnet-5-5 has no price in prices.yaml');
  });

  it('uses "valid single-model trials" and reports "mixed models" when multi-model (e.g. primary + aux) trials are skipped without pricing them', () => {
    const mixedHistory: HistoryRow[] = Array.from({ length: 4 }, () => ({
      model: 'prod_cat.cap_gateway.coding_opus',
      suite: 'suites/calibrated.yaml',
      destination_models: ['claude-opus-5-5', 'claude-haiku-5-5'],
      reward_valid: true,
      reward: 1,
      input_tokens: 100_000,
      cache_tokens: 20_000,
      output_tokens: 10_000,
      duration_sec: 120,
    }));
    const out = previewCost({
      tasks: 5,
      attempts: 2,
      model: 'prod_cat.cap_gateway.coding_opus',
      prices: { 'claude-opus-5-5': { input: 5, cache_read: 0.5, output: 25 } },
      history: mixedHistory,
    });
    expect(out.known).toBe(false);
    expect(out.sample_trials).toBe(0);
    expect(out.estimated_median_usd).toBeNull();
    expect(out.reason).toContain('0 valid single-model trials');
    expect(out.reason).toContain('4 skipped for mixed models');
    expect(out.reason).not.toContain('non-fallback');

    const emptyOut = previewCost({
      tasks: 5,
      attempts: 2,
      model: 'prod_cat.cap_gateway.coding_opus',
      prices: { 'claude-opus-5-5': { input: 5, cache_read: 0.5, output: 25 } },
      history: [],
    });
    expect(emptyOut.known).toBe(false);
    expect(emptyOut.reason).toContain('0 valid single-model trials');
    expect(emptyOut.reason).not.toContain('non-fallback');
    expect(emptyOut.reason).not.toContain('mixed models');
  });
});
