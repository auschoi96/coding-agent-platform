import { describe, expect, it } from 'vitest';
import { pct, pctInt } from '@/lib/format';
import { ON_CHANGE_CROSS_TIME_CAVEAT } from '@app/shared/measurement-group';
import {
  buildValueHeadlineModel,
  observedWindow,
  splitValueAttempts,
  formatNonValueEmptyCopy,
  formatNonValuePopulatedCopy,
  formatObservedUsageLine,
  formatSampleSizeLabel,
  hasRecordedSampleSeed,
  isSeededValueSuiteRow,
  isValueSuiteRole,
  MAX_HEADLINE_ROWS,
  UNSEEDED_VALUE_SUITE_HEADING,
  VALUE_SUITES_ONLY,
  type ValueHeadlineGateRow,
} from '@/lib/value-headline';

describe('Observed outcomes and the most recent value attempt', () => {
  it('includes unsuccessful spend, counting only priced completions in the denominator', () => {
    const row = (sampled_cost: number | null, sampled_done = 1, started_at = '2026-01-01') => ({
      sampled_cost,
      sampled_done,
      sampled_judged: 1,
      started_at,
    });
    const window = (...rows: ReturnType<typeof row>[]) =>
      observedWindow(rows, Date.parse('2026-01-01'), Date.parse('2026-01-02'));
    expect(window(row(3), row(null), row(1, 0), row(20, 1, '2026-01-02'))).toMatchObject({
      cost: 4,
      done: 2,
      judged: 3,
      pricedDone: 1,
      share: 2 / 3,
    });
    expect(window(row(null), row(1, 0)).cost).toBeNull();
    expect(window(row(0)).cost).toBe(0);
  });
  it('keeps a newer incomplete attempt distinct even when the older completed run was better', () => {
    const older = makeRow({ gated_at: '2026-01-02' });
    const attempt = makeRow({ run_id: 'job-2', card_verdict: 'incomplete', gated_at: '2026-01-03' });
    expect(splitValueAttempts([attempt, older])).toEqual({
      completed: [older],
      warnings: [{ attempt, previous: older }],
    });
    expect(splitValueAttempts([attempt]).completed).toEqual([]);
    expect(splitValueAttempts([attempt, { ...older, gated_at: '2026-01-04' }]).warnings).toEqual([]);
    expect(splitValueAttempts([older, { ...attempt, suite: 'other' }]).warnings[0].previous).toBeUndefined();
  });
});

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
    suite_role: 'value',
    launch_mode: 'measure_first',
    sample_seed: 'seed-default',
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
      expect(item.nextActionTo).toBe('/evals?view=evals');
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
    expect(model.items[0].nextActionTo).toBe('/evals?view=evals');
    expect(model.items[0].sentence).toBe(
      'The latest bug-fix evaluation failed a hard safety or stability check, measured on 20 trials.'
    );
    expect(model.items[0].sentence).not.toMatch(/\bimproved\b/i);

    expect(model.items[1].suiteSlug).toBe('sql-migrations');
    expect(model.items[1].kind).toBe('better');
    expect(model.items[1].nextActionTo).toBeNull();
  });

  it('shows starter_only state when only smoke/starter/calibrated runs exist without own-work tags, and caps ready rows at MAX_HEADLINE_ROWS', () => {
    const starterModel = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/smoke.yaml',
          suite_slug: 'smoke',
          run_id: 'job-smoke-1',
          verdict: 'no_baseline',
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

describe('value-headline basis invariant (O-4)', () => {
  // Real Opus 5.5 vs Sonnet 5.5 gate row numbers: weighted pass@1 == weighted baseline == 0.7167,
  // while unweighted per-task delta = +0.020, 95% CI = [-0.105, +0.145], MDE = 0.172.
  const opusBase = {
    suite: 'suites/opus-eval.yaml',
    suite_slug: 'opus-eval',
    run_id: 'job-opus-55',
    pass_at_1: 0.7167,
    baseline_pass_at_1: 0.7167,
    delta: 0.02,
    ci_low: -0.105,
    ci_high: 0.145,
    mde: 0.172,
    valid_trials: 49,
    tasks: 10,
  };

  it('drops weighted pass rates and prints verdict basis (delta, interval, MDE) on real Opus numbers for worse, safe, and better rungs', () => {
    const cases: Array<{
      name: string;
      overrides: Partial<ValueHeadlineGateRow>;
      expectedKind: string;
      expectImproved: boolean;
      expectSafeSuffix: boolean;
    }> = [
      {
        name: 'worse',
        overrides: {
          ...opusBase,
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
        },
        expectedKind: 'worse',
        expectImproved: false,
        expectSafeSuffix: false,
      },
      {
        name: 'safe',
        overrides: {
          ...opusBase,
          verdict: 'no_detectable_change',
          card_verdict: 'safe',
          card_better: 'false',
        },
        expectedKind: 'safe_positive',
        expectImproved: false,
        expectSafeSuffix: true,
      },
      {
        name: 'better',
        overrides: {
          ...opusBase,
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
        },
        expectedKind: 'better',
        expectImproved: true,
        expectSafeSuffix: false,
      },
    ];

    for (const c of cases) {
      const model = buildValueHeadlineModel({
        gateRows: [makeRow(c.overrides)],
        workTypeChipsBySlug: new Map([['opus-eval', ['coding']]]),
        linkedChangeByRunId: new Map(),
      });
      expect(model.state, c.name).toBe('ready');
      if (model.state !== 'ready') continue;
      const item = model.items[0];
      expect(item.kind, c.name).toBe(c.expectedKind);
      expect(item.nextActionTo).toBe(c.name === 'worse' ? '/evals?view=evals' : null);
      // Never mix weighted pass rates (72% / 71.7%) with unweighted delta (+2.0 pts).
      expect(item.sentence, `${c.name}: must not print weighted 72%`).not.toContain('72%');
      expect(item.sentence, `${c.name}: must not print weighted 71.7%`).not.toContain('71.7%');
      // Must print the verdict's own basis: delta, 95% interval, and MDE.
      expect(item.sentence, c.name).toContain('+2.0 pts');
      expect(item.sentence, c.name).toContain('-10.5 pts to +14.5 pts');
      expect(item.sentence, c.name).toContain('17.2 pts');
      expect(item.sentence, c.name).toContain('measured on 49 trials across 10 tasks');
      if (c.expectImproved) {
        expect(item.sentence, c.name).toMatch(/improved/i);
      } else {
        expect(item.sentence, c.name).not.toMatch(/improved/i);
      }
      if (c.expectSafeSuffix) {
        expect(item.sentence, c.name).toContain(
          "That's within the margin, so it isn't a proven gain yet. Verdict: Safe (no worse)."
        );
      }
    }
  });

  it('also drops weighted pass rates on mixed-basis rows when ci_low/ci_high/mde are omitted (current SQL shape) and on safe_steady', () => {
    const safeNoCi = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          ...opusBase,
          ci_low: undefined,
          ci_high: undefined,
          mde: undefined,
          verdict: 'no_detectable_change',
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
      workTypeChipsBySlug: new Map([['opus-eval', ['coding']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(safeNoCi.state).toBe('ready');
    if (safeNoCi.state === 'ready') {
      const s = safeNoCi.items[0].sentence;
      expect(s).not.toContain('72%');
      expect(s).toContain('+2.0 pts');
      expect(s).not.toContain('interval');
      expect(s).toContain("That's within the margin, so it isn't a proven gain yet. Verdict: Safe (no worse).");
    }

    const steadyMixed = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          ...opusBase,
          delta: -0.02,
          ci_low: -0.145,
          ci_high: 0.105,
          verdict: 'no_detectable_change',
          card_verdict: 'safe',
          card_better: 'false',
        }),
      ],
      workTypeChipsBySlug: new Map([['opus-eval', ['coding']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(steadyMixed.state).toBe('ready');
    if (steadyMixed.state === 'ready') {
      const s = steadyMixed.items[0].sentence;
      expect(steadyMixed.items[0].kind).toBe('safe_steady');
      expect(s).not.toContain('72%');
      expect(s).toContain('-2.0 pts');
      expect(s).toContain('-14.5 pts to +10.5 pts');
      expect(s).toContain('17.2 pts');
    }
  });

  it('keeps the original pass-rate sentence verbatim when bases agree', () => {
    const model = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/bug-fixes.yaml',
          suite_slug: 'bug-fixes',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          pass_at_1: 0.84,
          baseline_pass_at_1: 0.58,
          delta: 0.26,
        }),
        makeRow({
          suite: 'suites/sql-migrations.yaml',
          suite_slug: 'sql-migrations',
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
          pass_at_1: 0.6,
          baseline_pass_at_1: 0.8,
          delta: -0.2,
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
    const worse = model.items.find((i) => i.suiteSlug === 'sql-migrations')!;
    const better = model.items.find((i) => i.suiteSlug === 'bug-fixes')!;
    expect(worse.sentence).toBe(
      'On sql-migration tasks, the pass rate dropped from 80% to 60% (-20 pts), measured on 24 trials across 8 tasks.'
    );
    expect(better.sentence).toBe(
      'On bug-fix tasks, agents improved from 58% to 84% (+26 pts), measured on 24 trials across 8 tasks.'
    );
  });

  it('handles rounding-edge cases: keeps sentence with printed-rate-consistent delta within tolerance and switches to delta basis when past tolerance or printed digits contradict', () => {
    // 1. Same basis (raw diff 0 <= 0.005), endpoints round to 50% and 60%: derive printed delta (+10 pts) from printed rates.
    const sameBasisRounding = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          pass_at_1: 0.596,
          baseline_pass_at_1: 0.504,
          delta: 0.092,
        }),
      ],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(sameBasisRounding.state).toBe('ready');
    if (sameBasisRounding.state === 'ready') {
      expect(sameBasisRounding.items[0].sentence).toBe(
        'On bug-fix tasks, agents improved from 50% to 60% (+10 pts), measured on 24 trials across 8 tasks.'
      );
    }

    // 2. Tiny drift within 0.5-pt tolerance (0.004 <= 0.005) and printed digits agree (70% -> 80%, +10 pts): keep sentence.
    const withinTol = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.7,
          delta: 0.104,
        }),
      ],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(withinTol.state).toBe('ready');
    if (withinTol.state === 'ready') {
      expect(withinTol.items[0].sentence).toBe(
        'On bug-fix tasks, agents improved from 70% to 80% (+10 pts), measured on 24 trials across 8 tasks.'
      );
    }

    // 3. Just past 0.5-pt tolerance (0.006 > 0.005): drop pass rates and print verdict delta.
    const pastTol = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          pass_at_1: 0.8,
          baseline_pass_at_1: 0.7,
          delta: 0.106,
        }),
      ],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(pastTol.state).toBe('ready');
    if (pastTol.state === 'ready') {
      expect(pastTol.items[0].sentence).not.toContain('70%');
      expect(pastTol.items[0].sentence).not.toContain('80%');
      expect(pastTol.items[0].sentence).toContain('+10.6 pts');
    }

    // 4. Printed-digit contradiction at tolerance edge (0.712 -> 0.714 both round to 71%, while delta 0.006 rounds to +1 pt):
    // must NEVER print "71% against 71% before (+1 pts)".
    const printedContradiction = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          verdict: 'no_detectable_change',
          card_verdict: 'safe',
          card_better: 'false',
          pass_at_1: 0.714,
          baseline_pass_at_1: 0.712,
          delta: 0.006,
        }),
      ],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(printedContradiction.state).toBe('ready');
    if (printedContradiction.state === 'ready') {
      expect(printedContradiction.items[0].sentence).not.toContain('71%');
      expect(printedContradiction.items[0].sentence).toContain('+0.6 pts');
    }
  });
});

