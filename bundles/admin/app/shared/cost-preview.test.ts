import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadPricesAsUser } from '../server/benchmarks';
import { applyEditPricesAndDiff, parseEditPricesJson } from '../server/input-edits';
import {
  canonicalCostPreviewPayload,
  expandModelLookupKeys,
  previewCost,
  type HistoryRow,
  type PriceEntry,
} from './cost-preview';

interface FixtureCase {
  name: string;
  model: string;
  tasks: number;
  attempts: number;
  n_concurrent?: number;
  rpm_limit?: number | null;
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
    rate_limit?: {
      known: boolean;
      rate_limit_risk: boolean | null;
      projected_peak_rpm: number | null;
      recommended_max_n_concurrent: number | null;
      sample_trials?: number;
      display_contains?: string;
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
        rpmLimit: tc.rpm_limit ?? null,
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
      if (tc.expected.rate_limit) {
        expect(out.rate_limit?.known).toBe(tc.expected.rate_limit.known);
        expect(out.rate_limit?.rate_limit_risk).toBe(tc.expected.rate_limit.rate_limit_risk);
        expect(out.rate_limit?.projected_peak_rpm).toBe(tc.expected.rate_limit.projected_peak_rpm);
        expect(out.rate_limit?.recommended_max_n_concurrent).toBe(tc.expected.rate_limit.recommended_max_n_concurrent);
        if (tc.expected.rate_limit.sample_trials !== undefined) {
          expect(out.rate_limit?.sample_trials).toBe(tc.expected.rate_limit.sample_trials);
        }
        if (tc.expected.rate_limit.display_contains !== undefined) {
          expect(out.rate_limit?.display).toContain(tc.expected.rate_limit.display_contains);
        }
      } else {
        expect(out.rate_limit ?? null).toBeNull();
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

  it('expandModelLookupKeys strips generic <prefix>/, system.ai., databricks-, and date suffixes without hard-coding providers', () => {
    expect(expandModelLookupKeys('anthropic/cat.cap_gateway.coding_default')).toEqual([
      'anthropic/cat.cap_gateway.coding_default',
      'cat.cap_gateway.coding_default',
    ]);
    expect(expandModelLookupKeys('custom-provider/cat.cap_gateway.coding_codex')).toEqual([
      'custom-provider/cat.cap_gateway.coding_codex',
      'cat.cap_gateway.coding_codex',
    ]);
    expect(expandModelLookupKeys('models/system.ai.databricks-claude-opus-5-5@20260929')).toContain('claude-opus-5-5');
    expect(expandModelLookupKeys('databricks/system.ai.databricks-claude-sonnet-5-5')).toContain('claude-sonnet-5-5');
    expect(expandModelLookupKeys('claude-sonnet-5-5-mini')).toEqual(['claude-sonnet-5-5-mini']);
    expect(expandModelLookupKeys('  ')).toEqual([]);
    expect(expandModelLookupKeys('prefix/')).toEqual(['prefix/']);
  });

  it('matches live harbor_trial_usage service & destination forms for Benchmarks (<provider>/<svc>) and Measure (system.ai.databricks-<dest>)', () => {
    const livePrices: Record<string, PriceEntry> = {
      'claude-sonnet-5-5': { input: 4.3542, cache_read: 0.1111, output: 10.5265, kind: 'fitted', source: 'live' },
      'claude-opus-5-5': { input: 8.469, cache_read: 0.2183, output: 23.6741, kind: 'fitted', source: 'live' },
    };
    const liveLikeHistory: HistoryRow[] = [
      ...Array.from({ length: 4 }, () => ({
        model: 'prod_cat.cap_gateway.coding_default',
        suite: 'suites/calibrated.yaml',
        destination_models: ['claude-sonnet-5-5'],
        reward_valid: true,
        reward: 1,
        input_tokens: 100_000,
        cache_tokens: 80_000,
        output_tokens: 2_000,
        duration_sec: 90,
      })),
      ...Array.from({ length: 3 }, () => ({
        model: 'prod_cat.cap_gateway.coding_opus',
        suite: 'envs/prod/suites/own-work.yaml',
        destination_models: ['claude-opus-5-5'],
        reward_valid: true,
        reward: 0,
        input_tokens: 200_000,
        cache_tokens: 150_000,
        output_tokens: 5_000,
        duration_sec: 150,
      })),
      ...Array.from({ length: 2 }, () => ({
        model: 'prod_cat.cap_gateway.coding_opus',
        suite: 'envs/prod/suites/own-work.yaml',
        destination_models: ['claude-haiku-5-5', 'claude-opus-5-5'],
        reward_valid: true,
        reward: 1,
        input_tokens: 200_000,
        cache_tokens: 150_000,
        output_tokens: 5_000,
        duration_sec: 150,
      })),
      ...Array.from({ length: 3 }, () => ({
        model: 'prod_cat.cap_gateway.coding_codex',
        suite: 'suites/smoke.yaml',
        destination_models: ['gpt-6-1-sol'],
        reward_valid: true,
        reward: 1,
        input_tokens: 80_000,
        cache_tokens: 50_000,
        output_tokens: 1_000,
        duration_sec: 60,
      })),
    ];

    // 1. Benchmarks Step 3: anthropic/<cat>.cap_gateway.coding_default matches bare service in harbor_trial_usage.
    const benchOut = previewCost({
      tasks: 1,
      attempts: 1,
      model: 'anthropic/prod_cat.cap_gateway.coding_default',
      prices: livePrices,
      history: liveLikeHistory,
    });
    expect(benchOut.known).toBe(true);
    expect(benchOut.sample_trials).toBe(4);
    expect(benchOut.destination_model).toBe('claude-sonnet-5-5');
    expect(benchOut.estimated_median_usd).toBeGreaterThan(0);

    // 2. Measure modal: live UC destination system.ai.databricks-claude-opus-5-5 matches bare destination_models ["claude-opus-5-5"].
    const measureOpus = previewCost({
      tasks: 10,
      attempts: 4,
      model: 'system.ai.databricks-claude-opus-5-5',
      suite: 'envs/prod/suites/own-work.yaml',
      prices: livePrices,
      history: liveLikeHistory,
    });
    expect(measureOpus.known).toBe(true);
    expect(measureOpus.sample_trials).toBe(3);
    expect(measureOpus.history_scope).toBe('suite');
    expect(measureOpus.destination_model).toBe('claude-opus-5-5');
    expect(measureOpus.estimated_median_usd).toBeGreaterThan(0);

    // 3. Legacy provider-prefixed destination (databricks/system.ai.databricks-claude-opus-5-5) matches identically.
    const measurePrefixedOpus = previewCost({
      tasks: 10,
      attempts: 4,
      model: 'databricks/system.ai.databricks-claude-opus-5-5',
      suite: 'envs/prod/suites/own-work.yaml',
      prices: livePrices,
      history: liveLikeHistory,
    });
    expect(measurePrefixedOpus.known).toBe(true);
    expect(measurePrefixedOpus.sample_trials).toBe(3);
    expect(measurePrefixedOpus.estimated_median_usd).toBe(measureOpus.estimated_median_usd);

    // 4. Unpriced model with provider prefix matches history and reports the unpriced destination (never "0 valid trials").
    const codexOut = previewCost({
      tasks: 1,
      attempts: 1,
      model: 'openai/prod_cat.cap_gateway.coding_codex',
      suite: 'suites/smoke.yaml',
      prices: livePrices,
      history: liveLikeHistory,
    });
    expect(codexOut.known).toBe(false);
    expect(codexOut.sample_trials).toBe(3);
    expect(codexOut.destination_model).toBe('gpt-6-1-sol');
    expect(codexOut.reason).toContain('gpt-6-1-sol has no price in prices.yaml');

    // 5. Mixed-model skip count also recognizes normalized destination names (e.g. system.ai.databricks-claude-haiku-5-5).
    const haikuOut = previewCost({
      tasks: 5,
      attempts: 1,
      model: 'system.ai.databricks-claude-haiku-5-5',
      prices: livePrices,
      history: liveLikeHistory,
    });
    expect(haikuOut.known).toBe(false);
    expect(haikuOut.sample_trials).toBe(0);
    expect(haikuOut.reason).toContain('2 skipped for mixed models');

    // 6. Prototype keys in destination_models are never resolved from Object.prototype.
    const protoOut = previewCost({
      tasks: 1,
      attempts: 1,
      model: 'toString',
      prices: livePrices,
      history: Array.from({ length: 3 }, () => ({
        model: 'prod_cat.cap_gateway.proto',
        destination_models: ['toString'],
        reward_valid: true,
        reward: 1,
        input_tokens: 1000,
        cache_tokens: 0,
        output_tokens: 100,
      })),
    });
    expect(protoOut.known).toBe(false);
    expect(protoOut.reason).toContain('toString has no price in prices.yaml');
  });
});
