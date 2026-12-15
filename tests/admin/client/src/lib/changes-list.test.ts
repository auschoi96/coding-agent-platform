import { describe, expect, it } from 'vitest';
import {
  AGENT_AFFECTING_CHANGE_TYPES,
  CHANGE_STATE_MAPPING,
  CHANGE_TYPES,
  CHANGES_PAGE_SIZE,
  classifyChangeState,
  deriveChangeTitle,
  deriveChangeType,
  filterChangeRows,
  formatChangeAuthor,
  formatChangeTimestamp,
  isSupersededUpgradeDraft,
  paginateChangeRows,
  parseChangeListLocation,
  shouldShowEvaluationCell,
  sortChangeRows,
  splitOutOfDateRows,
  type ChangeBucket,
  type EnrichedChangeRow,
} from '@/lib/changes-list';
import type { ChangeStatus, ChangeSummary } from '@/lib/types';

const ALL_KIT_CHANGE_STATUSES: readonly ChangeStatus[] = [
  'drafted',
  'running',
  'planned',
  'plan_expired',
  'not_approvable',
  'approved',
  'approval_expired',
  'approved_older',
  'applied',
  'failed',
  'stale',
  'upgrade',
  'unreadable',
];

function makeChange(overrides: Partial<ChangeSummary> = {}): ChangeSummary {
  return {
    id: 'chg-test-1',
    base: { release: '65cd2d2520ba0000000000000000000000000000000000000000000000000000', inputs: 'a'.repeat(64) },
    tree: { release: '65cd2d2520ba0000000000000000000000000000000000000000000000000000', inputs: 'b'.repeat(64) },
    note: '',
    upgrade: false,
    status: 'planned',
    detail: '',
    author: null,
    updatedAt: '2026-12-10T20:00:00Z',
    draftedAt: '2026-12-10T19:00:00Z',
    ...overrides,
  };
}

