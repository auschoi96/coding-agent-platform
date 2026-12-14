import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqlRunner } from './install-record';
import { readStudyEvidence } from './study-readout';

const locked = { studyId: 'test-study', revision: 7, lockDigest: 'a'.repeat(64), cardDigest: 'b'.repeat(64) };
const suite = 'c'.repeat(64);
const labels = {
  study_id: locked.studyId,
  study_revision: '7',
  study_lock_digest: locked.lockDigest,
  value_card_digest: locked.cardDigest,
  study_suite_digest: suite,
  study_run_kind: 'measurement',
  comparison: 'run',
  arm: 'candidate',
};

describe('Step 10 evidence selection', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE harbor_gate_metric_results(run_id, gated_at, suite_digest, metric_name, kind, direction, range_min, range_max, unit, cand_trials, cand_tasks, ci_status, labels, metric_spec_sha256);
      CREATE TABLE harbor_integrity(trial_id, scanned_at, verdict);
      CREATE TABLE study_calibration_v1(study_id, study_lock_digest, value_card_digest, suite_digest, overall_trust_status, recorded_at);
      CREATE TABLE harbor_gate_results(run_id, gated_at, suite_digest, verdict, labels, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high);
      CREATE TABLE harbor_trial_usage(run_id, trial_id, suite_digest, labels, est_list_cost, task_name, task_checksum, reward_valid, reward, rewards, started_at, recorded_at);
    `);
    receipt('pass', 1);
  });
  afterEach(() => db.close());

  // Execute the production joins, aggregation, ranking and predicates against fixtures.
  // Translate only Databricks' bound table names and MAP access to SQLite equivalents.
  const sql: SqlRunner = (statement, params = {}) => {
    const bindings = { ...params };
    const query = statement
      .replace('to_json(collect_set(', 'json_group_array(DISTINCT ')
      .replace(' END)) AS observed', ' END) AS observed')
      .replace('named_struct(', 'json_object(')
      .replace('array_sort(map_keys(t.rewards))', 'json(t.rewards)')
      .replace(/IDENTIFIER\(:(\w+)\)/g, (_, key: string) => {
        const table = params[key];
        expect(table).toMatch(
          /^test_cat\.cap_evals\.(study_calibration_v1|harbor_gate_results|harbor_trial_usage|harbor_integrity|harbor_gate_metric_results)$/
        );
        delete bindings[key];
        return table.split('.')[2];
      })
      .replace(/((?:t\.)?labels)\['([^']+)'\]/g, 'json_extract($1, \'$."$2"\')');
    return Promise.resolve(
      db
        .prepare(query)
        .all(bindings)
        .map((row) => Object.values(row).map((value) => (value === null ? '' : String(value))))
    );
  };
  function receipt(status: string, at: number, digest = suite, lock = locked.lockDigest) {
    db.prepare('INSERT INTO study_calibration_v1 VALUES (?, ?, ?, ?, ?, ?)').run(
      locked.studyId,
      lock,
      locked.cardDigest,
      digest,
      status,
      at
    );
  }
  function gate(overrides: Record<string, string> = {}, at = 1, actual = suite, verdict = 'improvement') {
    const card = { ...labels, study_evidence_status: 'eligible', verdict: 'safe', better: 'true', ...overrides };
    const prefixed = Object.fromEntries(Object.entries(card).map(([key, value]) => [`card.${key}`, value]));
    db.prepare('INSERT INTO harbor_gate_results VALUES (?, ?, ?, ?, ?,0.75,0.5,0.25,-0.1,0.6)').run(
      'run-candidate',
      at,
      actual,
      verdict,
      JSON.stringify(prefixed)
    );
  }
  function trial(
    id: string,
    cost: number | null,
    overrides: Record<string, string> = {},
    actual = suite,
    run = 'run-candidate'
  ) {
    db.prepare('INSERT INTO harbor_trial_usage VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1, 1)').run(
      run,
      id,
      actual,
      JSON.stringify({ ...labels, ...overrides }),
      cost,
      'repo/task',
      'checksum-a',
      JSON.stringify(['reward', 'metric.checks'])
    );
  }
  const read = () => readStudyEvidence(sql, 'test_cat', locked);
  it('retains the first current measurement by trial time, never by re-judgment order', async () => {
    const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
    const first = { ...current, verdict: 'incomplete', better: 'false', incomplete_kinds: 'no_baseline' };
    gate(first, 5, suite, 'no_baseline');
    trial('a', 1, current);
    const coverage = JSON.stringify({ eligible: 4, mean: 0.5, task_ids: ['a'.repeat(64)] });
    const addMetric = (at: number) =>
      db
        .prepare(
          "INSERT INTO harbor_gate_metric_results VALUES ('run-candidate',?,?,'checks','gating','higher_is_better',0,1,NULL,2,1,'no_baseline',?,?)"
        )
        .run(
          at,
          suite,
          JSON.stringify({ ...current, study_evidence_status: 'eligible', coverage_v1: coverage }),
          'e'.repeat(64)
        );
    addMetric(3);
    addMetric(5);
    const history = () =>
      readStudyEvidence(sql, 'test_cat', {
        ...locked,
        baselineOnly: true,
        metrics: [
          {
            schema_version: 1,
            template_id: 'required',
            name: 'checks',
            description: 'Required checks',
            kind: 'gating',
            direction: 'higher_is_better',
            range: [0, 1],
            unit: null,
            source: 'tests',
          },
        ],
      });
    const initial = await history();
    expect(initial).toMatchObject({
      runs: [
        {
          verdict: 'no_baseline',
          originalReference: true,
          evidence: { passRate: 0.75, baselineRate: null, delta: null, low: null, high: null },
        },
      ],
    });
    expect(initial).toMatchObject({
      runs: [{ referenceMetrics: [{ name: 'checks', mean: 0.5, observed: 2, eligible: 4 }] }],
    });
    addMetric(5);
    expect(await history()).toMatchObject({ runs: [{ referenceMetrics: [] }] });
    db.exec(`UPDATE harbor_gate_results SET run_id='earlier',labels=json_set(labels,'$."card.comparison"','earlier')`);
    db.exec(`UPDATE harbor_trial_usage SET run_id='earlier',labels=json_set(labels,'$.comparison','earlier')`);
    gate(current, 2);
    trial('b', 1, current);
    db.exec("UPDATE harbor_trial_usage SET started_at=2 WHERE trial_id='b'");
    const later = await history();
    expect(later).toMatchObject({
      runs: [
        { runId: 'run-candidate', verdict: 'measured' },
        { runId: 'earlier', originalReference: true },
      ],
    });
    if (later.state === 'partial') expect(later.runs[0].originalReference).toBeUndefined();
    db.exec("INSERT INTO harbor_integrity VALUES ('a',6,'hack')");
    const withdrawn = await history();
    expect(withdrawn).toMatchObject({
      runs: [
        { runId: 'run-candidate', verdict: 'measured', referenceAfterExclusion: true },
        { runId: 'earlier', verdict: 'incomplete' },
      ],
    });
    if (withdrawn.state === 'partial') expect(withdrawn.runs.some((r) => r.originalReference)).toBe(false);
  });

  it.each(['safe', 'worse', 'inconclusive', 'no_breakage'])(
    'withholds a historical %s verdict in a current-only study',
    async (rung) => {
      const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
      gate({ ...current, verdict: rung }, 1, suite, rung === 'worse' ? 'regression' : 'ok');
      trial('single', 1, current);
      expect(await readStudyEvidence(sql, 'test_cat', { ...locked, baselineOnly: true })).toMatchObject({
        runs: [
          { verdict: 'measured', evidence: { passRate: 0.75, baselineRate: null, delta: null, low: null, high: null } },
        ],
      });
      expect(await read()).toMatchObject({ runs: [{ verdict: rung === 'safe' ? 'better' : rung }] });
    }
  );

  it('never interprets a real integrity or trial gap as a usable first score', async () => {
    const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
    gate({ ...current, verdict: 'incomplete', incomplete_kinds: 'no_baseline,trial_gap' }, 1, suite, 'no_baseline');
    trial('a', 1, current);
    const result = await readStudyEvidence(sql, 'test_cat', { ...locked, baselineOnly: true });
    expect(result).toMatchObject({ runs: [{ verdict: 'incomplete', costUsd: null }] });
    if (result.state === 'partial') {
      expect(result.runs[0].evidence).toBeUndefined();
      expect(result.runs[0].originalReference).toBeUndefined();
    }
  });

  it('requires both latest rows, a locked direction, matching artifacts and fresh integrity', async () => {
    const reportPair = { reference: 'v2', candidate: 'candidate' };
    const identity = (digit: string) => ({ runtime: digit.repeat(64), requirements: '', config: '', wheelhouse: '' });
    const payload = {
      ...reportPair,
      id: 'f'.repeat(32),
      referenceRun: 'run-v2',
      candidateRun: 'run-candidate',
      left: identity('1'),
      right: identity('2'),
      verdict: 'worse',
      tasks: 3,
      margin: 0.05,
      delta: -0.15,
      low: -0.18,
      high: -0.12,
      metrics: [],
      metricsUnavailable: false,
    };
    const value = JSON.stringify(payload);
    gate({ study_pair: value });
    trial('cand', 1, { arm_config_digest: payload.right.runtime });
    trial('ref', 1, { arm: 'v2', arm_config_digest: payload.left.runtime }, suite, 'run-v2');
    const get = async (pair = reportPair) => {
      const res = await readStudyEvidence(sql, 'test_cat', { ...locked, reportPair: pair });
      expect(res.state).toBe('partial');
      return res.state === 'partial' ? res.runs.find((r) => r.runId === 'run-candidate')?.pair : null;
    };
    expect(await get()).toBeUndefined();
    gate({ arm: 'v2', study_pair: value }, 2);
    db.exec("UPDATE harbor_gate_results SET run_id='run-v2' WHERE gated_at=2");
    expect(await get()).toEqual(payload);
    expect(await get({ candidate: 'v2', reference: 'candidate' })).toBeUndefined();
    db.exec("INSERT INTO harbor_integrity VALUES ('ref',3,'hack')");
    expect(await get()).toBeUndefined();
    db.exec('DELETE FROM harbor_integrity');
    gate({ study_pair: JSON.stringify({ ...payload, id: 'a'.repeat(32) }) }, 3);
    expect(await get()).toBeUndefined();
    gate({ study_pair: value }, 4);
    db.exec(
      "UPDATE harbor_trial_usage SET labels=json_set(labels,'$.arm_config_digest',printf('%064d',3)) WHERE trial_id='ref'"
    );
    expect(await get()).toBeUndefined();
  });
  const empty = { state: 'confirmed_empty', studyId: locked.studyId };

  it('sums only matched trials once, ignores unrelated receipts and retains the newest verdict', async () => {
    expect(await read()).toEqual(empty);
    receipt('fail', 2, suite, 'other-lock');
    gate({ verdict: 'broken' });
    gate({}, 2);
    trial('a', 0.25);
    trial('b', 1);
    trial('c', 100, {}, suite, 'other-run');
    expect(await read()).toEqual({
      state: 'partial',
      studyId: locked.studyId,
      runs: [
        {
          runId: 'run-candidate',
          comparison: 'run',
          verdict: 'better',
          costUsd: 1.25,
          evidence: {
            revision: 7,
            suiteDigest: suite,
            arm: 'candidate',
            passRate: 0.75,
            baselineRate: 0.5,
            delta: 0.25,
            low: -0.1,
            high: 0.6,
            tasks: [{ name: 'repo/task', checksum: 'checksum-a', metrics: ['checks'] }],
          },
        },
      ],
    });
  });

  it('counts matched groups outside the aggregate and refuses a truncated result page', async () => {
    gate();
    trial('a', 2);
    const check: SqlRunner = async (statement, params) => {
      const rows = await sql(statement, params);
      if (params?.gates) {
        expect(statement).toMatch(
          /HAVING[\s\S]*?\)\s*SELECT run_id,[\s\S]*?COUNT\(\*\) OVER \(\) AS result_count[\s\S]+FROM matched/
        );
        rows[0][14] = '2';
      }
      return rows;
    };
    await expect(readStudyEvidence(check, 'test_cat', locked)).rejects.toThrow('Incomplete readout response');
  });

  it('reports version identity only for consistent runtime and dependency pins', async () => {
    gate();
    const pins = {
      arm_config_digest: 'e'.repeat(64),
      byo_requirements_digest: 'd'.repeat(64),
      byo_config_digest: '1'.repeat(64),
      byo_wheelhouse_digest: '2'.repeat(64),
      byo_artifact_pinning: 'requirements_hashes',
    };
    trial('one', 1, pins);
    expect(await read()).toMatchObject({
      runs: [
        {
          evidence: {
            runtimeDigest: pins.arm_config_digest,
            requirementsDigest: pins.byo_requirements_digest,
            configDigest: pins.byo_config_digest,
            wheelhouseDigest: pins.byo_wheelhouse_digest,
          },
        },
      ],
    });
    trial('two', 2, { ...pins, byo_requirements_digest: 'f'.repeat(64) });
    await expect(read()).rejects.toThrow(/runtime identities/);
    db.exec('DELETE FROM harbor_trial_usage');
    trial('three', 1, { byo_artifact_pinning: 'unpinned' });
    expect(await read()).toMatchObject({ runs: [{ evidence: { unpinned: true } }] });
  });

  it('withholds suppressed trials and never turns invalid attempts into task coverage', async () => {
    gate();
    trial('one', 4);
    db.exec('UPDATE harbor_trial_usage SET reward_valid = 0');
    expect(await read()).toMatchObject({ runs: [{ evidence: { tasks: [] } }] });
    gate({ verdict: 'incomplete' }, 2, suite, 'incomplete');
    const result = await read();
    expect(result.state).toBe('partial');
    if (result.state === 'partial') expect(result.runs[0].evidence).toBeUndefined();
  });

  it.each(Object.keys(labels))('requires matching %s on the gate and every trial', async (key) => {
    const mismatch = { [key]: key === 'study_run_kind' ? 'calibration' : 'other' };
    gate(mismatch);
    trial('a', 5);
    expect(await read()).toEqual(empty);
    gate({}, 2);
    trial('b', 1, mismatch);
    expect(await read()).toEqual(empty);
  });

  it('requires the physical suite digest on both sides even with correct labels', async () => {
    gate({}, 1, 'wrong');
    trial('a', 5);
    expect(await read()).toEqual(empty);
    gate({}, 2);
    trial('b', 2, {}, 'wrong');
    expect(await read()).toEqual(empty);
  });

  it('does not revive a prior verdict after invalidation or an ambiguous re-gate', async () => {
    trial('a', 1);
    gate();
    gate({ study_evidence_status: 'ineligible' }, 2);
    expect(await read()).toEqual(empty);
    gate({}, 2);
    expect(await read()).toEqual(empty);
  });

  it('requires an explicit run, a nonblank comparison and unique trials', async () => {
    gate({ comparison: '' });
    trial('a', 2, { comparison: '' });
    expect(await read()).toEqual(empty);
    db.exec('DELETE FROM harbor_trial_usage');
    gate({}, 2);
    trial('a', 1, {}, suite, 'different-run');
    expect(await read()).toEqual(empty);
    trial('b', 1);
    trial('b', 1);
    expect(await read()).toEqual(empty);
  });

  it('does not fall back to a prior pass or call unavailable evidence empty', async () => {
    receipt('fail', 2);
    expect(await read()).toMatchObject({ state: 'unavailable' });
    receipt('warn', 3, 'bad-digest');
    expect(await read()).toMatchObject({ state: 'unavailable' });
    receipt('warn', 4);
    expect(await read()).toEqual(empty);
    receipt('pass', 4);
    expect(await read()).toMatchObject({ state: 'unavailable' });
    db.exec('DELETE FROM study_calibration_v1');
    expect(await read()).toMatchObject({ state: 'unavailable' });
  });

  it.each([
    ['incomplete', '', 1, null],
    ['regression', 'canary,sandbox_void', 1, null],
    ['regression', 'hack', 1, 1],
    ['improvement', '', null, null],
    ['improvement', '', -1, null],
    ['improvement', '', 0, 0],
  ] as const)('handles %s / %s and cost %s', async (verdict, broken, cost, expected) => {
    gate({ broken_kinds: broken, verdict: verdict === 'regression' ? 'broken' : verdict }, 1, suite, verdict);
    trial('a', 0);
    trial('b', cost);
    expect(await read()).toMatchObject({ state: 'partial', runs: [{ costUsd: expected }] });
  });
});
