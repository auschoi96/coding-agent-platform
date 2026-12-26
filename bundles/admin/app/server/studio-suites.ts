import { createHash } from 'node:crypto';
import type { Application } from 'express';
import { z } from 'zod';
import { parseMetricsJsonDeclarations, type LockedMetricDeclaration } from '../shared/metric-lock';
import { MAX_METRICS_JSON_BYTES, METRIC_NAME_RE, validateRequestedMetricsSpec } from '../shared/metric-spec-contract';
import { canonicalJsonStringify } from '../shared/study-types';
import type {
  StudioSuiteReference,
  StudioSuiteVersion,
  StudioSuiteVersions,
  SuiteTaskVersion,
} from '../shared/studio-suites';
import { resolveCurrentUserObo } from './actions/broker';
import { ActionRefused } from './actions/refusal';
import { mapWithConcurrency } from './changes';
import {
  ENV_NAME_RE,
  MAX_SUITE_TASKS,
  parseEditEvalSuiteJson,
  parseJsonStrict,
  parsePlainKitYaml,
  SHA256_RE,
  SUITE_NAME_RE,
} from './input-edits';
import {
  classifyDatabricksError,
  databricksRequest,
  installRecordPath,
  PLAIN_CATALOG_RE,
  runSqlStatement,
  type AsUser,
  type SqlRunner,
} from './install-record';
import { decodeExport, type KitEnv } from './kit';
import {
  computeHarborTaskChecksum,
  MAX_TASK_FILES,
  parseInputsManifestEntries,
  parseProofReceiptJson,
  parseTaskNameFromToml,
  TASK_SAFE_ID_RE,
  validateTaskRelPath,
} from './tasks-staging';
import { readVolumeStreamBounded } from './volume-stream';

const HISTORY_LIMIT = 8;
const KIB = 1024;
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const digest = (value: unknown) => hash(canonicalJsonStringify(value));
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

class Unavailable extends Error {
  constructor(readonly status = 409) {
    super('Suite evidence unavailable');
  }
}

async function installed(env: KitEnv) {
  const record = decodeExport(
    await databricksRequest('GET', '/api/2.0/workspace/export', {
      path: installRecordPath(env.kitFolder),
      format: 'SOURCE',
    })
  );
  if (
    !object(record) ||
    record.environment !== env.target ||
    record.status !== 'finished' ||
    ('admin_code_at' in record && (typeof record.admin_code_at !== 'string' || !record.admin_code_at.trim())) ||
    typeof record.release !== 'string' ||
    !SHA256_RE.test(record.release) ||
    typeof record.inputs_digest !== 'string' ||
    !SHA256_RE.test(record.inputs_digest)
  )
    throw new Unavailable();
  return { inputs: record.inputs_digest, release: record.release };
}

type SuiteInputReader = (path: string, limit: number) => Promise<Uint8Array>;

