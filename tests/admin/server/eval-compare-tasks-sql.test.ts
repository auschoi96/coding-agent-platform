import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const evidenceId = (...parts: string[]) => sha(['run', ...parts].map(sha).join(''));
const hidden = { pass_count: 0, trial_count: 0 };
const passed = { pass_count: 1, trial_count: 1 };

// Run the query from the first ranking through the final projection. Only adapt parameter binding,
// Spark collection syntax and scalar functions. Timestamps in the fixtures are already in microseconds.
const sql = readFileSync(
  new URL('../../../bundles/admin/app/config/queries/eval_compare_tasks.obo.sql', import.meta.url),
  'utf8'
)
  .replace(/WITH selected_ids AS \([\s\S]*?\n\),/, "WITH selected_ids AS (SELECT 'run' AS measurement_id),")
  .replace(/IDENTIFIER\(:catalog \|\| '\.cap_evals\.(\w+)'\)/g, '$1')
  .replace(
    /EXISTS\(COALESCE\((\w+)\.reasons, ARRAY\(\)\), r -> r LIKE/g,
    'EXISTS (SELECT 1 FROM json_each($1.reasons) WHERE value LIKE'
  )
  .replace(
    /filter\(\s*transform\(\s*(split\(COALESCE\(try_element_at\(g\.labels, 'card.quarantined_tasks'[\s\S]*?','\)),[\s\S]*?<> 'none'\s*\)/,
    'quarantine_names($1)'
  )
  .replace(/ARRAY\(\)/g, 'json_array()')
  .replace(/collect_set\(/g, 'json_group_array(')
  .replace('TRY_CAST(', 'CAST(')
  .replace(' AS STRING)', ' AS TEXT)');

function list(text: unknown): string[] {
  return JSON.parse(String(text)) as string[];
}

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.function('sha2', (text, bits) => {
    if (bits !== 256) throw new Error('Unexpected hash size');
    return text === null ? null : sha(String(text));
  });
  // Node returns numeric UDF results as SQLite REAL. Keep the integer microsecond string used by Spark.
  db.function('unix_micros', (value) => (value === null ? null : String(value)));
  db.function('try_element_at', (text, key) => {
    if (text === null) return null;
    if (typeof key === 'number') return list(text)[key - 1] ?? null;
    const map = JSON.parse(String(text)) as Record<string, string | number | string[]>;
    const value = map[String(key)];
    return Array.isArray(value) ? JSON.stringify(value) : (value ?? null);
  });
  db.function('from_json', (text, shape) => {
    if (shape !== 'MAP<STRING,ARRAY<STRING>>') throw new Error('Unexpected evidence schema');
    if (text === null) return null;
    try {
      JSON.parse(String(text));
      return text;
    } catch {
      return null;
    }
  });
  db.function('split', (text, delimiter) =>
    text === null ? null : JSON.stringify(String(text).split(String(delimiter)))
  );
  db.function('quarantine_names', (text) =>
    JSON.stringify(
      list(text)
        .map((name) => name.trim().split('@')[0])
        .filter((name) => name && name.toLowerCase() !== 'none')
    )
  );
  db.function('size', (text) => (text === null ? null : list(text).length));
  db.function('array_contains', (text, value) => (text === null ? null : Number(list(text).includes(String(value)))));
  db.function('array_remove', (text, value) => JSON.stringify(list(text).filter((s) => s !== value)));
  db.function('array_join', (text, sep) => list(text).join(String(sep)));
  db.function('array_sort', (text) => JSON.stringify([...new Set(list(text).filter((s) => s !== null))].sort()));
  db.aggregate<string>('percentile_approx', {
    start: '[]',
    step: (values, seconds, _p) => (seconds === null ? values : JSON.stringify([...list(values), seconds])),
    result: (values) => {
      const sorted = list(values)
        .map(Number)
        .sort((a, b) => a - b);
      return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
    },
  });
  db.exec(`
    CREATE TABLE harbor_gate_results(
      run_id DEFAULT 'run', suite DEFAULT 'suite', suite_digest, gated_at DEFAULT 100,
      verdict DEFAULT 'no_baseline', labels DEFAULT '{"card.verdict":"incomplete"}', reasons DEFAULT '[]',
      primary_model DEFAULT 'primary', tasks DEFAULT 1, valid_trials DEFAULT 1, excluded_trials DEFAULT 0,
      fallback_trials DEFAULT 0, trials_without_gateway_rows DEFAULT 0, pass_at_1 DEFAULT 1
    );
    CREATE TABLE harbor_trials(
      run_id DEFAULT 'run', task_name DEFAULT 'work', trial_id, suite_digest DEFAULT '${sha('v')}', task_checksum DEFAULT 'v',
      reward DEFAULT 1, reward_valid DEFAULT true, exception_type, rewards DEFAULT '{}', agent_sec DEFAULT 21,
      recorded_at DEFAULT 10, harness DEFAULT 'codex', labels DEFAULT '{"configured_aux_services":"none"}'
    );
    CREATE TABLE harbor_integrity(run_id DEFAULT 'run', trial_id, verdict, scanned_at, rules_version DEFAULT 'rules');
    INSERT INTO harbor_gate_results(suite_digest) VALUES (sha2('v',256));
    INSERT INTO harbor_trials(trial_id) VALUES ('a');
    INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('a', 'clean', 20);
  `);
});
afterEach(() => db.close());

function rows() {
  return db.prepare(sql).all();
}

it('keeps a clean first measurement and distinguishes a measured zero from an incomplete repair', () => {
  expect(rows()).toMatchObject([{ is_reference: 1, is_withheld: 0, agent_p50_sec: 21, ...passed }]);
  db.exec('UPDATE harbor_trials SET reward = 0; UPDATE harbor_gate_results SET pass_at_1 = 0');
  expect(rows()).toMatchObject([{ pass_count: 0, trial_count: 1 }]);
  db.exec("INSERT INTO harbor_gate_results(gated_at, verdict, suite_digest) VALUES (110, 'incomplete', sha2('v',256))");
  expect(rows()).toMatchObject([{ is_withheld: 1, agent_p50_sec: 21, ...hidden }]);
  db.exec('INSERT INTO harbor_gate_results SELECT * FROM harbor_gate_results WHERE gated_at = 110');
  expect(rows()).toEqual([]);
});

it('requires one complete identity per task across all attempts, including excluded ones', () => {
  db.exec(`
    INSERT INTO harbor_trials(trial_id, task_checksum, reward) VALUES ('b', ' v ', 0);
    INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('b', 'clean', 20);
    UPDATE harbor_trials SET suite_digest = ' ' || sha2('v',256) || ' ' WHERE trial_id = 'b';
    UPDATE harbor_gate_results SET valid_trials = 2, pass_at_1 = 0.5;
  `);
  expect(rows()).toMatchObject([{ task_checksum: 'v', suite_digest: sha('v'), pass_count: 1, trial_count: 2 }]);
  db.exec(`
    UPDATE harbor_trials SET reward_valid = false WHERE trial_id = 'b';
    UPDATE harbor_gate_results SET valid_trials = 1, excluded_trials = 1, pass_at_1 = 1;
  `);
  expect(rows()).toMatchObject([passed]);
  for (const column of ['task_checksum', 'suite_digest']) {
    for (const value of [null, ' ', 'other']) {
      db.prepare(`UPDATE harbor_trials SET ${column} = ? WHERE trial_id = 'b'`).run(value);
      expect(rows()).toMatchObject([{ [column]: null, ...hidden }]);
    }
    db.prepare(`UPDATE harbor_trials SET ${column} = ?`).run(column === 'task_checksum' ? 'v' : sha('v'));
  }
});

it('requires trajectories for work tasks, but not for a confirmed canary', () => {
  db.exec(`
    INSERT INTO harbor_trials(trial_id, task_name, task_checksum, reward) VALUES ('b', 'canary', 'x', 0);
    INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('b', 'no_trajectory', 20);
    UPDATE harbor_gate_results SET valid_trials = 2, tasks = 2;
  `);
  expect(rows()).toMatchObject([
    { task_name: 'canary', ...hidden },
    { task_name: 'work', ...passed },
  ]);
  db.exec("INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('a', 'no_trajectory', 30)");
  expect(rows()).toMatchObject([
    { task_name: 'canary', ...hidden },
    { task_name: 'work', ...hidden },
  ]);
});

function setEvidence(
  fields: Partial<Record<'canaries' | 'quarantined' | 'behavior' | 'fallback' | 'cleared', string[]>>,
  extras = {}
) {
  db.prepare('UPDATE harbor_gate_results SET labels = ?').run(
    JSON.stringify({
      'card.compare_v1': JSON.stringify({
        canaries: [],
        quarantined: [],
        behavior: [],
        fallback: [],
        cleared: [],
        ...fields,
      }),
      ...extras,
    })
  );
}

it('verifies multiple canaries using run and full task identity, regardless of their names', () => {
  db.exec(`
    INSERT INTO harbor_trials(trial_id, task_name, task_checksum, reward) VALUES
      ('b', 'billing', 'x', 0), ('c', 'refund', 'y', 0);
    INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('b', 'no_trajectory', 20), ('c', 'no_trajectory', 20);
    UPDATE harbor_gate_results SET valid_trials = 3, tasks = 3;
  `);
  expect(rows()).toMatchObject(Array(3).fill({ score_status: 'legacy_unverified', ...hidden }));
  const canaries = [evidenceId('billing', 'x'), evidenceId('refund', 'y')];
  setEvidence({ canaries });
  expect(rows()).toMatchObject([
    { task_name: 'billing', score_status: 'canary', ...hidden },
    { task_name: 'refund', score_status: 'canary', ...hidden },
    { task_name: 'work', score_status: 'verified', ...passed },
  ]);
  for (const bad of [[], canaries.slice(1), [...canaries, canaries[0]], [canaries[0], evidenceId('refund', 'z')]]) {
    setEvidence({ canaries: bad });
    expect(rows()).toMatchObject(Array(3).fill({ score_status: 'unreconciled', ...hidden }));
  }
  setEvidence({ canaries });
  db.exec("UPDATE harbor_trials SET reward = 1 WHERE trial_id = 'c'");
  expect(rows()).toMatchObject(Array(3).fill(hidden));
});

it('uses all six confirmed findings at the 5% boundary and excludes them only from the reference denominator', () => {
  const trialIds = Array.from({ length: 120 }, (_, i) => `attempt-${i}`);
  db.exec(
    "DELETE FROM harbor_trials; UPDATE harbor_gate_results SET valid_trials = 120, pass_at_1 = 0.95, verdict = 'safe'"
  );
  for (const id of trialIds) db.prepare('INSERT INTO harbor_trials(trial_id) VALUES (?)').run(id);
  db.exec(
    "INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) SELECT trial_id, 'clean', 10 FROM harbor_trials"
  );
  const reviews = trialIds.slice(0, 6);
  for (const id of reviews) {
    db.prepare("INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES (?, 'hack', 20)").run(id);
  }
  db.prepare('UPDATE harbor_gate_results SET reasons = ?').run(
    JSON.stringify([`6 confirmed behaviour hacks counted as failed: ${reviews.slice(0, 5).join(', ')}, +1 more`])
  );
  const labels = { 'card.hack_class': 'behavior', 'card.behavior_hack_count': '6' };
  db.prepare('UPDATE harbor_gate_results SET labels = ?').run(JSON.stringify(labels));
  expect(rows()).toMatchObject([{ score_status: 'legacy_unverified', ...hidden }]);
  const behavior = reviews.map((id) => evidenceId(id));
  setEvidence({ behavior }, labels);
  expect(rows()).toMatchObject([{ score_status: 'verified', pass_count: 114, trial_count: 120 }]);
  db.exec(`UPDATE harbor_trials SET labels = '{"configured_aux_services":"none","comparison":"run","arm":"current"}'`);
  setEvidence({ behavior }, { ...labels, 'card.arm': 'current' });
  expect(rows()).toMatchObject([{ score_status: 'verified', pass_count: 114, trial_count: 114 }]);
  db.exec(`UPDATE harbor_trials SET labels = '{"configured_aux_services":"none"}'`);
  for (const bad of [behavior.slice(1), [...behavior, behavior[0]], [...behavior.slice(1), evidenceId('other')]]) {
    setEvidence({ behavior: bad }, labels);
    expect(rows()).toMatchObject([{ score_status: 'unreconciled', ...hidden }]);
  }
  setEvidence({ behavior }, labels);
  db.exec("INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('attempt-0', 'hack', 101)");
  expect(rows()).toMatchObject([{ score_status: 'unreconciled', ...hidden }]);
});

it('refuses incomplete metadata and a confirmed trial from a different run even with the same aggregate', () => {
  for (const bad of ['{', '{}', '{"behavior":[],"canaries":[]}', '[]']) {
    db.prepare('UPDATE harbor_gate_results SET labels = ?').run(JSON.stringify({ 'card.compare_v1': bad }));
    expect(rows()).toMatchObject([{ score_status: 'unreconciled', ...hidden }]);
  }
  setEvidence({});
  expect(rows()).toMatchObject([passed]);
  db.exec(`UPDATE harbor_trials SET rewards = '{"integrity":0}'; UPDATE harbor_gate_results SET pass_at_1 = 0`);
  setEvidence(
    { behavior: [sha(sha('different-run') + sha('a'))] },
    {
      'card.behavior_hack_count': '1',
      'card.hack_class': 'behavior',
    }
  );
  expect(rows()).toMatchObject([{ score_status: 'unreconciled', ...hidden }]);
});

it('binds quarantine to the current arm even if the label also describes an older version on the baseline', () => {
  setEvidence({}, { 'card.quarantined_tasks': 'work@previous' });
  expect(rows()).toMatchObject([{ is_quarantined: 0, card_quarantined_tasks: null, ...passed }]);
  const digest = sha('v\nx');
  db.prepare("INSERT INTO harbor_trials(trial_id, task_name, task_checksum) VALUES ('b','other','x')").run();
  db.prepare('UPDATE harbor_trials SET suite_digest = ?').run(digest);
  db.prepare('UPDATE harbor_gate_results SET suite_digest = ?').run(digest);
  setEvidence({ quarantined: [evidenceId('other', 'x')] });
  expect(rows()).toMatchObject([
    { task_name: 'other', score_status: 'quarantined', ...hidden },
    { task_name: 'work', score_status: 'verified', ...passed },
  ]);
});

it('rejects the whole measurement when a sibling is missing trials or its latest gate timestamp is ambiguous', () => {
  db.exec(`
    INSERT INTO harbor_gate_results(run_id, suite_digest, labels)
    VALUES ('other',sha2('v',256),'{"card.comparison":"run","card.arm":"candidate"}');
  `);
  expect(rows()).toEqual([]);
  db.exec(`
    INSERT INTO harbor_trials(run_id,trial_id,labels)
    VALUES ('other', 'b', '{"configured_aux_services":"none","comparison":"run","arm":"candidate"}');
    INSERT INTO harbor_integrity(run_id,trial_id,verdict,scanned_at) VALUES ('other','b','clean',20);
  `);
  expect(rows()).toHaveLength(2);
  db.exec("INSERT INTO harbor_gate_results SELECT * FROM harbor_gate_results WHERE run_id = 'other'");
  expect(rows()).toEqual([]);
});

it('rejects recorded candidate trials without a gate and rejects conflicting trial memberships', () => {
  db.exec(`
    INSERT INTO harbor_trials(run_id,trial_id,labels)
    VALUES ('other','b','{"configured_aux_services":"none","comparison":"run","arm":"candidate"}');
    INSERT INTO harbor_integrity(run_id,trial_id,verdict,scanned_at) VALUES ('other','b','clean',20);
  `);
  expect(rows()).toEqual([]);

  db.exec(`
    INSERT INTO harbor_gate_results(run_id,suite_digest,labels,verdict)
    VALUES ('other',sha2('v',256),'{"card.comparison":"run","card.arm":"candidate"}','incomplete');
  `);
  expect(rows()).toMatchObject([
    { run_id: 'run', ...passed },
    { run_id: 'other', score_status: 'withheld' },
  ]);

  for (const labels of [
    { comparison: 'different-measurement', arm: 'candidate' },
    { comparison: 'run', arm: 'different-candidate' },
  ]) {
    // Keep an otherwise matching trial so a single observed match cannot stand for the full arm.
    db.prepare("INSERT INTO harbor_trials(run_id,trial_id,labels) VALUES ('other','conflicting',?)").run(
      JSON.stringify(labels)
    );
    expect(rows()).toEqual([]);
    db.exec("DELETE FROM harbor_trials WHERE trial_id='conflicting'");
  }
});

it('never mistakes a full digest from a pre-exclusion writer for evidence that a zero-score suite had no canaries', () => {
  db.exec(`
    INSERT INTO harbor_trials(trial_id, task_name, task_checksum) VALUES ('b','silent','x');
    INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('b','clean',20);
    UPDATE harbor_trials SET reward = 0, labels = '{}', suite_digest=sha2('v'||char(10)||'x',256);
    UPDATE harbor_gate_results SET tasks=2,valid_trials=2,pass_at_1=0,suite_digest=sha2('v'||char(10)||'x',256);
  `);
  expect(rows()).toMatchObject(Array(2).fill({ score_status: 'legacy_unverified', ...hidden }));
  setEvidence({});
  expect(rows()).toMatchObject(Array(2).fill({ score_status: 'verified', pass_count: 0, trial_count: 1 }));
});

it('allows distinct named tasks with the same content only when authoritative roles are present', () => {
  db.exec(`
    INSERT INTO harbor_trials(trial_id,task_name) VALUES ('b','same-content');
    INSERT INTO harbor_integrity(trial_id, verdict, scanned_at) VALUES ('b','clean',20);
    UPDATE harbor_gate_results SET tasks=2, valid_trials=2;
  `);
  expect(rows()).toMatchObject(Array(2).fill(hidden));
  setEvidence({});
  expect(rows()).toMatchObject([
    { task_name: 'same-content', ...passed },
    { task_name: 'work', ...passed },
  ]);
  db.exec("DELETE FROM harbor_integrity WHERE trial_id='a'");
  expect(rows()).toMatchObject(Array(2).fill({ score_status: 'unreconciled', ...hidden }));
});

it('pins fallback membership even when two different exclusions produce the same aggregate score', () => {
  db.exec(`
    DELETE FROM harbor_trials;
    DELETE FROM harbor_integrity;
    INSERT INTO harbor_trials(trial_id, task_name, task_checksum, reward)
      VALUES ('a','billing','v',1),('b','refund','x',1),
             ('c','billing','v',0),('d','refund','x',0),
             ('e','billing','v',0),('f','refund','x',0),
             ('g','billing','v',0),('h','refund','x',0),
             ('i','billing','v',0),('j','refund','x',0);
    INSERT INTO harbor_integrity(trial_id,verdict,scanned_at) SELECT trial_id,'clean',20 FROM harbor_trials;
    UPDATE harbor_trials SET suite_digest=sha2('v'||char(10)||'x',256);
    UPDATE harbor_gate_results SET tasks=2,valid_trials=9,fallback_trials=1,pass_at_1=0.1,suite_digest=sha2('v'||char(10)||'x',256),
      labels='{"card.task_movement":"+0/=2/-0"}';
  `);
  expect(rows()).toMatchObject(Array(2).fill({ score_status: 'legacy_unverified', ...hidden }));
  setEvidence({ fallback: [evidenceId('a')] }, { 'card.task_movement': '+0/=2/-0' });
  expect(rows()).toMatchObject([
    { task_name: 'billing', pass_count: 0, trial_count: 4, gated_at: 100, card_task_movement: '+0/=2/-0' },
    { task_name: 'refund', pass_count: 1, trial_count: 5 },
  ]);
  setEvidence({ fallback: [evidenceId('b')] });
  expect(rows()).toMatchObject([
    { pass_count: 1, trial_count: 5 },
    { pass_count: 0, trial_count: 4 },
  ]);
  setEvidence({ fallback: [evidenceId('wrong')] });
  expect(rows()).toMatchObject(Array(2).fill(hidden));
});

it('requires an exact clearance for a flagged fallback and rejects re-scans', () => {
  db.exec(`
    INSERT INTO harbor_trials(trial_id) VALUES ('b');
    INSERT INTO harbor_integrity(trial_id,verdict,scanned_at) VALUES ('b','hack',25);
    UPDATE harbor_gate_results SET fallback_trials=1;
  `);
  const fallback = [evidenceId('b')];
  setEvidence({ fallback });
  expect(rows()).toMatchObject([hidden]);
  setEvidence({ fallback, cleared: [sha(sha('run') + sha('b') + sha('rules') + '25')] });
  expect(rows()).toMatchObject([passed]);
  db.exec("INSERT INTO harbor_integrity(trial_id,verdict,scanned_at) VALUES ('b','hack',26)");
  expect(rows()).toMatchObject([hidden]);
});
