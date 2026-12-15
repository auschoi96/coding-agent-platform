import { describe, expect, it } from 'vitest';
import {
  buildMeasurementsPage,
  buildPinnedStorageKey,
  computePageBounds,
  decodeCompareParam,
  encodeCompareParam,
  formatMeasurementListTitle,
  orderPinnedFirst,
  paginateMeasurementList,
  readPinnedMeasurementIds,
  resolveArmDisplayLabel,
  resolveMeasurementStatus,
  togglePinnedMeasurementId,
  type EvalMeasurementListRow,
} from '@app/shared/evals-measurements';

function makeListRow(overrides: Partial<EvalMeasurementListRow> = {}): EvalMeasurementListRow {
  return {
    measurement_id: 'cmp-1',
    latest_gated_at: '2026-12-10T12:00:00Z',
    measurement_started_at: '2026-12-10T11:30:00Z',
    suite_digest: 'digest-abc',
    needs_you: false,
    measurement_sandbox_void: false,
    needs_you_count: 1,
    total_measurements: 2,
    meas_row_num: 1,
    is_reference: false,
    normalized_verdict: 'safe',
    run_id: 'job-200',
    mlflow_run_id: 'mlflow-200',
    harness: 'claude-code',
    model: 'test_cat.cap_models.sonnet',
    variant: 'candidate',
    suite: 'evals/suites/core',
    trigger: 'manual',
    verdict: 'no_detectable_change',
    reasons: [],
    mde: 0.12,
    pass_at_1: 0.8,
    baseline_pass_at_1: 0.7,
    delta: 0.1,
    ci_low: -0.02,
    ci_high: 0.22,
    tasks: 10,
    stable_tasks_broken: [],
    valid_trials: 30,
    excluded_trials: 0,
    est_list_cost_per_success: 0.42,
    gated_at: '2026-12-10T12:00:00Z',
    card_verdict: 'safe',
    card_better: 'false',
    card_costs_more: 'false',
    card_margin: '0.05',
    card_broken: null,
    card_broken_kinds: null,
    card_incomplete_kinds: null,
    card_hack_class: null,
    card_behavior_hack_count: null,
    card_quarantined_tasks: null,
    card_quarantined_task_count: null,
    card_review_provenance: null,
    card_comparison: 'cmp-1',
    card_arm: 'candidate-a',
    card_cross_time_caveat: null,
    measurement_group: null,
    suite_role: 'value',
    card_launch_mode: 'paired',
    pre_registered_claim: null,
    card_mcp_replay: null,
    card_fallback: null,
    card_tested: null,
    card_informative_tasks: null,
    card_task_movement: null,
    card_cost_basis: null,
    card_cost_priced: null,
    card_cost_left_out: null,
    card_cost_left_out_reason: null,
    card_price_list_version: null,
    pass_at_1_basis: 'unweighted',
    skills: ['databricks-dbsql@1.0'],
    ...overrides,
  };
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('evals-measurements (Head A)', () => {
  it('A_M3 guard: pagination across 63 measurements partitions every item with zero skips and zero duplicates', () => {
    const allIds = Array.from({ length: 63 }, (_, i) => `meas-${String(i + 1).padStart(3, '0')}`);

    const p1 = paginateMeasurementList(allIds, { page: 1, pageSize: 25 });
    const p2 = paginateMeasurementList(allIds, { page: 2, pageSize: 25 });
    const p3 = paginateMeasurementList(allIds, { page: 3, pageSize: 25 });

    expect(p1.pageOffset).toBe(0);
    expect(p1.rangeStart).toBe(1);
    expect(p1.rangeEnd).toBe(25);
    expect(p1.hasPrevPage).toBe(false);
    expect(p1.hasNextPage).toBe(true);
    expect(p1.items).toHaveLength(25);

    expect(p2.pageOffset).toBe(25);
    expect(p2.rangeStart).toBe(26);
    expect(p2.rangeEnd).toBe(50);
    expect(p2.hasPrevPage).toBe(true);
    expect(p2.hasNextPage).toBe(true);
    expect(p2.items).toHaveLength(25);

    expect(p3.pageOffset).toBe(50);
    expect(p3.rangeStart).toBe(51);
    expect(p3.rangeEnd).toBe(63);
    expect(p3.hasPrevPage).toBe(true);
    expect(p3.hasNextPage).toBe(false);
    expect(p3.items).toHaveLength(13);

    // Exact partition invariant: zero skips, zero duplicates, exact order across boundaries.
    const stitched = [...p1.items, ...p2.items, ...p3.items];
    expect(stitched).toEqual(allIds);
    expect(new Set(stitched).size).toBe(63);
    // Boundary elements specifically checked (25 -> 26, 50 -> 51).
    expect(p1.items[24]).toBe('meas-025');
    expect(p2.items[0]).toBe('meas-026');
    expect(p2.items[24]).toBe('meas-050');
    expect(p3.items[0]).toBe('meas-051');

    // Exact multiples & empty edge cases.
    expect(computePageBounds(1, 25, 0)).toMatchObject({ totalPages: 1, rangeStart: 0, rangeEnd: 0, pageOffset: 0 });
    expect(computePageBounds(1, 25, 25)).toMatchObject({
      totalPages: 1,
      rangeStart: 1,
      rangeEnd: 25,
      hasNextPage: false,
    });
    expect(computePageBounds(2, 25, 26)).toMatchObject({ totalPages: 2, rangeStart: 26, rangeEnd: 26, pageOffset: 25 });
  });

  it('Owner fix (a): Run void applies ONLY to sandbox_void; gateway failures remain Incomplete', () => {
    const voidRows = [
      makeListRow({
        measurement_id: 'm-void',
        meas_row_num: 1,
        card_verdict: 'broken',
        normalized_verdict: 'broken',
        card_broken_kinds: 'sandbox_void',
        measurement_sandbox_void: true,
      }),
      makeListRow({
        measurement_id: 'm-gw-fail',
        meas_row_num: 2,
        run_id: 'job-201',
        card_verdict: 'incomplete',
        normalized_verdict: 'incomplete',
        card_broken_kinds: null,
        card_incomplete_kinds: 'gateway_failure',
        measurement_sandbox_void: false,
      }),
    ];

    const page = buildMeasurementsPage(voidRows, { page: 1, pageSize: 25 });
    expect(page.items[0].status).toBe('sandbox_void');
    expect(page.items[0].statusLabel).toBe('Run void');
    expect(page.items[1].status).toBe('incomplete');
    expect(page.items[1].statusLabel).toBe('Incomplete');
    expect(page.items[1].isSandboxVoid).toBe(false);
  });

  it('Owner fix (c): reference arm reads "current" or "Reference" (never "Incomplete"), and measurement status comes from candidates', () => {
    expect(resolveArmDisplayLabel({ isReference: true, cardArm: 'current' })).toBe('current');
    expect(resolveArmDisplayLabel({ isReference: true, cardArm: 'baseline' })).toBe('Reference');
    expect(resolveArmDisplayLabel({ isReference: true, cardArm: null })).toBe('Reference');

    const rows = [
      makeListRow({
        measurement_id: 'cmp-owner-c',
        meas_row_num: 1,
        run_id: 'job-ref',
        is_reference: true,
        card_arm: 'current',
        card_verdict: 'incomplete',
        normalized_verdict: 'incomplete',
      }),
      makeListRow({
        measurement_id: 'cmp-owner-c',
        meas_row_num: 1,
        run_id: 'job-cand',
        is_reference: false,
        card_arm: 'skill-v2',
        card_verdict: 'safe',
        card_better: 'true',
        normalized_verdict: 'better',
      }),
    ];

    const page = buildMeasurementsPage(rows, { page: 1, pageSize: 25 });
    expect(page.items).toHaveLength(1);
    const meas = page.items[0];
    expect(meas.referenceArm?.armLabel).toBe('current');
    expect(meas.referenceArm?.statusLabel).toBe('current');
    expect(meas.referenceArm?.statusLabel).not.toBe('Incomplete');
    expect(meas.status).toBe('better');
    expect(meas.statusLabel).toBe('Better');

    // Direct check on resolveMeasurementStatus as well.
    expect(resolveMeasurementStatus(meas.allArms)).toEqual({ status: 'better', label: 'Better' });
  });

  it('MF-2 guard: clean verdict=no_baseline with card_verdict=incomplete is recognized as baseline/reference (NEVER Incomplete), while awaiting_integrity_review stays Incomplete + needsYou', () => {
    // Shape 1: standalone baseline run
    const standaloneBaseline = makeListRow({
      measurement_id: 'job-1000',
      meas_row_num: 1,
      run_id: 'job-1000',
      is_reference: true,
      card_comparison: null,
      card_arm: null,
      verdict: 'no_baseline',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'no_baseline',
      normalized_verdict: 'no_baseline',
      needs_you: false,
    });
    // Shape 2: comparison with clean no_baseline current arm + improvement candidate
    const exampleRef = makeListRow({
      measurement_id: 'job-1001',
      meas_row_num: 2,
      run_id: 'job-1001',
      is_reference: true,
      card_comparison: 'job-1001',
      card_arm: 'current',
      verdict: 'no_baseline',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'no_baseline',
      normalized_verdict: 'no_baseline',
      needs_you: false,
    });
    const exampleCand = makeListRow({
      measurement_id: 'job-1001',
      meas_row_num: 2,
      run_id: 'job-1001-sonnet-example',
      is_reference: false,
      card_comparison: 'job-1001',
      card_arm: 'sonnet-example',
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_incomplete_kinds: null,
      normalized_verdict: 'better',
      needs_you: false,
    });
    // Shape 3: awaiting_integrity_review on current arm
    const awaitingRef = makeListRow({
      measurement_id: 'job-1002',
      meas_row_num: 3,
      run_id: 'job-1002',
      is_reference: true,
      card_comparison: 'job-1002',
      card_arm: 'current',
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'awaiting_integrity_review,no_baseline',
      normalized_verdict: 'incomplete',
      needs_you: true,
    });
    const awaitingCand = makeListRow({
      measurement_id: 'job-1002',
      meas_row_num: 3,
      run_id: 'job-1002-opus',
      is_reference: false,
      card_comparison: 'job-1002',
      card_arm: 'opus',
      verdict: 'incomplete',
      card_verdict: 'incomplete',
      card_incomplete_kinds: 'awaiting_integrity_review,baseline_incomplete',
      normalized_verdict: 'incomplete',
      needs_you: true,
    });

    const page = buildMeasurementsPage([standaloneBaseline, exampleRef, exampleCand, awaitingRef, awaitingCand], {
      page: 1,
      pageSize: 25,
    });
    expect(page.items).toHaveLength(3);

    const standalone = page.items[0];
    expect(standalone.status).toBe('no_baseline');
    expect(standalone.statusLabel).toBe('Baseline');
    expect(standalone.referenceArm?.armLabel).toBe('Reference');
    expect(standalone.referenceArm?.isWithheld).toBe(false);

    const example = page.items[1];
    expect(example.status).toBe('better');
    expect(example.referenceArm?.armLabel).toBe('current');
    expect(example.referenceArm?.isWithheld).toBe(false);

    const awaiting = page.items[2];
    expect(awaiting.status).toBe('incomplete');
    expect(awaiting.needsYou).toBe(true);
    expect(awaiting.referenceArm?.armLabel).toBe('current');
  });

  it('B_M1 guard & Austin decision #2: per-user localStorage pins never leak across users, plus Compare URL param codec', () => {
    const store = makeMemoryStorage();
    const alice = 'Alice@Example.com';
    const bob = 'bob@example.com';

    expect(readPinnedMeasurementIds(alice, store)).toEqual([]);
    expect(readPinnedMeasurementIds('', store)).toEqual([]);

    expect(togglePinnedMeasurementId(alice, 'cmp-2', store)).toEqual(['cmp-2']);
    expect(togglePinnedMeasurementId(alice, 'cmp-1', store)).toEqual(['cmp-1', 'cmp-2']);
    expect(readPinnedMeasurementIds('alice@example.com', store)).toEqual(['cmp-1', 'cmp-2']);
    // Different user MUST NOT see Alice's pins (kills B_M1: pins leaking across users).
    expect(readPinnedMeasurementIds(bob, store)).toEqual([]);
    expect(togglePinnedMeasurementId(bob, 'cmp-9', store)).toEqual(['cmp-9']);
    expect(readPinnedMeasurementIds(alice, store)).toEqual(['cmp-1', 'cmp-2']);
    expect(readPinnedMeasurementIds(bob, store)).toEqual(['cmp-9']);

    const ordered = orderPinnedFirst(
      [{ measurementId: 'cmp-3' }, { measurementId: 'cmp-2' }, { measurementId: 'cmp-4' }],
      readPinnedMeasurementIds(alice, store)
    );
    expect(ordered.map((x) => x.measurementId)).toEqual(['cmp-2', 'cmp-3', 'cmp-4']);

    expect(togglePinnedMeasurementId(alice, 'cmp-2', store)).toEqual(['cmp-1']);

    // Resilient to corrupt storage value.
    const aliceKey = buildPinnedStorageKey(alice)!;
    store.setItem(aliceKey, '{not-json');
    expect(readPinnedMeasurementIds(alice, store)).toEqual([]);

    // Compare URL param codec: trims, dedupes, caps at 4.
    expect(encodeCompareParam([' m1 ', 'm2', 'm1', 'm3', 'm4', 'm5'])).toBe('m1,m2,m3,m4');
    expect(decodeCompareParam('m1, m2, m2, m3, m4, m5')).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(decodeCompareParam(null)).toEqual([]);
  });

  it('Owner SHOULD (08:26Z): two measurements that differ only in model get different titles naming the model', () => {
    const configByRunId = new Map([
      [
        'job-sonnet-cand',
        {
          run_id: 'job-sonnet-cand',
          measurement_id: 'cmp-sonnet',
          is_reference: false,
          config_fingerprint: 'fp-sonnet',
          first_seen_at: '2026-12-10T10:00:00Z',
          first_seen_date: 'Dec 10',
          measurement_count: 1,
          suite_digest: 'd1',
          run_started_at: '2026-12-10T10:00:00Z',
          baseline_config_fingerprint: 'fp-ref',
          diff_fields: ['skills'],
          config_version_name: 'Claude Code · claude-sonnet-5-5 + example-skill · Dec 10',
          harness: 'claude-code',
          harness_version: '2.4',
          model: 'claude-sonnet-5-5',
          configured_primary_model: 'claude-sonnet-5-5',
          reasoning_effort: 'medium',
          skills: ['example-skill'],
          mcp_servers: [],
          policy_digest: 'p1',
          variant: 'default',
          kit_commit: 'c1',
        },
      ],
      [
        'job-opus-cand',
        {
          run_id: 'job-opus-cand',
          measurement_id: 'cmp-opus',
          is_reference: false,
          config_fingerprint: 'fp-opus',
          first_seen_at: '2026-12-10T10:00:00Z',
          first_seen_date: 'Dec 10',
          measurement_count: 1,
          suite_digest: 'd1',
          run_started_at: '2026-12-10T10:00:00Z',
          baseline_config_fingerprint: 'fp-ref',
          diff_fields: ['skills'],
          config_version_name: 'Claude Code · claude-opus-4-6 + example-skill · Dec 10',
          harness: 'claude-code',
          harness_version: '2.4',
          model: 'claude-opus-4-6',
          configured_primary_model: 'claude-opus-4-6',
          reasoning_effort: 'medium',
          skills: ['example-skill'],
          mcp_servers: [],
          policy_digest: 'p1',
          variant: 'default',
          kit_commit: 'c1',
        },
      ],
      [
        'job-haiku-cand',
        {
          run_id: 'job-haiku-cand',
          measurement_id: 'cmp-haiku',
          is_reference: false,
          config_fingerprint: 'fp-haiku',
          first_seen_at: '2026-12-10T10:00:00Z',
          first_seen_date: 'Dec 10',
          measurement_count: 1,
          suite_digest: 'd1',
          run_started_at: '2026-12-10T10:00:00Z',
          baseline_config_fingerprint: 'fp-ref',
          diff_fields: ['skills'],
          config_version_name: 'Claude Code · claude-haiku-4-5 + example-skill · Dec 10',
          harness: 'claude-code',
          harness_version: '2.4',
          model: 'claude-haiku-4-5',
          configured_primary_model: 'claude-haiku-4-5',
          reasoning_effort: 'medium',
          skills: ['example-skill'],
          mcp_servers: [],
          policy_digest: 'p1',
          variant: 'default',
          kit_commit: 'c1',
        },
      ],
    ]);

    const rows = [
      makeListRow({
        measurement_id: 'cmp-sonnet',
        meas_row_num: 1,
        run_id: 'job-sonnet-cand',
        model: 'claude-sonnet-5-5',
      }),
      makeListRow({ measurement_id: 'cmp-opus', meas_row_num: 2, run_id: 'job-opus-cand', model: 'claude-opus-4-6' }),
      makeListRow({
        measurement_id: 'cmp-haiku',
        meas_row_num: 3,
        run_id: 'job-haiku-cand',
        model: 'claude-haiku-4-5',
      }),
    ];

    const page = buildMeasurementsPage(rows, { page: 1, pageSize: 25, configByRunId });
    const titles = page.items.map((item) => formatMeasurementListTitle(item));
    expect(titles).toEqual([
      'Does example-skill help Claude Code on Sonnet 5.5?',
      'Does example-skill help Claude Code on Opus 4.6?',
      'Does example-skill help Claude Code on Haiku 4.5?',
    ]);
    expect(new Set(titles).size).toBe(3);
  });

  it('uses strict === true on SQL boolean flags so uncoerced "false" strings never turn candidate arms into reference or mark measurements void', () => {
    const refRow = makeListRow({
      measurement_id: 'job-3001',
      meas_row_num: 1,
      run_id: 'job-3001',
      is_reference: true,
      needs_you: 'false' as never,
      measurement_sandbox_void: 'false' as never,
      card_arm: 'current',
      verdict: 'no_baseline',
      card_verdict: 'no_baseline',
      normalized_verdict: 'no_baseline',
    });
    const candRow = makeListRow({
      measurement_id: 'job-3001',
      meas_row_num: 1,
      run_id: 'job-3001-cand',
      is_reference: 'false' as never,
      needs_you: 'false' as never,
      measurement_sandbox_void: 'false' as never,
      card_arm: 'with-skill',
      verdict: 'improvement',
      card_verdict: 'better',
      card_better: 'true',
      normalized_verdict: 'better',
    });

    const page = buildMeasurementsPage([refRow, candRow], { page: 1, pageSize: 25 });
    expect(page.items).toHaveLength(1);
    const item = page.items[0];
    expect(item.needsYou).toBe(false);
    expect(item.isSandboxVoid).toBe(false);
    expect(item.referenceArm?.runId).toBe('job-3001');
    expect(item.candidateArms).toHaveLength(1);
    expect(item.candidateArms[0]?.runId).toBe('job-3001-cand');
    expect(item.primaryCandidate?.runId).toBe('job-3001-cand');
  });
});
