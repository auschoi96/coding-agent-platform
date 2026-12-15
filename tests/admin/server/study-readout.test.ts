import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalMetricSpecSha256 } from '@app/shared/metric-lock';
import type { StudyMetricTemplateSpec } from '@app/shared/study-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqlRunner } from '@app/server/install-record';
import { readStudyEvidence } from '@app/server/study-readout';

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
      CREATE TABLE harbor_gate_metric_results(run_id, gated_at, suite_digest, metric_name, kind, direction, range_min, range_max, unit, cand_trials, cand_tasks, ci_status, labels, metric_spec_sha256,
        baseline_run_ids, arm_mean, baseline_mean, delta, ci_low, ci_high, n_tasks, baseline_trials);
      CREATE TABLE harbor_integrity(trial_id, scanned_at, verdict);
      CREATE TABLE study_calibration_v1(study_id, study_lock_digest, value_card_digest, suite_digest, overall_trust_status, recorded_at);
      CREATE TABLE harbor_gate_results(run_id, gated_at, suite_digest, verdict, labels, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high, baseline_run_ids);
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
      .replace('size(c.baseline_run_ids)', 'json_array_length(c.baseline_run_ids)')
      .replace('try_element_at(c.baseline_run_ids,1)', "json_extract(c.baseline_run_ids,'$[0]')")
      .replace(/IDENTIFIER\(:(\w+)\)/g, (_, key: string) => {
        const table = params[key];
        expect(table).toMatch(
          /^test_cat\.cap_evals\.(study_calibration_v1|harbor_gate_results|harbor_trial_usage|harbor_integrity|harbor_gate_metric_results)$/
        );
        delete bindings[key];
        return table.split('.')[2];
      })
      .replace(/((?:[tcb]\.)?labels)\['([^']+)'\]/g, 'json_extract($1, \'$."$2"\')');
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
    db.prepare('INSERT INTO harbor_gate_results VALUES (?, ?, ?, ?, ?,0.75,0.5,0.25,-0.1,0.6,?)').run(
      'run-candidate',
      at,
      actual,
      verdict,
      JSON.stringify(prefixed),
      JSON.stringify(card.arm === 'current' ? [] : [card.comparison])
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
  describe('ordinary current versus candidate metrics', () => {
    const spec: StudyMetricTemplateSpec = {
      schema_version: 1,
      template_id: 'checks',
      name: 'checks',
      description: 'Fraction of failed checks',
      kind: 'side',
      direction: 'lower_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    };
    const plan = { ...locked, metrics: [spec] };
    const taskIds = ['a', 'b'].map((suffix) =>
      createHash('sha256').update(`repo/${suffix}\0checksum-${suffix}`).digest('hex')
    );
    const expected = {
      name: 'checks',
      baselineMean: 0.75,
      candidateMean: 0.5,
      delta: -0.25,
      low: -1,
      high: 1,
      tasks: 2,
      candidateTrials: 2,
      baselineTrials: 2,
    };
    beforeEach(() => {
      for (const current of [true, false]) {
        const arm = current ? 'current' : 'candidate';
        const run = current ? 'run' : 'run-candidate';
        const at = current ? 1 : 2;
        const pins = { arm, arm_config_digest: (current ? '1' : '2').repeat(64) };
        if (current) {
          gate(
            { ...pins, verdict: 'incomplete', incomplete_kinds: 'no_baseline', better: 'false' },
            at,
            suite,
            'no_baseline'
          );
          db.exec("UPDATE harbor_gate_results SET run_id='run'");
        } else gate(pins, at);
        for (const suffix of ['a', 'b']) {
          const trialId = arm + suffix;
          trial(trialId, 1, pins, suite, run);
          db.prepare('UPDATE harbor_trial_usage SET task_name=?, task_checksum=? WHERE trial_id=?').run(
            'repo/' + suffix,
            'checksum-' + suffix,
            trialId
          );
        }
        const coverage = {
          eligible: 2,
          mean: current ? 0.75 : 0.5,
          task_ids: current ? taskIds : [...taskIds].reverse(),
        };
        db.prepare(
          `INSERT INTO harbor_gate_metric_results VALUES
          (?,?,?,'checks','side','lower_is_better',0,1,NULL,2,2,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(
          run,
          at,
          suite,
          current ? 'no_baseline' : 'ok',
          JSON.stringify({ ...labels, arm, study_evidence_status: 'eligible', coverage_v1: JSON.stringify(coverage) }),
          canonicalMetricSpecSha256(spec.name, { ...spec }),
          current ? '[]' : '["run"]',
          current ? 0.75 : 0.5,
          current ? null : 0.75,
          current ? null : -0.25,
          current ? null : -1,
          current ? null : 1,
          current ? 0 : 2,
          current ? 0 : 2
        );
      }
    });
    async function comparison(reader = sql) {
      const result = await readStudyEvidence(reader, 'test_cat', plan);
      if (result.state !== 'partial') throw new Error('Expected independent suite evidence');
      expect(result.runs.find((r) => r.runId === 'run')?.comparisonMetrics).toBeUndefined();
      return result.runs.find((r) => r.runId === 'run-candidate')?.comparisonMetrics;
    }
    it('uses the paired gate scores even when current has no history and keeps the raw delta direction', async () => {
      expect(await comparison()).toEqual([expected]);
      db.exec(
        "UPDATE harbor_gate_metric_results SET ci_status='zero_variance_tie',ci_low=NULL,ci_high=NULL WHERE run_id='run-candidate'"
      );
      expect(await comparison()).toEqual([{ ...expected, low: null, high: null }]);
    });
    it('uses the explicit paired current score, never its unrelated historical comparison', async () => {
      db.exec(`UPDATE harbor_gate_results SET verdict='no_detectable_change',baseline_run_ids='["past"]',
          labels=json_remove(json_set(labels,'$."card.verdict"','safe'),'$."card.incomplete_kinds"') WHERE run_id='run';
        UPDATE harbor_gate_metric_results SET baseline_run_ids='["past"]',baseline_mean=0.1,arm_mean=1,
          ci_status='single_task',n_tasks=1 WHERE run_id='run'`);
      expect(await comparison()).toEqual([expected]);
      db.exec(`UPDATE harbor_gate_results SET baseline_run_ids='["past"]' WHERE run_id='run-candidate';
        UPDATE harbor_gate_metric_results SET baseline_run_ids='["past"]' WHERE run_id='run-candidate'`);
      expect(await comparison()).toBeUndefined();
    });
    it('rejects equal counts for different task identities, even with valid per-arm coverage', async () => {
      const different = createHash('sha256').update('repo/b\0different').digest('hex');
      db.exec("UPDATE harbor_trial_usage SET task_checksum='different' WHERE trial_id='currentb'");
      db.prepare("UPDATE harbor_gate_metric_results SET labels=replace(labels,?,?) WHERE run_id='run'").run(
        taskIds[1],
        different
      );
      expect(await comparison()).toBeUndefined();
    });
    it('uses paired task means even when unequal repeats change the observed trial mean', async () => {
      trial('extra', 1, { arm_config_digest: '2'.repeat(64) });
      db.exec("UPDATE harbor_trial_usage SET task_name='repo/b',task_checksum='checksum-b' WHERE trial_id='extra'");
      db.prepare(
        "UPDATE harbor_gate_metric_results SET cand_trials=3,labels=json_set(labels,'$.coverage_v1',?) WHERE run_id='run-candidate'"
      ).run(JSON.stringify({ eligible: 3, mean: 2 / 3, task_ids: taskIds }));
      expect(await comparison()).toEqual([{ ...expected, candidateTrials: 3 }]);
    });
    it('keeps an explicit single-task score without inventing an interval', async () => {
      for (const [id, mean] of [
        ['run', 0.75],
        ['run-candidate', 0.5],
      ] as const) {
        const coverage = JSON.stringify({ eligible: 1, mean, task_ids: [taskIds[0]] });
        db.prepare(
          "UPDATE harbor_gate_metric_results SET labels=json_set(labels,'$.coverage_v1',?),cand_tasks=1,cand_trials=1 WHERE run_id=?"
        ).run(coverage, id);
      }
      db.exec(`DELETE FROM harbor_trial_usage WHERE task_name='repo/b';
        UPDATE harbor_gate_metric_results SET ci_status='single_task',ci_low=NULL,ci_high=NULL,n_tasks=1,baseline_trials=1 WHERE run_id='run-candidate'`);
      expect(await comparison()).toEqual([
        { ...expected, tasks: 1, candidateTrials: 1, baselineTrials: 1, low: null, high: null },
      ]);
    });
    it.each(['run', 'run-candidate'])('checks scope, identity, suppression and coverage on %s', async (run) => {
      const alter = (change: string) =>
        db.prepare(`UPDATE harbor_gate_metric_results SET ${change} WHERE run_id=?`).run(run);
      for (const change of [
        'study_id',
        'study_revision',
        'study_run_kind',
        'study_evidence_status',
        'comparison',
        'arm',
        'study_lock_digest',
        'study_suite_digest',
        'value_card_digest',
      ]) {
        db.exec('SAVEPOINT mismatch');
        alter(`labels=json_set(labels,'$.${change}','other')`);
        expect(await comparison(), change).toBeUndefined();
        db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
      }
      for (const change of [
        "suite_digest='wrong'",
        "ci_status='suppressed'",
        'gated_at=0',
        "metric_spec_sha256='wrong'",
        "direction='higher_is_better'",
        "kind='gating'",
        "unit='ms'",
        'cand_trials=1',
        'cand_tasks=3',
        "labels=json_set(labels,'$.coverage_v1','invalid')",
        "labels=json_set(labels,'$.coverage_v1',CAST(json_set(json_extract(labels,'$.coverage_v1'),'$.eligible',3) AS TEXT))",
      ]) {
        db.exec('SAVEPOINT mismatch');
        alter(change);
        expect(await comparison(), change).toBeUndefined();
        db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
      }
      db.prepare('INSERT INTO harbor_gate_metric_results SELECT * FROM harbor_gate_metric_results WHERE run_id=?').run(
        run
      );
      expect(await comparison()).toBeUndefined();
    });
    it.each(['currenta', 'candidatea'])('withholds later integrity findings on %s', async (trialId) => {
      db.prepare("INSERT INTO harbor_integrity VALUES (?,3,'hack')").run(trialId);
      expect(await comparison()).toBeUndefined();
    });
    it.each([
      "UPDATE harbor_gate_metric_results SET metric_spec_sha256=printf('%064d',4)",
      "UPDATE harbor_gate_metric_results SET baseline_run_ids='[\"other\"]' WHERE run_id='run-candidate'",
      "UPDATE harbor_gate_results SET baseline_run_ids='[\"other\"]' WHERE run_id='run-candidate'",
      "UPDATE harbor_trial_usage SET task_checksum='changed' WHERE trial_id='currenta'",
      "UPDATE harbor_gate_metric_results SET ci_status='unsupported_range'",
      'UPDATE harbor_gate_metric_results SET baseline_trials=1',
      'UPDATE harbor_gate_metric_results SET delta=NULL',
      'UPDATE harbor_gate_metric_results SET delta=0.25',
      'UPDATE harbor_gate_metric_results SET ci_low=0',
      'UPDATE harbor_gate_metric_results SET ci_high=NULL',
      'UPDATE harbor_gate_metric_results SET arm_mean=2',
      "UPDATE harbor_gate_metric_results SET arm_mean=0.25,delta=-0.5 WHERE run_id='run-candidate'",
      "UPDATE harbor_gate_results SET gated_at=3 WHERE run_id='run'; UPDATE harbor_gate_metric_results SET gated_at=3 WHERE run_id='run'",
      "UPDATE harbor_gate_results SET labels=json_set(labels,'$.\"card.incomplete_kinds\"','no_baseline,trial_gap') WHERE run_id='run'",
      "INSERT INTO harbor_gate_results SELECT * FROM harbor_gate_results WHERE run_id='run'",
    ])('rejects malformed or stale comparisons after %s', async (change) => {
      db.exec(change);
      expect(await comparison()).toBeUndefined();
    });
    it('keeps suite evidence on a permission error, truncation or a concurrent re-gate', async () => {
      for (const mode of ['denied', 'truncated', 'repaired']) {
        const reader: SqlRunner = async (statement, params) => {
          if (!params?.metrics) return sql(statement, params);
          if (mode === 'denied') throw new Error('PERMISSION_DENIED');
          if (mode === 'repaired')
            db.exec(
              "UPDATE harbor_gate_results SET gated_at=5 WHERE run_id='run-candidate'; UPDATE harbor_gate_metric_results SET gated_at=5 WHERE run_id='run-candidate'"
            );
          const rows = await sql(statement, params);
          if (mode === 'truncated') rows[0][23] = '2';
          return rows;
        };
        expect(await comparison(reader)).toBeUndefined();
      }
    });
    it('never substitutes a comparison to current for the locked named pair', async () => {
      const result = await readStudyEvidence(sql, 'test_cat', {
        ...plan,
        reportPair: { reference: 'v2', candidate: 'candidate' },
      });
      expect(result.state).toBe('partial');
      if (result.state === 'partial') expect(result.runs.every((r) => !r.comparisonMetrics && !r.pair)).toBe(true);
    });
  });

  it('retains the first current measurement by trial time, never by re-judgment order', async () => {
    const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
    const first = { ...current, verdict: 'incomplete', better: 'false', incomplete_kinds: 'no_baseline' };
    gate(first, 5, suite, 'no_baseline');
    trial('a', 1, current);
    const coverage = JSON.stringify({ eligible: 4, mean: 0.5, task_ids: ['a'.repeat(64)] });
    const addMetric = (at: number) =>
      db
        .prepare(
          "INSERT INTO harbor_gate_metric_results (run_id,gated_at,suite_digest,metric_name,kind,direction,range_min,range_max,unit,cand_trials,cand_tasks,ci_status,labels,metric_spec_sha256) VALUES ('run-candidate',?,?,'checks','gating','higher_is_better',0,1,NULL,2,1,'no_baseline',?,?)"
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