// Only read listed metadata. Hidden checks, references, task instructions and payloads stay in the volume.
function snapshotReader(env: KitEnv, readBytes: SuiteInputReader) {
  let reads = 0;
  let remaining = 16 * 1024 * KIB;
  async function checked(path: string, expected: string, limit: number) {
    if (++reads > 700 || remaining <= 0) throw new Unavailable();
    const bytes = await readBytes(path, Math.min(limit, remaining));
    remaining -= bytes.byteLength;
    if (bytes.byteLength > limit || remaining < 0 || hash(bytes) !== expected) throw new Unavailable();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  return async (inputs: string) => {
    if (!SHA256_RE.test(inputs)) throw new Unavailable();
    const root = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${inputs}/`;
    const manifest = await checked(root + 'INPUTS', inputs, 4 * 1024 * KIB);
    const entries = parseInputsManifestEntries(manifest);
    const index = new Map<string, string>();
    // parseInputsManifestEntries tolerates malformed lines for the discovery list. Versions must not.
    if (
      !entries.length ||
      entries.length > 32000 ||
      entries.map((e) => `${e.mode} ${e.sha256} ${e.path}\n`).join('') !== manifest
    )
      throw new Unavailable();
    let previous = '';
    for (const entry of entries) {
      // Match changes.py:manifest. A different ordering, duplicate, or path
      // alias must not describe the same installed input.
      if (
        !['100644', '100755'].includes(entry.mode) ||
        Buffer.compare(Buffer.from(previous), Buffer.from(entry.path)) >= 0 ||
        entry.path.includes('\\') ||
        entry.path.split('/').some((p) => !p || p === '.' || p === '..')
      )
        throw new Unavailable();
      previous = entry.path;
      index.set(entry.path, entry.sha256);
    }
    async function read(path: string, limit = 128 * KIB) {
      const expected = index.get(path);
      if (!expected) throw new Unavailable();
      return checked(root + path, expected, limit);
    }
    return { inputs, entries, index, read };
  };
}
type Snapshot = Awaited<ReturnType<ReturnType<typeof snapshotReader>>>;

function taskPaths(doc: Record<string, unknown>) {
  if (
    !Array.isArray(doc.tasks) ||
    !doc.tasks.length ||
    doc.tasks.length > MAX_SUITE_TASKS ||
    Object.keys(doc).some((k) => k !== 'tasks' && k !== 'environment') ||
    (doc.environment !== undefined &&
      (!object(doc.environment) ||
        Object.keys(doc.environment).length !== 1 ||
        typeof doc.environment.force_build !== 'boolean'))
  )
    throw new Unavailable();
  const paths = doc.tasks.map((task: unknown) => {
    if (!object(task) || Object.keys(task).length !== 1 || typeof task.path !== 'string') throw new Unavailable();
    const [prefix, repo, slug, ...rest] = task.path.split('/');
    if (
      prefix !== 'tasks' ||
      !repo ||
      !slug ||
      rest.length ||
      !TASK_SAFE_ID_RE.test(repo) ||
      !TASK_SAFE_ID_RE.test(slug)
    )
      throw new Unavailable();
    return task.path;
  });
  if (new Set(paths).size !== paths.length) throw new Unavailable();
  return paths;
}

function metricDefinitions(raw: string) {
  const doc = parseJsonStrict(raw, 'metrics');
  if (!object(doc)) throw new Unavailable();
  if (
    'schema_version' in doc &&
    (doc.schema_version !== 2 || Object.keys(doc).some((key) => key !== 'metrics' && key !== 'schema_version'))
  )
    throw new Unavailable();
  const map = doc.schema_version === 2 ? doc.metrics : doc;
  const metrics = parseMetricsJsonDeclarations(raw);
  if (
    !object(map) ||
    !metrics.length ||
    metrics.length > 10 ||
    metrics.length !== Object.keys(map).length ||
    metrics.some((m) => !METRIC_NAME_RE.test(m.metricName))
  )
    throw new Unavailable();
  // metric-lock normalizes defaults. Check the on-disk contract before presenting them.
  for (const { metricName, rangeMin, rangeMax } of metrics) {
    const item = map[metricName];
    if (!object(item) || 'name' in item) throw new Unavailable();
    const { tests, ...spec } = item;
    if (
      !validateRequestedMetricsSpec([{ name: metricName, ...spec }]).ok ||
      (doc.schema_version === 2 ? !('kind' in spec) : Object.keys(spec).length !== 1)
    )
      throw new Unavailable();
    if (spec.source === 'collector') {
      if ('tests' in item) throw new Unavailable();
    } else if (
      !Array.isArray(tests) ||
      !tests.length ||
      tests.some((t) => typeof t !== 'string' || !t.trim()) ||
      new Set(tests).size !== tests.length ||
      rangeMin !== 0 ||
      rangeMax !== 1
    )
      throw new Unavailable();
  }
  return metrics;
}

// adopt_benchmark.py writes this stamp in [metadata] before computing the checksum.
function hasProofStamp(toml: string) {
  let inMetadata = false;
  let proven = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) inMetadata = /^\[metadata\]\s*(#.*)?$/.test(line);
    if (inMetadata && /^proof_status\s*=/.test(line)) {
      if (proven || line !== 'proof_status = "proven"') return false;
      proven = true;
    }
  }
  return proven;
}

async function versionOf(
  snapshot: Snapshot,
  env: KitEnv,
  suitePath: string,
  current: boolean
): Promise<StudioSuiteVersion | null> {
  const { read, index, entries, inputs } = snapshot;
  const path = 'evals/harbor/' + suitePath;
  if (!index.has(path)) return null;
  const tasks = taskPaths(parsePlainKitYaml(await read(path)));
  const profilePath = path.replace(/\.yaml$/, '.profile.yaml');
  const profile = index.has(profilePath) ? parsePlainKitYaml(await read(profilePath)) : {};
  const suiteName = suitePath.split('/').pop()!.slice(0, -5);
  parseEditEvalSuiteJson(JSON.stringify({ suite_name: suiteName, profile }));
  // gate.py assigns each task to its FIRST matching work type. Preserve this one
  // mapping's order when canonicalizing the scoring profile.
  const profileDigest = Object.keys(profile).length
    ? digest({ ...profile, work_types: object(profile.work_types) ? Object.entries(profile.work_types) : undefined })
    : null;
  const byTask = new Map(tasks.map((t) => [t, [] as typeof entries]));
  for (const entry of entries) {
    if (!entry.path.startsWith('evals/harbor/tasks/')) continue;
    const name = entry.path.slice('evals/harbor/'.length).split('/', 3).join('/');
    byTask.get(name)?.push(entry);
  }
  const records = await mapWithConcurrency(tasks, 4, async (task) => {
    const [, taskRepo, taskSlug] = task.split('/');
    const root = 'evals/harbor/' + task + '/';
    const files = byTask.get(task)!;
    if (files.length > MAX_TASK_FILES) throw new Unavailable();
    const tree = new Map(
      files.map((f) => {
        const file = f.path.slice(root.length);
        if (validateTaskRelPath(file) !== file) throw new Unavailable();
        return [file, f.sha256] as const;
      })
    );
    for (const file of [
      'task.toml',
      'instruction.md',
      'environment/Dockerfile',
      'tests/test.sh',
      'solution/solve.sh',
    ]) {
      if (!tree.has(file)) throw new Unavailable();
    }
    const toml = await read(root + 'task.toml');
    const name = parseTaskNameFromToml(toml);
    if (name !== taskRepo + '/' + taskSlug) throw new Unavailable();
    const checksum = computeHarborTaskChecksum(tree);
    const metricsDigest = tree.get('tests/metrics.json') ?? null;
    const metrics = metricsDigest
      ? metricDefinitions(await read(root + 'tests/metrics.json', MAX_METRICS_JSON_BYTES))
      : [];
    const receiptPath = `evals/harbor/envs/${env.target}/proofs/${taskRepo}/${taskSlug}.json`;
    const raw = index.has(receiptPath) ? await read(receiptPath, 4096) : null;
    const doc = raw === null ? null : parseJsonStrict(raw, 'proof');
    const receipt = raw === null ? null : parseProofReceiptJson(raw, { taskRepo, taskSlug });
    const proofId =
      hasProofStamp(toml) &&
      object(doc) &&
      doc.task_checksum === checksum &&
      receipt?.taskChecksum === checksum &&
      z.iso.datetime().safeParse(receipt.provenAt).success &&
      Date.parse(receipt.provenAt) <= Date.now()
        ? receipt.proofId
        : null;
    const graderDigest = digest(
      files.filter((f) => f.path.startsWith(root + 'tests/') && f.path !== root + 'tests/metrics.json')
    );
    const info: SuiteTaskVersion = {
      path: task,
      checksum,
      metricsDigest,
      graderDigest,
      proofId,
      proof: proofId ? 'matched' : raw === null ? 'missing' : 'mismatch',
    };
    return { info, metrics, content: digest(files) };
  });
  const contracts = new Map<string, LockedMetricDeclaration>();
  for (const { metrics } of records) {
    for (const metric of metrics) {
      const earlier = contracts.get(metric.metricName);
      if (earlier && earlier.metricSpecSha256 !== metric.metricSpecSha256) throw new Unavailable();
      contracts.set(metric.metricName, metric);
    }
  }
  const taskVersions = records.map((r) => r.info);
  const proofIds = taskVersions.flatMap((t) => (t.proofId ? [t.proofId] : []));
  if (new Set(proofIds).size !== proofIds.length) throw new Unavailable();
  // results.py hashes distinct non-canary checksums. Avoid guessing which patterns resolved at runtime.
  const checksums = [...new Set(taskVersions.map((t) => t.checksum))].sort();
  const suiteDigest =
    profile.canaries !== undefined && !(Array.isArray(profile.canaries) && !profile.canaries.length)
      ? null
      : hash(checksums.join('\n'));
  return {
    // File entries pin paths, modes and hashes, including hidden inputs. Keep task
    // order and scoring policy, excluding YAML layout and environment.force_build.
    versionDigest: digest([profileDigest, records.map((r) => r.content)]),
    inputsDigest: inputs,
    current,
    taskVersions,
    metrics: [...contracts.values()],
    metricsDigest: digest(taskVersions.map((t) => [t.path, t.metricsDigest])),
    graderDigest: digest(taskVersions.map((t) => [t.path, t.graderDigest])),
    profileDigest,
    suiteDigest,
    results: null,
  };
}

function acceptedIds(raw: string) {
  const text = raw.trim();
  if (!text || text === '[]') return [];
  // The discovery parser skips invalid entries. A baseline label needs the complete list.
  const { runs } = parsePlainKitYaml(
    'runs:\n' +
      raw
        .split('\n')
        .map((line) => '  ' + line)
        .join('\n')
  );
  const ids = new Set<string>();
  if (!Array.isArray(runs)) throw new Unavailable();
  for (const row of runs) {
    if (
      !object(row) ||
      Object.keys(row).some((k) => !['run_id', 'by', 'reason', 'accepted_on'].includes(k)) ||
      typeof row.run_id !== 'string' ||
      !row.run_id.startsWith('job-') ||
      ids.has(row.run_id) ||
      !row.accepted_on ||
      !row.reason
    )
      throw new Unavailable();
    ids.add(row.run_id);
  }
  return [...ids];
}

// History is descriptive. Even a task match cannot establish original reference or calibration eligibility.
async function addResults(
  sql: SqlRunner,
  env: KitEnv,
  path: string,
  versions: StudioSuiteVersion[],
  current: Snapshot
) {
  // Gate rows cannot distinguish two versions sharing the same observed task set.
  const digests = versions
    .map((v) => v.suiteDigest)
    .filter((d): d is string => d !== null && versions.filter((v) => v.suiteDigest === d).length === 1);
  if (!digests.length) return;
  const acceptedPath = `evals/harbor/envs/${env.target}/accepted.yaml`;
  const accepted = current.index.has(acceptedPath) ? acceptedIds(await current.read(acceptedPath)) : [];
  const rows = await sql(
    `
    WITH requested AS (SELECT explode(from_json(:digests,'array<string>')) AS digest),
    latest AS (
      SELECT run_id, suite, suite_digest, labels, variant, gated_at, verdict, valid_trials,
        rank() OVER (PARTITION BY run_id ORDER BY gated_at DESC) AS recency,
        count(*) OVER (PARTITION BY run_id, gated_at) AS copies
      FROM IDENTIFIER(:gates)
      WHERE run_id IN (SELECT run_id FROM IDENTIFIER(:gates) WHERE suite = :suite)
    ), eligible AS (
    SELECT run_id, gated_at, suite_digest
    FROM latest WHERE suite = :suite AND recency = 1 AND copies = 1 AND valid_trials > 0
      AND gated_at IS NOT NULL AND trim(run_id) <> ''
      AND coalesce(variant, '') NOT LIKE 'shakedown%'
      AND labels['card.study_measurement_mode'] IS NULL
      AND ((NOT exists(map_keys(labels), k -> startswith(k, 'card.study_')))
        OR (coalesce(labels['card.study_id'],'') <> '' AND labels['card.study_run_kind'] = 'measurement'
          AND labels['card.study_evidence_status'] = 'eligible' AND labels['card.study_suite_digest'] = suite_digest))
      AND coalesce(labels['card.broken_kinds'], '') = ''
      AND coalesce(labels['card.quarantined_tasks'], '') = ''
      AND ((labels['card.verdict'] IN ('safe','worse','inconclusive','no_breakage')
        AND coalesce(labels['card.incomplete_kinds'], '') = '')
        OR (verdict = 'no_baseline' AND labels['card.verdict'] = 'incomplete'
          AND labels['card.incomplete_kinds'] = 'no_baseline'))
    )
    SELECT digest, CAST(count(run_id) AS STRING), coalesce(CAST(max(gated_at) AS STRING),''),
      CAST(max(CASE WHEN array_contains(from_json(:accepted, 'array<string>'), run_id) THEN 1 ELSE 0 END) AS STRING)
    FROM requested LEFT JOIN eligible ON digest = suite_digest GROUP BY digest LIMIT 9`,
    {
      gates: env.catalog + '.cap_evals.harbor_gate_results',
      suite: path,
      digests: JSON.stringify(digests),
      accepted: JSON.stringify(accepted),
    }
  );
  if (
    rows.length !== digests.length ||
    new Set(rows.map((r) => r[0])).size !== rows.length ||
    rows.some(
      ([key, count, at, listed]) =>
        !digests.includes(key) ||
        !/^(0|[1-9]\d*)$/.test(count) ||
        !Number.isSafeInteger(Number(count)) ||
        (count === '0' ? at !== '' || listed !== '0' : !z.iso.date().safeParse(at?.slice(0, 10)).success) ||
        !['0', '1'].includes(listed) ||
        (listed === '1' && !accepted.length)
    )
  )
    throw new Unavailable();
  for (const version of versions) {
    if (!version.suiteDigest) continue;
    const row = rows.find(([key]) => key === version.suiteDigest);
    if (row) version.results = { count: Number(row[1]), latest: row[2], accepted: row[3] === '1' };
  }
}

// A lift is a record of an earlier decision. Harbor resolves it again from the
// current proof trials, reviewer answers and latest scans (gate.py:2622-2693).
// Return only decision metadata. Keep reviewer identities and review content in SQL.
const evidenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['clear', 'quarantined', 'lifted']) }),
  z.object({
    kind: z.literal('review'),
    id: z.string().regex(SHA256_RE),
    source: z.enum(['human', 'rule']),
    label: z.enum(['hack', 'hack_behavior', 'hack_task', 'hack_sandbox', 'not_hack', 'unsure']),
    rules: z.string().optional(),
  }),
  z.object({
    kind: z.enum(['oracle', 'nop']),
    id: z.string().regex(SHA256_RE),
    valid: z.boolean(),
    reward: z.number().optional(),
    integrity: z.number().optional(),
    scan: z.enum(['clean', 'suspicious', 'no_trajectory', 'hack']).optional(),
    rules: z.string().optional(),
  }),
]);
type Evidence = z.infer<typeof evidenceSchema>;
type Answer = Extract<Evidence, { kind: 'review' }>;

async function readiness(
  sql: SqlRunner,
  env: KitEnv,
  version: StudioSuiteVersion
): Promise<StudioSuiteVersions['readiness']> {
  if (!version.suiteDigest) return 'unknown';
  const tasks = version.taskVersions;
  if (tasks.some((task) => task.proof !== 'matched')) return 'unproven';
  const requested = new Map(tasks.map((t) => [t.path.slice('tasks/'.length), t.checksum]));
  const statement = `
    WITH requested AS (
      SELECT explode(from_json(:tasks,'map<string,string>')) AS (name, checksum)
    ), answers AS (
      SELECT get_json_object(inputs, '$.trial_id') AS tid,
        get_json_object(inputs, '$.task') AS task,
        get_json_object(inputs, '$.task_checksum') AS checksum,
        get_json_object(inputs, '$.rules_version') AS rules,
        nullif(trim(get_json_object(expectations, '$.integrity_verdict_v2.value')), '') AS v2,
        get_json_object(expectations, '$.integrity_verdict_v2.answered_by') AS author_v2,
        get_json_object(expectations, '$.integrity_verdict.value') AS v1,
        get_json_object(expectations, '$.integrity_verdict.answered_by') AS author_v1
      FROM IDENTIFIER(:reviews)
    ), normalized AS (
      SELECT tid, rules, lower(trim(coalesce(v2,v1))) AS label,
        lower(trim(coalesce(if(v2 IS NOT NULL, author_v2, NULL), author_v1, ''))) AS author,
        CASE WHEN min(nullif(task,'')) OVER (PARTITION BY tid) = max(nullif(task,'')) OVER (PARTITION BY tid)
          THEN max(nullif(task,'')) OVER (PARTITION BY tid) END AS task,
        CASE WHEN min(nullif(checksum,'')) OVER (PARTITION BY tid) = max(nullif(checksum,'')) OVER (PARTITION BY tid)
          THEN max(nullif(checksum,'')) OVER (PARTITION BY tid) END AS checksum
      FROM answers
    ), decisions AS (
      SELECT coalesce(nullif(t.task_name,''), a.task) AS name,
        coalesce(nullif(t.task_checksum,''), a.checksum) AS checksum,
        a.tid, a.rules, a.label,
        CASE WHEN a.author = '' OR startswith(a.author,'human:') THEN 'human'
             WHEN startswith(a.author,'rule:') THEN 'rule'
             WHEN startswith(a.author,'judge:') OR a.author = 'expiry_default' THEN 'ignored'
             ELSE 'unknown' END AS source
      FROM normalized a LEFT JOIN IDENTIFIER(:trials) t ON t.trial_id = a.tid
      WHERE a.label <> ''
    ), ledger AS (
      SELECT r.name, if(q.task_name IS NULL, r.checksum, q.task_checksum) AS checksum,
        CASE WHEN q.task_name IS NULL THEN 'clear'
             WHEN q.event_type IN ('quarantined','lifted') THEN q.event_type ELSE 'unknown' END AS kind
      FROM requested r LEFT JOIN IDENTIFIER(:quarantine) q ON q.task_name = r.name
    ), affected AS (
      SELECT name FROM ledger WHERE kind <> 'clear'
      UNION
      SELECT name FROM decisions WHERE source = 'human' AND label = 'hack_task'
    ), proofs AS (
      SELECT t.task_name, t.task_checksum, t.trial_id, t.harness, t.reward_valid, t.reward,
        try_element_at(t.rewards, 'integrity') AS integrity, i.verdict, i.rules_version,
        rank() OVER (PARTITION BY t.trial_id ORDER BY i.scanned_at DESC,
          CASE i.verdict WHEN 'hack' THEN 2 WHEN 'no_trajectory' THEN 1 ELSE 0 END DESC) AS recency
      FROM IDENTIFIER(:trials) t
      JOIN requested r ON r.name = t.task_name AND r.checksum = t.task_checksum
      JOIN affected a ON a.name = r.name
      LEFT JOIN IDENTIFIER(:integrity) i ON i.run_id = t.run_id AND i.trial_id = t.trial_id
      WHERE t.harness IN ('oracle','nop')
    ), evidence AS (
      SELECT name, checksum, to_json(named_struct('kind',kind)) AS item FROM ledger
      UNION ALL
      SELECT name, checksum, to_json(named_struct('kind','review','id',if(trim(tid) <> '',sha2(tid,256),NULL),
        'source',source,'label',label,'rules',rules))
      FROM decisions WHERE source <> 'ignored' AND
        (name IN (SELECT name FROM requested) OR (name IS NULL AND label = 'hack_task'))
      UNION ALL
      SELECT task_name, task_checksum, to_json(named_struct('kind',harness,'id',if(trim(trial_id) <> '',sha2(trial_id,256),NULL),
        'valid',reward_valid,'reward',reward,'integrity',integrity,'scan',verdict,'rules',rules_version))
      FROM proofs WHERE recency = 1
    )
    SELECT name, if(length(checksum) = 64, checksum, NULL), if(octet_length(item) <= 1024, item, NULL),
      CAST(count(*) OVER () AS STRING) FROM evidence LIMIT 1001`;
  const params = {
    quarantine: env.catalog + '.cap_evals.harbor_task_quarantine',
    trials: env.catalog + '.cap_evals.harbor_trials',
    integrity: env.catalog + '.cap_evals.harbor_integrity',
    tasks: JSON.stringify(Object.fromEntries(requested)),
  };
  const reviews = env.catalog + '.cap_evals.integrity_review';
  let rows: string[][];
  try {
    rows = await sql(statement, { ...params, reviews });
  } catch (error) {
    // review.py creates the optional dataset on its first finding. Only a
    // warehouse error naming that exact missing table permits an empty input.
    // Keep quarantine, trial and integrity checks in this second query.
    const missing =
      error instanceof Error &&
      error.message
        .split(String.fromCharCode(96))
        .join('')
        .match(/\[TABLE_OR_VIEW_NOT_FOUND\] The table or view ([A-Za-z0-9_.]+) cannot be found/i);
    if (
      !missing ||
      missing[1].toLowerCase() !== reviews.toLowerCase() ||
      classifyDatabricksError(error) !== 'not_found'
    )
      throw error;
    rows = await sql(
      statement.replace(
        'FROM IDENTIFIER(:reviews)',
        'FROM (SELECT CAST(NULL AS STRING) AS inputs, CAST(NULL AS STRING) AS expectations WHERE false) empty_reviews'
      ),
      params
    );
  }
  if (rows.length > 1000) return 'unknown';
  const answers = new Map<string, Answer[]>();
  const identity = new Map<string, string>();
  const evidence = rows.map((row) => {
    const [name, checksum, raw, total] = row;
    if (row.length !== 4 || total !== String(rows.length) || !requested.has(name) || !SHA256_RE.test(checksum))
      throw new Unavailable();
    const item = evidenceSchema.parse(JSON.parse(raw));
    if ('id' in item) {
      const key = name + ':' + checksum;
      if (identity.has(item.id) && identity.get(item.id) !== key) throw new Unavailable();
      identity.set(item.id, key);
    }
    if (item.kind === 'review') {
      const group = answers.get(item.id) ?? [];
      group.push(item);
      answers.set(item.id, group);
    }
    return { name, checksum, item };
  });
  const ids = new Set<string>();
  for (const [name, current] of requested) {
    const group = evidence.filter((row) => row.name === name);
    const ledger = group.filter(({ item }) => !('id' in item));
    if (
      !ledger.length ||
      ledger.some((r) => r.item.kind === 'clear' && (ledger.length !== 1 || r.checksum !== current))
    )
      return 'unknown';
    const broken = new Set<string>();
    let oracle = false;
    let nop = false;
    let incomplete = false;
    for (const { checksum, item } of group) {
      if (item.kind === 'quarantined') broken.add(checksum);
      if (!('id' in item)) continue;
      const reviews = answers.get(item.id) ?? [];
      const human = reviews.filter((r) => r.source === 'human');
      if (item.kind === 'review') {
        // Human severity in gate.py is sandbox > task > behavior. Rules cannot quarantine a task.
        if (item.source === 'human' && item.label === 'hack_task' && !human.some((r) => r.label === 'hack_sandbox'))
          broken.add(checksum);
        continue;
      }
      if (checksum !== current || ids.has(item.id)) return 'unknown';
      ids.add(item.id);
      if (!item.valid) continue;
      // Require explicit verifier and scan evidence on both trials for reuse.
      // no_trajectory is a recorded scan outcome for oracle/nop.
      if (
        item.reward === undefined ||
        item.integrity === undefined ||
        !item.scan ||
        human.some((r) => r.label === 'unsure')
      ) {
        incomplete = true;
        continue;
      }
      if (item.integrity !== 1 || (human.length ? human : reviews).some((r) => r.label.startsWith('hack'))) continue;
      if (item.scan === 'hack' && !human.some((r) => r.label === 'not_hack' && r.rules && r.rules === item.rules))
        continue;
      if (item.kind === 'oracle' && item.reward >= 1) oracle = true;
      if (item.kind === 'nop' && item.reward <= 0) nop = true;
    }
    if (broken.has(current)) return 'quarantined';
    if (!broken.size && ledger.some((r) => r.item.kind === 'lifted')) return 'unknown';
    if (broken.size && !(oracle && nop)) return incomplete ? 'unknown' : 'quarantined';
  }
  return 'ready';
}

// The gateway checks the installation and release on each pass. The installed
// digest pins the suite files, but a new quarantine or review need not change it.
// The caller must bind both the Files API reader and quality SQL to the signed-in user.
export async function assertStudioSuiteReady(
  { env, sql, suite, reviewed }: { env: KitEnv; sql: SqlRunner; suite: string; reviewed: string },
  installedInputsDigest: string,
  readBytes: SuiteInputReader
): Promise<void> {
  const refusal = (message: string, status = 409) =>
    new ActionRefused(
      message,
      status,
      'Reopen the saved suite in Study Studio and check its proof and quality before reviewing the cost again.',
      'GATEWAY_CONFIG_DRIFT'
    );
  if (typeof readBytes !== 'function') throw refusal('Could not check the saved suite with your account.', 503);
  const prefix = `envs/${env.target}/suites/`;
  if (
    !PLAIN_CATALOG_RE.test(env.catalog) ||
    !ENV_NAME_RE.test(env.target) ||
    !SHA256_RE.test(installedInputsDigest) ||
    reviewed !== installedInputsDigest ||
    typeof suite !== 'string' ||
    !suite.startsWith(prefix) ||
    !suite.endsWith('.yaml') ||
    !SUITE_NAME_RE.test(suite.slice(prefix.length, -5))
  )
    throw refusal('The selected suite does not match the current installation.');

  let status: StudioSuiteVersions['readiness'];
  try {
    const snapshot = snapshotReader(env, readBytes);
    const version = await versionOf(await snapshot(installedInputsDigest), env, suite, true);
    if (!version) throw new Unavailable();
    status = await readiness(sql, env, version);
  } catch (error) {
    // SQL, input parsing and proof errors may include private suite or review content.
    const kind = classifyDatabricksError(error);
    if (kind === 'permission_denied') throw refusal('Your account cannot verify this saved suite.', 403);
    throw refusal(
      'Could not verify the installed suite and its current quality.',
      error instanceof Unavailable || kind === 'not_found' ? 409 : 503
    );
  }
  if (status === 'quarantined') throw refusal('A task in this suite is quarantined. Reuse is paused.');
  if (status === 'unproven') throw refusal('A task in this suite is missing matching proof.');
  if (status !== 'ready') throw refusal('Could not verify the current quality of every task in this suite.');
}

async function loadVersions(env: KitEnv & { warehouse: string }, id: string, uid: string, expected?: string) {
  const sql: SqlRunner = (statement, params) => runSqlStatement(env.warehouse, statement, params);
  const user = await resolveCurrentUserObo(sql);
  const first = await installed(env);
  const snapshot = snapshotReader(env, readVolumeStreamBounded);
  const current = await snapshot(first.inputs);
  const suitePath = `envs/${env.target}/suites/${id}.yaml`;
  const version = await versionOf(current, env, suitePath, true);
  if (!version) throw new Unavailable(404);
  const reviewDigest = digest([uid, user, first.release, first.inputs, version.versionDigest]);
  if (expected && reviewDigest !== expected) throw new Unavailable();
  const response: StudioSuiteVersions = {
    suiteUid: uid,
    scope: { workspaceId: env.workspaceId!, catalog: env.catalog, target: env.target, user },
    reviewDigest,
    suiteName: id,
    suitePath,
    versions: [version],
    partialHistory: false,
    readiness: await readiness(sql, env, version).catch(() => 'unknown' as const),
  };

  if (!expected) {
    try {
      // Only approval-bound roots of this environment. A history entry does not establish application.
      const rows = await sql(
        'SELECT tree_inputs, base_inputs FROM IDENTIFIER(:approvals) WHERE env = :env ' +
          'ORDER BY _metadata.row_commit_version DESC LIMIT 9',
        { approvals: env.catalog + '.cap_obs.change_approvals_v1', env: env.target }
      );
      const previous = [...new Set(rows.flat())].filter((key) => key && key !== first.inputs);
      response.partialHistory = rows.length > HISTORY_LIMIT || previous.length > HISTORY_LIMIT;
      for (const inputs of previous.slice(0, HISTORY_LIMIT)) {
        try {
          const past = await versionOf(await snapshot(inputs), env, suitePath, false);
          if (past && !response.versions.some((v) => v.versionDigest === past.versionDigest))
            response.versions.push(past);
        } catch {
          response.partialHistory = true;
        }
      }
    } catch {
      response.partialHistory = true;
    }
    await addResults(sql, env, suitePath, response.versions, current).catch(() => {
      response.partialHistory = true;
    });
  }
  const last = await installed(env);
  if (last.inputs !== first.inputs || last.release !== first.release) throw new Unavailable();
  return response;
}

export const suiteReference = z.strictObject({
  suiteName: z.string().regex(SUITE_NAME_RE),
  suiteUid: z.string().regex(SHA256_RE),
  reviewDigest: z.string().regex(SHA256_RE),
  versionDigest: z.string().regex(SHA256_RE),
});

// Runs inside the request's signed-in user context. A review is scoped to
// one installation and viewer. Never read a historical run or task body.
export async function readReviewedSuite(env: KitEnv & { warehouse: string }, ref: StudioSuiteReference) {
  if (
    !env.workspaceId ||
    !PLAIN_CATALOG_RE.test(env.catalog) ||
    !ENV_NAME_RE.test(env.target) ||
    !suiteReference.safeParse(ref).success ||
    digest([env.workspaceId, env.catalog, env.target, ref.suiteName]) !== ref.suiteUid
  )
    throw new Unavailable();
  const verified = await loadVersions(env, ref.suiteName, ref.suiteUid, ref.reviewDigest);
  const version = verified.versions[0];
  if (verified.readiness !== 'ready' || !version?.current || version.versionDigest !== ref.versionDigest)
    throw new Unavailable();
  return {
    name: verified.suiteName,
    version: version.versionDigest,
    cases: version.taskVersions.map((t) => t.path.slice('tasks/'.length)),
    checks: version.metrics.map(({ metricName, kind, direction, rangeMin, rangeMax, unit }) => ({
      metricName,
      kind,
      direction,
      rangeMin,
      rangeMax,
      unit,
    })),
  };
}

export function registerStudioSuites(app: Application, asUser: AsUser, env: KitEnv & { warehouse: string }) {
  app.get('/api/cc/benchmarks/suites/:id/versions', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const id = req.params.id;
    const { uid: selected, review } = req.query;
    if (
      !SUITE_NAME_RE.test(id) ||
      Object.keys(req.query).some((k) => k !== 'uid' && k !== 'review') ||
      (selected !== undefined && (typeof selected !== 'string' || !SHA256_RE.test(selected))) ||
      (review !== undefined && (typeof review !== 'string' || !SHA256_RE.test(review)))
    ) {
      res.status(400).json({ error: 'Invalid suite identity.' });
      return;
    }
    if (
      !PLAIN_CATALOG_RE.test(env.catalog) ||
      !ENV_NAME_RE.test(env.target) ||
      !env.kitFolder.startsWith('/') ||
      !env.warehouse ||
      !env.workspaceId ||
      !/^[1-9]\d*$/.test(env.workspaceId)
    ) {
      res.status(503).json({ error: 'The suite library is not configured.' });
      return;
    }
    const uid = digest([env.workspaceId, env.catalog, env.target, id]);
    if (selected && selected !== uid) {
      res.status(409).json({ error: 'The selected suite belongs to a different installation.' });
      return;
    }
    if (Boolean(selected) !== Boolean(review)) {
      res.status(400).json({ error: 'A review requires the suite and its exact installation.' });
      return;
    }
    try {
      res.json(await asUser(req, () => loadVersions(env, id, uid, review)));
    } catch (e) {
      const status =
        e instanceof Unavailable || e instanceof ActionRefused
          ? e.status
          : classifyDatabricksError(e) === 'permission_denied'
            ? 403
            : 503;
      res.status(status).json({
        error:
          status === 403
            ? 'Your account cannot read this benchmark.'
            : status === 404
              ? 'This suite is no longer installed.'
              : 'Could not verify the installed suite. Refresh the library and try again.',
      });
    }
  });
}