describe('E10 value-suites-only filtering, sample size (n), cost, and on_change caveat', () => {
  it('excludes guard, diagnostic, targeted, and unlabelled suites by default (VALUE_SUITES_ONLY = true), and admits them only when valueSuitesOnly is false', () => {
    expect(VALUE_SUITES_ONLY).toBe(true);
    expect(isValueSuiteRole('value')).toBe(true);
    expect(isValueSuiteRole('guard')).toBe(false);
    expect(isValueSuiteRole('diagnostic')).toBe(false);
    expect(isValueSuiteRole('targeted')).toBe(false);
    expect(isValueSuiteRole(null)).toBe(false);
    expect(isValueSuiteRole(undefined)).toBe(false);
    expect(isValueSuiteRole('diagnostic', false)).toBe(true);

    const nonValueRows: ValueHeadlineGateRow[] = [
      makeRow({ suite: 'suites/guard.yaml', suite_slug: 'guard', run_id: 'job-g', suite_role: 'guard' }),
      makeRow({ suite: 'suites/diag.yaml', suite_slug: 'diag', run_id: 'job-d', suite_role: 'diagnostic' }),
      makeRow({ suite: 'suites/targ.yaml', suite_slug: 'targ', run_id: 'job-t', suite_role: 'targeted' }),
      makeRow({ suite: 'suites/legacy.yaml', suite_slug: 'legacy', run_id: 'job-u', suite_role: null }),
    ];

    const excludedModel = buildValueHeadlineModel({
      gateRows: nonValueRows,
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
      nonValueCounts: { unlabelledRuns: 7, guardOrDiagnosticRuns: 3 },
    });
    expect(excludedModel.state).toBe('empty');
    if (excludedModel.state === 'empty') {
      // F1: counts come strictly from the server-side count query (7, 3, 0), NEVER from gateRows.length (4).
      expect(excludedModel.nonValueCounts).toEqual({
        unlabelledRuns: 7,
        guardOrDiagnosticRuns: 3,
        otherRoleRuns: 0,
      });
      expect(excludedModel.nonValueEmptyCopy).toBe(
        "No value suite has run yet, so this page makes no value claim. 7 earlier eval runs and 3 guard or diagnostic runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren't a random sample of your work."
      );
    }
    // F1: both zero case + third other_role_runs bucket so nothing goes uncounted
    expect(formatNonValueEmptyCopy({ unlabelledRuns: 0, guardOrDiagnosticRuns: 0, otherRoleRuns: 0 })).toBe(
      "No value suite has run yet, so this page makes no value claim. 0 earlier eval runs and 0 guard or diagnostic runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren't a random sample of your work."
    );
    expect(formatNonValueEmptyCopy({ unlabelledRuns: 2, guardOrDiagnosticRuns: 4, otherRoleRuns: 1 })).toBe(
      "No value suite has run yet, so this page makes no value claim. 2 earlier eval runs, 4 guard or diagnostic runs, and 1 other-role runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren't a random sample of your work."
    );
    expect(formatNonValuePopulatedCopy({ unlabelledRuns: 5, guardOrDiagnosticRuns: 2, otherRoleRuns: 0 })).toBe(
      "Only suites labelled value appear here. 5 earlier eval runs and 2 guard or diagnostic runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren't a random sample of your work."
    );
    expect(formatNonValuePopulatedCopy({ unlabelledRuns: 5, guardOrDiagnosticRuns: 2, otherRoleRuns: 0 }, true)).toBe(
      "Only value suites with a recorded sample appear here. 5 earlier eval runs and 2 guard or diagnostic runs (all time) are on the Evals page; they check for breakage or diagnose a change, and they aren't a random sample of your work."
    );

    const withFlagOff = buildValueHeadlineModel({
      gateRows: nonValueRows,
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
      valueSuitesOnly: false,
    });
    expect(withFlagOff.state).toBe('ready');

    const mixedModel = buildValueHeadlineModel({
      gateRows: [
        ...nonValueRows,
        makeRow({
          suite: 'suites/prod-value.yaml',
          suite_slug: 'prod-value',
          run_id: 'job-val',
          suite_role: 'value',
          launch_mode: 'on_change',
          card_cross_time_caveat: 'true',
          sample_seed: '42',
          tasks: 16,
          valid_trials: 80,
          est_list_cost_per_success: null,
        }),
        makeRow({
          suite: 'suites/handpicked-value.yaml',
          suite_slug: 'handpicked-value',
          run_id: 'job-val-2',
          suite_role: 'value',
          launch_mode: 'measure_first',
          card_cross_time_caveat: null,
          sample_seed: null,
          tasks: 12,
          valid_trials: 60,
          est_list_cost_per_success: 0.25,
        }),
      ],
      workTypeChipsBySlug: new Map([['prod-value', ['api-fixes']]]),
      linkedChangeByRunId: new Map(),
      nonValueCounts: { unlabelledRuns: 9, guardOrDiagnosticRuns: 4 },
    });
    expect(mixedModel.state).toBe('ready');
    if (mixedModel.state === 'ready') {
      // WP0.2: only the seeded value suite counts in the Value headline; handpicked-value (no sample_seed) is excluded
      expect(mixedModel.items).toHaveLength(1);
      const seeded = mixedModel.items.find((i) => i.suiteSlug === 'prod-value')!;
      expect(seeded.sampleSizeLabel).toBe('n=16 tasks (80 trials)');
      expect(seeded.estListCostLabel).toBe('Est. list cost per solved task: unknown');
      expect(seeded.crossTimeCaveat).toBe(ON_CHANGE_CROSS_TIME_CAVEAT);
      // F3: seeded value suite shows "random sample of your sessions (seed <s>)"
      expect(seeded.sampleBasisLabel).toBe('random sample of your sessions (seed 42)');

      // WP0.2: unseeded value-labelled suite lands in unseededSuites, never in items
      expect(mixedModel.unseededSuites).toHaveLength(1);
      expect(mixedModel.unseededSuites[0]).toMatchObject({
        suite: 'suites/handpicked-value.yaml',
        suiteSlug: 'handpicked-value',
        displayName: 'handpicked-value.yaml',
        runId: 'job-val-2',
      });
      expect(mixedModel.nonValueCountsLine).toContain('Only value suites with a recorded sample appear here.');
      expect(mixedModel.nonValueCountsLine).toContain('9 earlier eval runs and 4 guard or diagnostic runs');
    }

    // 19:33Z rule 3 / 19:44Z: pre-Release Q row with missing launch_mode & missing card_cross_time_caveat fails closed
    const preRqModel = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/legacy-val.yaml',
          suite_slug: 'legacy-val',
          run_id: 'job-prerq',
          suite_role: 'value',
          launch_mode: null,
          card_cross_time_caveat: null,
        }),
      ],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(preRqModel.state).toBe('ready');
    if (preRqModel.state === 'ready') {
      expect(preRqModel.items[0].crossTimeCaveat).toBe(ON_CHANGE_CROSS_TIME_CAVEAT);
      // Without unseeded suites, populated copy stays verbatim
      expect(preRqModel.nonValueCountsLine).toContain('Only suites labelled value appear here.');
    }
  });

  it('formats sample size (n) cleanly across tasks+trials, trials-only, tasks-only, and missing', () => {
    expect(formatSampleSizeLabel(8, 24)).toBe('n=8 tasks (24 trials)');
    expect(formatSampleSizeLabel(1, 1)).toBe('n=1 task (1 trial)');
    expect(formatSampleSizeLabel(null, 18)).toBe('n=18 trials');
    expect(formatSampleSizeLabel(10, null)).toBe('n=10 tasks');
    expect(formatSampleSizeLabel(null, null)).toBe('n unavailable');
  });

  it('WP0.8: 78.7% -> 84.3% (and reversed) prints self-consistent rates and change (+5 pts / -5 pts, never +6 / -6)', () => {
    const better = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          verdict: 'improvement',
          card_verdict: 'better',
          card_better: 'true',
          baseline_pass_at_1: 0.787,
          pass_at_1: 0.843,
          delta: 0.843 - 0.787,
        }),
      ],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(better.state).toBe('ready');
    if (better.state === 'ready') {
      expect(better.items[0].sentence).toBe(
        'On bug-fix tasks, agents improved from 79% to 84% (+5 pts), measured on 24 trials across 8 tasks.'
      );
    }

    const safe = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          verdict: 'no_detectable_change',
          card_verdict: 'safe',
          card_better: 'false',
          baseline_pass_at_1: 0.787,
          pass_at_1: 0.843,
          delta: 0.843 - 0.787,
        }),
      ],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(safe.state).toBe('ready');
    if (safe.state === 'ready') {
      expect(safe.items[0].sentence).toBe(
        "On bug-fix tasks, the pass rate was 84% against 79% before (+5 pts), measured on 24 trials across 8 tasks. That's within the margin, so it isn't a proven gain yet. Verdict: Safe (no worse)."
      );
    }

    const worse = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
          baseline_pass_at_1: 0.843,
          pass_at_1: 0.787,
          delta: 0.787 - 0.843,
        }),
      ],
      workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
      linkedChangeByRunId: new Map(),
    });
    expect(worse.state).toBe('ready');
    if (worse.state === 'ready') {
      expect(worse.items[0].sentence).toBe(
        'On bug-fix tasks, the pass rate dropped from 84% to 79% (-5 pts), measured on 24 trials across 8 tasks.'
      );
    }
  });

  it('WP0.8 property: across a dense grid of rate pairs and verdicts, printed rates and printed pts change always agree exactly', () => {
    // Include .xx0, .xx2, .xx4, .xx5, .xx6, .xx7 rounding boundaries across [0, 1],
    // including same-rounded-integer pairs (e.g. 0.712 -> 0.714) and IEEE-754 half-boundaries (0.145, 0.285, 0.355).
    const grid: number[] = [];
    for (let pctWhole = 0; pctWhole <= 90; pctWhole += 15) {
      for (const frac of [0, 0.002, 0.004, 0.005, 0.006, 0.007]) {
        const rate = Number((pctWhole / 100 + frac).toFixed(4));
        if (rate <= 1) grid.push(rate);
      }
    }
    grid.push(0.145, 0.285, 0.355, 0.504, 0.596, 0.712, 0.714, 0.787, 0.843, 0.996, 1.0);

    const configs = [
      { kind: 'better', verdict: 'improvement', card_verdict: 'better', card_better: 'true' },
      { kind: 'safe', verdict: 'no_detectable_change', card_verdict: 'safe', card_better: 'false' },
      { kind: 'worse', verdict: 'regression', card_verdict: 'worse', card_better: 'false' },
    ] as const;

    let checkedRatePairSentences = 0;
    let checkedFallbackSentences = 0;

    for (const base of grid) {
      for (const pass of grid) {
        if (pass === base) continue;
        const delta = Number((pass - base).toFixed(6));
        for (const cfg of configs) {
          if (cfg.kind === 'worse' && delta >= 0) continue;
          if (cfg.kind !== 'worse' && delta <= 0) continue;
          const model = buildValueHeadlineModel({
            gateRows: [
              makeRow({
                verdict: cfg.verdict,
                card_verdict: cfg.card_verdict,
                card_better: cfg.card_better,
                baseline_pass_at_1: base,
                pass_at_1: pass,
                delta,
              }),
            ],
            workTypeChipsBySlug: new Map([['bug-fixes', ['bug-fix']]]),
            linkedChangeByRunId: new Map(),
          });
          expect(model.state).toBe('ready');
          if (model.state !== 'ready') continue;
          const s = model.items[0].sentence;

          const fromTo = s.match(/(?:improved|dropped) from (\d+)% to (\d+)% \(([+-]?\d+) pts\)/);
          const against = s.match(/was (\d+)% against (\d+)% before \(([+-]?\d+) pts\)/);
          if (fromTo) {
            const b = Number(fromTo[1]);
            const p = Number(fromTo[2]);
            const d = Number(fromTo[3]);
            expect(p - b, `fromTo mismatch for ${base} -> ${pass}: ${s}`).toBe(d);
            expect(d, `zero printed delta for ${base} -> ${pass}: ${s}`).not.toBe(0);
            expect(Math.sign(d), `sign mismatch for ${base} -> ${pass}: ${s}`).toBe(Math.sign(delta));
            checkedRatePairSentences += 1;
          } else if (against) {
            const p = Number(against[1]);
            const b = Number(against[2]);
            const d = Number(against[3]);
            expect(p - b, `against mismatch for ${base} -> ${pass}: ${s}`).toBe(d);
            expect(d, `zero printed delta for ${base} -> ${pass}: ${s}`).not.toBe(0);
            expect(Math.sign(d), `sign mismatch for ${base} -> ${pass}: ${s}`).toBe(Math.sign(delta));
            checkedRatePairSentences += 1;
          } else {
            // Same rounded integer rate despite non-zero raw delta: must never print a contradictory (0 pts) rate pair.
            expect(s).not.toContain('(0 pts)');
            checkedFallbackSentences += 1;
          }
        }
      }
    }

    expect(checkedRatePairSentences).toBeGreaterThan(1000);
    expect(checkedFallbackSentences).toBeGreaterThan(0);

    // pct(x) and pctInt(x) share one single implementation in format.ts and agree on every rate in the grid.
    for (const rate of grid) {
      const intVal = pctInt(rate);
      expect(intVal).not.toBeNull();
      expect(pct(rate)).toBe(`${intVal}%`);
    }
    expect(pctInt(null)).toBeNull();
    expect(pctInt(Number.NaN)).toBeNull();
  });

  it('WP0.2: excludes value-labelled suites with no recorded sample_seed from headline and lists them under unseededSuites (anti-cherry-picking)', () => {
    expect(UNSEEDED_VALUE_SUITE_HEADING).toBe('Not a value suite yet: no recorded sample');
    expect(hasRecordedSampleSeed('42')).toBe(true);
    expect(hasRecordedSampleSeed('  ')).toBe(false);
    expect(hasRecordedSampleSeed('')).toBe(false);
    expect(hasRecordedSampleSeed(null)).toBe(false);
    expect(hasRecordedSampleSeed(undefined)).toBe(false);
    expect(isSeededValueSuiteRow({ suite_role: 'value', sample_seed: '42' })).toBe(true);
    expect(isSeededValueSuiteRow({ suite_role: 'value', sample_seed: null })).toBe(false);
    expect(isSeededValueSuiteRow({ suite_role: 'value', sample_seed: '   ' })).toBe(false);
    expect(isSeededValueSuiteRow({ suite_role: 'guard', sample_seed: '42' })).toBe(false);

    // 0. No unseeded suites -> preserves exact approved copy
    const trulyEmpty = buildValueHeadlineModel({
      gateRows: [],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(trulyEmpty.state).toBe('empty');
    if (trulyEmpty.state === 'empty') {
      expect(trulyEmpty.nonValueEmptyCopy).toContain('No value suite has run yet, so this page makes no value claim.');
    }

    // 1. Only unseeded value-labelled suites -> state is empty (no value claim), unseededSuites populated, W2 copy active
    const onlyUnseeded = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/unseeded-only.yaml',
          suite_slug: 'unseeded-only',
          run_id: 'job-unseeded-1',
          suite_role: 'value',
          sample_seed: null,
        }),
        makeRow({
          suite: 'suites/blank-seed.yaml',
          suite_slug: 'blank-seed',
          run_id: 'job-unseeded-2',
          suite_role: 'value',
          sample_seed: '   ',
        }),
      ],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(onlyUnseeded.state).toBe('empty');
    if (onlyUnseeded.state === 'empty') {
      expect(onlyUnseeded.nonValueEmptyCopy).toContain(
        'No value suite with a recorded random sample has run yet, so this page makes no value claim.'
      );
    }
    expect(onlyUnseeded.unseededSuites.map((s) => s.suiteSlug)).toEqual(['blank-seed', 'unseeded-only']);

    // 2. Anti-cherry-picking: an older seeded run cannot rescue a suite whose latest run has no recorded seed
    const latestUnseeded = buildValueHeadlineModel({
      gateRows: [
        makeRow({
          suite: 'suites/relabelled.yaml',
          suite_slug: 'relabelled',
          run_id: 'job-old-seeded',
          gated_at: '2026-12-01T09:00:00Z',
          suite_role: 'value',
          sample_seed: 'seed-old',
        }),
        makeRow({
          suite: 'suites/relabelled.yaml',
          suite_slug: 'relabelled',
          run_id: 'job-new-unseeded',
          gated_at: '2026-12-02T09:00:00Z',
          suite_role: 'value',
          sample_seed: null,
        }),
      ],
      workTypeChipsBySlug: new Map(),
      linkedChangeByRunId: new Map(),
    });
    expect(latestUnseeded.state).toBe('empty');
    expect(latestUnseeded.unseededSuites).toHaveLength(1);
    expect(latestUnseeded.unseededSuites[0].runId).toBe('job-new-unseeded');
  });
});