describe('changes-list (Fable ChangesList / ChangesStale redesign)', () => {
  it('maps every single kit ChangeStatus (all 13) to exactly one bucket and one chip with monotonic stage ranks', () => {
    const validBuckets = new Set<ChangeBucket>(['needs_you', 'in_flight', 'shipped', 'out_of_date']);
    const seenStatuses = Object.keys(CHANGE_STATE_MAPPING) as ChangeStatus[];
    expect([...seenStatuses].sort()).toEqual([...ALL_KIT_CHANGE_STATUSES].sort());

    const ranks: number[] = [];
    for (const status of ALL_KIT_CHANGE_STATUSES) {
      const m = CHANGE_STATE_MAPPING[status];
      expect(validBuckets.has(m.bucket)).toBe(true);
      expect(m.label.trim().length).toBeGreaterThan(0);
      ranks.push(m.stageRank);
    }
    // Every status has a unique stageRank
    expect(new Set(ranks).size).toBe(ALL_KIT_CHANGE_STATUSES.length);

    // Stage ordering: all needs_you < all in_flight < all shipped < all out_of_date
    const maxRank = (b: ChangeBucket) =>
      Math.max(
        ...ALL_KIT_CHANGE_STATUSES.filter((s) => CHANGE_STATE_MAPPING[s].bucket === b).map(
          (s) => CHANGE_STATE_MAPPING[s].stageRank
        )
      );
    const minRank = (b: ChangeBucket) =>
      Math.min(
        ...ALL_KIT_CHANGE_STATUSES.filter((s) => CHANGE_STATE_MAPPING[s].bucket === b).map(
          (s) => CHANGE_STATE_MAPPING[s].stageRank
        )
      );

    expect(maxRank('needs_you')).toBeLessThan(minRank('in_flight'));
    expect(maxRank('in_flight')).toBeLessThan(minRank('shipped'));
    expect(maxRank('shipped')).toBeLessThan(minRank('out_of_date'));

    // Fable chip names & Out of date neutral treatment (never red)
    expect(CHANGE_STATE_MAPPING.planned).toMatchObject({
      bucket: 'needs_you',
      label: 'Awaiting your approval',
      tone: 'info',
    });
    expect(CHANGE_STATE_MAPPING.approved).toMatchObject({ bucket: 'needs_you', label: 'Ready to apply', tone: 'info' });
    expect(CHANGE_STATE_MAPPING.running).toMatchObject({
      bucket: 'in_flight',
      label: 'Planning',
      tone: 'neutral',
      icon: 'clock',
    });
    expect(CHANGE_STATE_MAPPING.applied).toMatchObject({ bucket: 'shipped', label: 'Applied', tone: 'good' });
    expect(CHANGE_STATE_MAPPING.stale).toMatchObject({ bucket: 'out_of_date', label: 'Out of date', tone: 'neutral' });
    expect(CHANGE_STATE_MAPPING.stale.tone).not.toBe('bad');

    // Running apply run reads "Applying" while staying in_flight
    const applying = classifyChangeState(makeChange({ status: 'running', detail: 'run 42 (apply) is RUNNING' }));
    expect(applying.bucket).toBe('in_flight');
    expect(applying.label).toBe('Applying');
  });

  it('computes superseded upgrades as a display state from base release vs installed release without deleting anything', () => {
    const installedRel = '65cd2d2520ba0000000000000000000000000000000000000000000000000000';
    const olderRel = '20e459bc67ea0000000000000000000000000000000000000000000000000000';
    const nextRel = '9999999999990000000000000000000000000000000000000000000000000000';

    // 1. Stale upgrade draft whose base release is older than installed -> superseded (out_of_date)
    const oldUpgrade = makeChange({
      id: 'up-20e459bc67ea-65cd2d2520ba',
      upgrade: true,
      status: 'stale',
      base: { release: olderRel, inputs: 'a'.repeat(64) },
      tree: { release: installedRel, inputs: 'a'.repeat(64) },
    });
    expect(isSupersededUpgradeDraft(oldUpgrade, installedRel)).toBe(true);
    const oldClassified = classifyChangeState(oldUpgrade, installedRel);
    expect(oldClassified.bucket).toBe('out_of_date');
    expect(oldClassified.supersededUpgrade).toBe(true);
    expect(oldClassified.tone).toBe('neutral');

    // 1b. Recovery upgrades (change-binding.ts:585-627): install.json already moved to NEW (`tree.release === installedRel`),
    //     while `base.release = OLD !== installedRel`, and `statusOf()` deliberately returns 'approved', 'running', or 'upgrade'.
    //     NONE of these may be hidden in out_of_date!
    const recoveryCases: Array<{
      status: ChangeStatus;
      expectedBucket: 'needs_you' | 'in_flight';
      detail: string;
    }> = [
      {
        status: 'approved',
        expectedBucket: 'needs_you',
        detail:
          'applied, but deploying the command center code failed (admin_code_at is null): apply again with the same plan run to finish deploying the app',
      },
      {
        status: 'running',
        expectedBucket: 'in_flight',
        detail: 'run 4242 (apply) is RUNNING',
      },
      {
        status: 'upgrade',
        expectedBucket: 'in_flight',
        detail:
          'an upgrade to release 65cd2d2520ba, and cap-deploy-prod runs release 20e459bc67ea: plan it in the notebook',
      },
    ];
    for (const rc of recoveryCases) {
      const recoveryUpgrade = makeChange({
        id: 'up-20e459bc67ea-65cd2d2520ba',
        upgrade: true,
        status: rc.status,
        detail: rc.detail,
        base: { release: olderRel, inputs: 'a'.repeat(64) },
        tree: { release: installedRel, inputs: 'a'.repeat(64) },
      });
      expect(isSupersededUpgradeDraft(recoveryUpgrade, installedRel)).toBe(false);
      const classified = classifyChangeState(recoveryUpgrade, installedRel);
      expect(classified.bucket).toBe(rc.expectedBucket);
      expect(classified.bucket).not.toBe('out_of_date');
      expect(classified.supersededUpgrade).toBe(false);
    }

    // 2. Currently applied upgrade -> stays in shipped (NOT superseded)
    const appliedUpgrade = makeChange({
      id: 'up-20e459bc67ea-65cd2d2520ba',
      upgrade: true,
      status: 'applied',
      base: { release: olderRel, inputs: 'a'.repeat(64) },
      tree: { release: installedRel, inputs: 'a'.repeat(64) },
    });
    expect(isSupersededUpgradeDraft(appliedUpgrade, installedRel)).toBe(false);
    expect(classifyChangeState(appliedUpgrade, installedRel).bucket).toBe('shipped');

    // 3. Active forward upgrade based on the currently installed release -> stays in_flight
    const activeUpgrade = makeChange({
      id: 'up-65cd2d2520ba-999999999999',
      upgrade: true,
      status: 'upgrade',
      base: { release: installedRel, inputs: 'a'.repeat(64) },
      tree: { release: nextRel, inputs: 'a'.repeat(64) },
    });
    expect(isSupersededUpgradeDraft(activeUpgrade, installedRel)).toBe(false);
    expect(classifyChangeState(activeUpgrade, installedRel).bucket).toBe('in_flight');

    // 4. Non-upgrade stale config draft -> out_of_date, NOT a superseded upgrade
    const staleConfig = makeChange({ id: 'chg-old-config', upgrade: false, status: 'stale' });
    expect(isSupersededUpgradeDraft(staleConfig, installedRel)).toBe(false);
    expect(classifyChangeState(staleConfig, installedRel)).toMatchObject({
      bucket: 'out_of_date',
      supersededUpgrade: false,
    });
  });

  it('derives all 7 fine-grained types from files paths and IDs, and gates Evaluation strictly to agent-affecting active changes', () => {
    expect(CHANGE_TYPES).toEqual(['Access', 'Benchmark', 'Model', 'Policy', 'Prices', 'Release', 'Skill']);

    const cases: Array<[Partial<ChangeSummary>, string]> = [
      [{ id: 'add-testers-viewers-20261207', files: ['config/prod/kit.yaml'] }, 'Access'],
      [{ id: 'add-testers-model-access-20261207', files: ['config/prod/kit.yaml'] }, 'Access'],
      [
        {
          id: 'chg-add-coding_opus-20261207',
          files: ['bundles/core/resources/model_services_prod.yml', 'config/prod/coding-agent-config.json'],
        },
        'Model',
      ],
      [{ id: 'chg-harness-models-20261209', files: ['config/prod/coding-agent-config.json'] }, 'Model'],
      [
        { id: 'chg-skill-example-v2', files: ['skills/example-bundle-skill/v2/example-bundle-skill/SKILL.md'] },
        'Skill',
      ],
      [
        { id: 'enable-eval-launch-20261210', files: ['config/prod/kit.yaml'], note: 'Enable in-app Re-judge' },
        'Policy',
      ],
      [{ id: 'chg-rate-limit-360', files: ['config/prod/kit.yaml'] }, 'Policy'],
      [
        {
          id: 'chg-batch-example-evaluation-20261209',
          files: ['evals/harbor/envs/prod/suites/example-evaluation.yaml', 'evals/harbor/tasks/example/t1/task.toml'],
        },
        'Benchmark',
      ],
      [{ id: 'chg-prices-20261209', files: ['evals/harbor/envs/prod/prices.yaml'] }, 'Prices'],
      [{ id: 'up-45948638994c-a0d9736587a8', upgrade: true, files: [] }, 'Release'],
    ];

    for (const [override, expectedType] of cases) {
      expect(deriveChangeType(makeChange(override))).toBe(expectedType);
    }

    // Evaluation cell: ONLY Model, Skill, Policy, Benchmark on active rows; empty on Access, Prices, Release & out_of_date.
    expect([...AGENT_AFFECTING_CHANGE_TYPES].sort()).toEqual(['Benchmark', 'Model', 'Policy', 'Skill']);
    for (const t of ['Model', 'Skill', 'Policy', 'Benchmark'] as const) {
      expect(shouldShowEvaluationCell(t, 'needs_you')).toBe(true);
      expect(shouldShowEvaluationCell(t, 'in_flight')).toBe(true);
      expect(shouldShowEvaluationCell(t, 'shipped')).toBe(true);
      expect(shouldShowEvaluationCell(t, 'out_of_date')).toBe(false);
    }
    for (const t of ['Access', 'Prices', 'Release'] as const) {
      expect(shouldShowEvaluationCell(t, 'needs_you')).toBe(false);
      expect(shouldShowEvaluationCell(t, 'in_flight')).toBe(false);
      expect(shouldShowEvaluationCell(t, 'shipped')).toBe(false);
      expect(shouldShowEvaluationCell(t, 'out_of_date')).toBe(false);
    }
  });

  it('produces deterministic titles (note with author stripped, upgrade template, or changes.py report/file facts; no LLM)', () => {
    // 1. Note with legacy "by email:" prefix stripped
    expect(
      deriveChangeTitle(
        makeChange({
          id: 'chg-batch-1',
          note: 'by austin.choi@databricks.com: Batch adopt 10 proven benchmark tasks',
        })
      )
    ).toEqual({
      title: 'Batch adopt 10 proven benchmark tasks',
      subtitle: 'chg-batch-1',
      isDerived: false,
    });

    // 2. Upgrade draft with bootstrap auto-note -> "Upgrade to <short>" with "from <short>" beneath
    expect(
      deriveChangeTitle(
        makeChange({
          id: 'up-45948638994c-a0d9736587a8',
          upgrade: true,
          base: { release: '45948638994c0000000000000000000000000000000000000000000000000000', inputs: 'a'.repeat(64) },
          tree: { release: 'a0d9736587a80000000000000000000000000000000000000000000000000000', inputs: 'a'.repeat(64) },
          note: 'upgrade 45948638994c to a0d9736587a8, drafted by the bootstrap notebook',
        })
      )
    ).toEqual({
      title: 'Upgrade to a0d9736',
      subtitle: 'up-45948638994c-a0d9736587a8, from 4594863',
      isDerived: true,
    });

    // 3. Note is ONLY "by email" + planFlags has changes.py spend permission fact
    expect(
      deriveChangeTitle(
        makeChange({
          id: 'chg-spend-1',
          note: 'by austin.choi@databricks.com',
          files: ['config/prod/kit.yaml'],
          planFlags: [
            'modify config/prod/kit.yaml [spend permission: the app may start paid eval runs up to $100 a launch and $300 a day]',
          ],
        })
      )
    ).toEqual({
      title: 'spend permission: the app may start paid eval runs up to $100 a launch and $300 a day',
      subtitle: 'chg-spend-1',
      isDerived: true,
    });

    // 4. Note is ONLY "by email" + no planFlags -> deterministic summary from files paths
    expect(
      deriveChangeTitle(
        makeChange({
          id: 'chg-skill-example-bundle-skill-v2-20261209',
          note: 'by austin.choi@databricks.com',
          files: ['skills/example-bundle-skill/v2/example-bundle-skill/SKILL.md'],
        })
      )
    ).toEqual({
      title: 'skill changed: example-bundle-skill v2',
      subtitle: 'chg-skill-example-bundle-skill-v2-20261209',
      isDerived: true,
    });

    expect(
      deriveChangeTitle(
        makeChange({
          id: 'chg-add-coding_opus',
          note: 'by austin.choi@databricks.com',
          files: ['bundles/core/resources/model_services_prod.yml', 'config/prod/coding-agent-config.json'],
        })
      )
    ).toEqual({
      title: 'model services and harness models changed',
      subtitle: 'chg-add-coding_opus',
      isDerived: true,
    });
  });

  it('formats Author ("—" when absent, "You" for signed-in user) and Updated timestamps cleanly', () => {
    expect(formatChangeAuthor(null, 'alice@example.com')).toBe('—');
    expect(formatChangeAuthor('', 'alice@example.com')).toBe('—');
    expect(formatChangeAuthor('alice@example.com', 'ALICE@EXAMPLE.COM')).toBe('You');
    expect(formatChangeAuthor('sam@example.com', 'alice@example.com')).toBe('sam@example.com');

    const now = Date.parse('2026-12-10T20:00:00Z');
    expect(formatChangeTimestamp(null, now)).toBe('—');
    expect(formatChangeTimestamp('2026-12-10T19:48:00Z', now)).toBe('12 min ago');
    expect(formatChangeTimestamp('2026-12-10T17:00:00Z', now)).toBe('3 h ago');
    expect(formatChangeTimestamp('2026-12-07T18:00:00Z', now)).toBe('Dec 7');
  });

  it('sorts by Updated newest-first by default, sorts Status by stage (not alphabetically), filters, paginates at 25, and splits superseded upgrades', () => {
    const mkRow = (overrides: Partial<EnrichedChangeRow> & { id: string }): EnrichedChangeRow => ({
      change: makeChange({ id: overrides.id, author: overrides.change?.author ?? null }),
      bucket: overrides.bucket ?? 'needs_you',
      statusLabel: overrides.statusLabel ?? 'Awaiting your approval',
      statusTone: overrides.statusTone ?? 'info',
      statusIcon: overrides.statusIcon ?? 'none',
      stageRank: overrides.stageRank ?? 1,
      supersededUpgrade: overrides.supersededUpgrade ?? false,
      type: overrides.type ?? 'Model',
      showEvaluation: overrides.showEvaluation ?? true,
      title: overrides.title ?? overrides.id,
      subtitle: overrides.subtitle ?? overrides.id,
      isDerivedTitle: false,
      authorDisplay: overrides.authorDisplay ?? 'You',
      authorFilterKey: overrides.authorFilterKey ?? 'You',
      updatedMs: overrides.updatedMs ?? 1000,
      draftedMs: overrides.draftedMs ?? 1000,
      evalSortRank: overrides.evalSortRank ?? 2,
      evalSortLabel: overrides.evalSortLabel ?? 'Safe',
    });

    // Status sorts by stage (needs_you -> in_flight -> shipped -> out_of_date), NOT alphabetically ("Applied" would sort before "Draft" alphabetically!).
    const rows = [
      mkRow({ id: 'shipped', bucket: 'shipped', statusLabel: 'Applied', stageRank: 12, updatedMs: 3000 }),
      mkRow({
        id: 'stale',
        bucket: 'out_of_date',
        statusLabel: 'Out of date',
        stageRank: 13,
        updatedMs: 4000,
        supersededUpgrade: true,
      }),
      mkRow({ id: 'flight', bucket: 'in_flight', statusLabel: 'Draft', stageRank: 9, updatedMs: 2000 }),
      mkRow({ id: 'needs', bucket: 'needs_you', statusLabel: 'Ready to apply', stageRank: 2, updatedMs: 1000 }),
    ];

    expect(sortChangeRows(rows, 'updated', 'desc').map((r) => r.change.id)).toEqual([
      'stale',
      'shipped',
      'flight',
      'needs',
    ]);
    expect(sortChangeRows(rows, 'status', 'asc').map((r) => r.change.id)).toEqual([
      'needs',
      'flight',
      'shipped',
      'stale',
    ]);

    // Filter by search, type, and author
    expect(filterChangeRows(rows, { search: 'flight', typeFilter: 'all', authorFilter: 'all' })).toHaveLength(1);
    expect(filterChangeRows(rows, { search: '', typeFilter: 'Skill', authorFilter: 'all' })).toHaveLength(0);

    // Split out-of-date into regular drafts vs superseded upgrades
    const outRows = [
      mkRow({ id: 'stale-cfg', bucket: 'out_of_date', supersededUpgrade: false }),
      mkRow({ id: 'stale-up-1', bucket: 'out_of_date', supersededUpgrade: true }),
      mkRow({ id: 'stale-up-2', bucket: 'out_of_date', supersededUpgrade: true }),
    ];
    const split = splitOutOfDateRows(outRows);
    expect(split.regularDrafts.map((r) => r.change.id)).toEqual(['stale-cfg']);
    expect(split.supersededUpgrades.map((r) => r.change.id)).toEqual(['stale-up-1', 'stale-up-2']);

    // Pagination at 25 rows
    expect(CHANGES_PAGE_SIZE).toBe(25);
    const thirty = Array.from({ length: 30 }, (_, i) => mkRow({ id: `chg-${i}` }));
    const p1 = paginateChangeRows(thirty, 1);
    expect(p1.pageRows).toHaveLength(25);
    expect(p1.totalPages).toBe(2);
    expect(p1.startIndex).toBe(0);
    expect(p1.endIndex).toBe(25);
    const p2 = paginateChangeRows(thirty, 2);
    expect(p2.pageRows).toHaveLength(5);
    expect(p2.startIndex).toBe(25);
    expect(p2.endIndex).toBe(30);

    // URL location parser preserves legacy tabs, deployments/history views, and #change-then-effect
    expect(parseChangeListLocation('', '')).toEqual({ tab: 'all_active', shippedSubView: 'changes' });
    expect(parseChangeListLocation('?tab=needs_review', '')).toEqual({ tab: 'needs_you', shippedSubView: 'changes' });
    expect(parseChangeListLocation('?tab=in_progress', '')).toEqual({ tab: 'in_flight', shippedSubView: 'changes' });
    expect(parseChangeListLocation('?view=deployments', '')).toEqual({ tab: 'shipped', shippedSubView: 'deployments' });
    expect(parseChangeListLocation('?view=history', '')).toEqual({ tab: 'shipped', shippedSubView: 'history' });
    expect(parseChangeListLocation('?view=change-sets', '#change-then-effect')).toEqual({
      tab: 'shipped',
      shippedSubView: 'changes',
    });
  });
});
