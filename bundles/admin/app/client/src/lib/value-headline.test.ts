import { describe, expect, it } from 'vitest';
import {
  buildValueHeadlineModel,
  formatObservedUsageLine,
  MAX_HEADLINE_ROWS,
  type ValueHeadlineGateRow,
} from './value-headline';

function makeRow(overrides: Partial<ValueHeadlineGateRow> = {}): ValueHeadlineGateRow {
  return {
    suite: 'suites/bug-fixes.yaml',
    suite_slug: 'bug-fixes',
    run_id: 'job-1001',
    verdict: 'improvement',
    pass_at_1: 0.84,
    baseline_pass_at_1: 0.58,
    delta: 0.26,
    est_list_cost_per_success: 0.18,
    gated_at: '2026-12-01T10:00:00Z',
    valid_trials: 24,
    tasks: 8,
    card_verdict: 'safe',
    card_better: 'true',
    card_costs_more: 'no rise in input tokens per trial',
    p50_sec: 130,
    trial_count: 27,
    ...overrides,
  };
}

describe('value-headline (O-1)', () => {
  it('returns empty state when there are no gated runs, preserving Observed footer if live activity exists', () => {
    const model = buildValueHeadlineModel({
      gateRows: [],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
      observedUsage: {
        hasAnyActivity: true,
        activeDevs7d: 14,
        humanSessions7d: 112,
        costPerActiveDevDay: 3.4,
      },
    });
    expect(model.state).toBe('empty');
    expect(model.observedLine).toBe(
      'Observed (last 7 days): 14 active developers · 112 sessions · $3.40 per active developer-day.'
    );
  });

  it('formats unpriced observed spend as unknown (never $0)', () => {
    expect(
      formatObservedUsageLine({
        hasAnyActivity: true,
        activeDevs7d: 1,
        humanSessions7d: 1,
        costPerActiveDevDay: null,
      })
    ).toBe('Observed (last 7 days): 1 active developer · 1 session · unknown spend per active developer-day.');
  });

  it('renders Better verdict with "improved", exact valid_trials & tasks, Est. list cost label, Median agent time label, and linked change', () => {
    const model = buildValueHeadlineModel({
      gateRows: [makeRow()],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map([['job-1001', 'chg-swap-sonnet']]),
    });
    expect(model.state).toBe('ready');
    if (model.state !== 'ready') return;
    expect(model.items).toHaveLength(1);
    const item = model.items[0];
    expect(item.kind).toBe('better');
    expect(item.sentence).toBe(
      'On bug-fix tasks, agents improved from 58% to 84% (+26 pts), measured on 24 trials across 8 tasks.'
    );
    expect(item.estListCostLabel).toBe('Est. list cost per solved task: $0.18');
    expect(item.medianTimeLabel).toBe('Median agent time per task: 2m 10s');
    expect(item.linkedChangeId).toBe('chg-swap-sonnet');
    expect(item.showVerdictInMeta).toBe(true);
    expect(item.verdictLabel).toBe('Better');
    expect(item.sentence).not.toMatch(/hours saved/i);
  });

  it('uses co-owner Safe wording (NEVER "improved") when Safe has a positive delta, and held-steady wording when delta <= 0', () => {
    const model = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/bug-fixes.yaml',
          suite_slug: 'bug-fixes',
          run_id: 'job-safe-pos',
          verdict: 'no_detectable_change',
          pass_at_1: 0.78,
          baseline_pass_at_1: 0.7,
          delta: 0.08,
          valid_trials: 18,
          tasks: null,
          card_verdict: 'safe',
          card_better: 'false',
          est_list_cost_per_success: null,
        }),
        makeRow({
          suite: 'suites/sql-migrations.yaml',
          suite_slug: 'sql-migrations',
          run_id: 'job-safe-steady',
          verdict: 'no_detectable_change',
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.82,
          delta: -0.02,
          valid_trials: 20,
          tasks: null,
          card_verdict: 'safe',
          card_better: 'false',
          est_list_cost_per_success: 0.19,
        }),
      ],
      workTypeChipsBySlug: new Map([
        ['bug-fixes', ['bug-fix']],
        ['sql-migrations', ['sql-migration']],
      ]),
      linkedChangeByRunId: new Map(),
    });
    expect(model.state).toBe('ready');
    if (model.state !== 'ready') return;

    const pos = model.items.find((i) => i.suiteSlug === 'bug-fixes')!;
    expect(pos.kind).toBe('safe_positive');
    expect(pos.sentence).toBe(
      "On bug-fix tasks, the pass rate was 78% against 70% before (+8 pts), measured on 18 trials. That's within the margin, so it isn't a proven gain yet. Verdict: Safe (no worse)."
    );
    expect(pos.sentence).not.toMatch(/\bimproved\b/i);
    expect(pos.estListCostLabel).toBe('Est. list cost per solved task: unknown');
    expect(pos.estListCostLabel).not.toContain('$0');
    expect(pos.showVerdictInMeta).toBe(false);

    const steady = model.items.find((i) => i.suiteSlug === 'sql-migrations')!;
    expect(steady.kind).toBe('safe_steady');
    expect(steady.sentence).toBe(
      'On sql-migration tasks, agents held steady at 80% (82% before, within the margin), measured on 20 trials.'
    );
    expect(steady.sentence).not.toMatch(/\bimproved\b/i);
  });

  it('never says "improved" on no_baseline, no_breakage, or inconclusive, and routes to Evaluations', () => {
    const model = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/bug-fixes.yaml',
          suite_slug: 'bug-fixes',
          run_id: 'job-nb',
          verdict: 'no_baseline',
          pass_at_1: 0.75,
          baseline_pass_at_1: null,
          delta: null,
          valid_trials: 12,
          tasks: null,
          card_verdict: 'incomplete',
          card_better: 'false',
        }),
        makeRow({
          suite: 'suites/refactors.yaml',
          suite_slug: 'refactors',
          run_id: 'job-inc',
          verdict: 'no_detectable_change',
          pass_at_1: 0.78,
          baseline_pass_at_1: 0.7,
          delta: 0.08,
          valid_trials: 10,
          tasks: null,
          card_verdict: 'inconclusive',
          card_better: 'false',
        }),
      ],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(model.state).toBe('ready');
    if (model.state !== 'ready') return;
    for (const item of model.items) {
      expect(item.sentence).not.toMatch(/\bimproved\b/i);
      expect(item.nextActionLabel).toBe('Next: open Evaluations');
      expect(item.nextActionTo).toBe('/evals');
    }
    expect(model.items.find((i) => i.suiteSlug === 'bug-fixes')?.sentence).toContain(
      "There's no accepted baseline yet."
    );
    expect(model.items.find((i) => i.suiteSlug === 'refactors')?.sentence).toContain(
      'More trials are needed to prove a change against the baseline.'
    );
  });

  it('anti-cherry-picking: uses ONLY the latest gated run per suite and surfaces Worse/Broken ahead of Better wins', () => {
    const model = buildValueHeadlineModel({
      gateRows: [
        // Older Better run on bug-fixes — MUST be ignored in favor of newer Broken run!
        makeRow({
          suite: 'suites/bug-fixes.yaml',
          suite_slug: 'bug-fixes',
          run_id: 'job-old-better',
          gated_at: '2026-11-28T10:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          delta: 0.25,
        }),
        // Newer Broken run on bug-fixes
        makeRow({
          suite: 'suites/bug-fixes.yaml',
          suite_slug: 'bug-fixes',
          run_id: 'job-new-broken',
          gated_at: '2026-12-01T12:00:00Z',
          verdict: 'regression',
          card_verdict: 'broken',
          card_better: 'false',
          valid_trials: 20,
          tasks: null,
        }),
        // Separate suite that is Better
        makeRow({
          suite: 'suites/sql-migrations.yaml',
          suite_slug: 'sql-migrations',
          run_id: 'job-sql-better',
          gated_at: '2026-12-01T11:00:00Z',
          card_verdict: 'safe',
          card_better: 'true',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.7,
          delta: 0.2,
          valid_trials: 15,
          tasks: 5,
        }),
      ],
      workTypeChipsBySlug: new Map([
        ['bug-fixes', ['bug-fix']],
        ['sql-migrations', ['sql-migration']],
      ]),
      linkedChangeByRunId: new Map(),
    });

    expect(model.state).toBe('ready');
    if (model.state !== 'ready') return;
    expect(model.items).toHaveLength(2);
    // Broken suite surfaces FIRST ahead of Better win, never hidden behind old Better run
    expect(model.items[0].suiteSlug).toBe('bug-fixes');
    expect(model.items[0].kind).toBe('broken');
    expect(model.items[0].runId).toBe('job-new-broken');
    expect(model.items[0].sentence).toBe(
      'The latest bug-fix evaluation failed a hard safety or stability check, measured on 20 trials.'
    );
    expect(model.items[0].sentence).not.toMatch(/\bimproved\b/i);

    expect(model.items[1].suiteSlug).toBe('sql-migrations');
    expect(model.items[1].kind).toBe('better');
  });

  it('shows starter_only state when only smoke/starter/calibrated runs exist without own-work tags, and caps ready rows at MAX_HEADLINE_ROWS', () => {
    const starterModel = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/smoke.yaml',
          suite_slug: 'smoke',
          run_id: 'job-smoke-1',
          pass_at_1: 0.8,
          baseline_pass_at_1: null,
          delta: null,
          valid_trials: 5,
          tasks: null,
          card_verdict: 'incomplete',
          card_better: 'false',
          est_list_cost_per_success: null,
        }),
      ],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(starterModel.state).toBe('starter_only');
    if (starterModel.state === 'starter_only') {
      expect(starterModel.sentence).toContain('Only starter checks have run so far (80% solved, measured on 5 trials)');
      expect(starterModel.estListCostLabel).toBe('Est. list cost per solved task: unknown');
    }

    // 4 real suites -> capped at MAX_HEADLINE_ROWS (3) with overflowCount === 1
    const fourSuites = ['s1', 's2', 's3', 's4'].map((slug, idx) =>
      makeRow({
        suite: `suites/${slug}.yaml`,
        suite_slug: slug,
        run_id: `job-${idx}`,
        gated_at: `2026-12-0${idx + 1}T10:00:00Z`,
      })
    );
    const capped = buildValueHeadlineModel({
      gateRows: fourSuites,
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(capped.state).toBe('ready');
    if (capped.state === 'ready') {
      expect(capped.items).toHaveLength(MAX_HEADLINE_ROWS);
      expect(capped.overflowCount).toBe(1);
    }
  });

  it('escapes invisible Unicode characters in work_type tags and suite slugs', () => {
    const model = buildValueHeadlineModel({
      gateRows: [makeRow()],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug\u200bfix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(model.state).toBe('ready');
    if (model.state === 'ready') {
      expect(model.items[0].subject).toBe('bug<U+200B>fix');
      expect(model.items[0].sentence).toContain('bug<U+200B>fix');
    }
  });
});
