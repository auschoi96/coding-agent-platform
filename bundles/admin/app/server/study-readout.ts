import { z } from 'zod';
import {
  STUDY_CALIBRATION_TABLE,
  type StudyMetricTemplateSpec,
  type StudyReadoutResponse,
  type StudyReadoutRun,
  type StudyTaskObservation,
} from '../shared/study-types';
import type { SqlRunner } from './install-record';
import { studyPairSchema, type StudyPairResult } from '../shared/study-pair';
import type { StudyArmsPlan } from '../shared/study-types';

interface LockedIdentity {
  studyId: string;
  revision: number;
  lockDigest: string;
  cardDigest: string;
  reportPair?: StudyArmsPlan['report_pair'];
  baselineOnly?: boolean;
  metrics?: StudyMetricTemplateSpec[];
}

// Rank before checking eligibility. Re-gating a run can invalidate previously published evidence.
// Databricks needs a separate projection for the window count after the grouped collection.
// The usage view projects every harbor_trials row, including trials without a price.
// Check every trial of the run, so a mixed run cannot become eligible by dropping mismatches.
const RUNS_SQL = `
WITH ranked AS (
  SELECT run_id, gated_at, suite_digest, verdict, labels, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high,
         RANK() OVER (PARTITION BY run_id ORDER BY gated_at DESC) AS recency,
         COUNT(*) OVER (PARTITION BY run_id, gated_at) AS copies
  FROM IDENTIFIER(:gates)
  WHERE run_id IN (
    SELECT run_id FROM IDENTIFIER(:gates) WHERE labels['card.study_id'] = :study_id
  )
), eligible AS (
  SELECT run_id, gated_at, verdict, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high, labels['card.comparison'] AS comparison_id,
         labels['card.arm'] AS arm, labels['card.verdict'] AS rung,
         labels['card.study_pair'] AS pair_result, labels['card.incomplete_kinds'] AS incomplete_kinds,
         labels['card.better'] AS better, labels['card.broken_kinds'] AS broken_kinds
  FROM ranked
  WHERE recency = 1 AND copies = 1
    AND TRIM(run_id) <> '' AND TRIM(labels['card.comparison']) <> ''
    AND labels['card.study_evidence_status'] = 'eligible'
    AND labels['card.study_run_kind'] = 'measurement'
    AND labels['card.study_id'] = :study_id
    AND labels['card.study_revision'] = :revision
    AND labels['card.study_lock_digest'] = :lock_digest
    AND labels['card.value_card_digest'] = :card_digest
    AND labels['card.study_suite_digest'] = :suite_digest
    AND suite_digest = :suite_digest
), matched AS (
SELECT g.gated_at, MIN(COALESCE(t.started_at, t.recorded_at)) AS started, g.run_id, g.comparison_id, g.verdict, g.rung, g.better, g.broken_kinds,
       CASE WHEN COUNT(t.est_list_cost) = COUNT(*) AND MIN(t.est_list_cost) >= 0
            THEN SUM(t.est_list_cost) END AS estimated_usd,
       g.arm, g.pass_at_1, g.baseline_pass_at_1, g.delta, g.ci_low, g.ci_high,
       to_json(collect_set(CASE WHEN t.reward_valid AND t.reward IS NOT NULL AND t.task_name IS NOT NULL AND t.task_checksum IS NOT NULL
          THEN named_struct('name',t.task_name,'checksum',t.task_checksum,'metrics',array_sort(map_keys(t.rewards))) END)) AS observed,
       MIN(COALESCE(t.labels['arm_config_digest'],'')) AS runtime_min, MAX(COALESCE(t.labels['arm_config_digest'],'')) AS runtime_max,
       MIN(COALESCE(t.labels['byo_requirements_digest'],'')) AS requirements_min, MAX(COALESCE(t.labels['byo_requirements_digest'],'')) AS requirements_max,
       MIN(COALESCE(t.labels['byo_artifact_pinning'],'')) AS pinning_min, MAX(COALESCE(t.labels['byo_artifact_pinning'],'')) AS pinning_max,
       MIN(COALESCE(t.labels['byo_config_digest'],'')) AS config_min, MAX(COALESCE(t.labels['byo_config_digest'],'')) AS config_max,
       MIN(COALESCE(t.labels['byo_wheelhouse_digest'],'')) AS wheelhouse_min, MAX(COALESCE(t.labels['byo_wheelhouse_digest'],'')) AS wheelhouse_max,
       CASE WHEN MAX(i.last_hack) > g.gated_at THEN NULL ELSE MAX(g.pair_result) END AS pair_result,
       MAX(g.incomplete_kinds) AS incomplete_kinds,
       CASE WHEN MAX(i.last_hack) > g.gated_at THEN 1 ELSE 0 END AS needs_review
FROM eligible g JOIN IDENTIFIER(:usage) t ON g.run_id = t.run_id
LEFT JOIN (
  SELECT trial_id, MAX(scanned_at) AS last_hack FROM IDENTIFIER(:integrity)
  WHERE verdict = 'hack' GROUP BY trial_id
) i ON i.trial_id = t.trial_id
GROUP BY g.run_id, g.comparison_id, g.gated_at, g.verdict, g.rung, g.better, g.broken_kinds,
         g.arm, g.pass_at_1, g.baseline_pass_at_1, g.delta, g.ci_low, g.ci_high
HAVING COUNT(DISTINCT t.trial_id) = COUNT(*)
   AND MIN(CASE WHEN t.labels['comparison'] = g.comparison_id
                 AND t.labels['arm'] = g.arm
                 AND t.labels['study_run_kind'] = 'measurement'
                 AND t.labels['study_id'] = :study_id
                 AND t.labels['study_revision'] = :revision
                 AND t.labels['study_lock_digest'] = :lock_digest
                 AND t.labels['value_card_digest'] = :card_digest
                 AND t.labels['study_suite_digest'] = :suite_digest
                 AND t.suite_digest = :suite_digest
                THEN 1 ELSE 0 END) = 1
)
SELECT run_id, comparison_id, verdict, rung, better, broken_kinds, estimated_usd,
       arm, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high, observed,
       COUNT(*) OVER () AS result_count, runtime_min, runtime_max, requirements_min, requirements_max,
       pinning_min, pinning_max, config_min, config_max, wheelhouse_min, wheelhouse_max, pair_result, incomplete_kinds, started, needs_review, CAST(gated_at AS STRING) AS gate_time
FROM matched
ORDER BY started DESC, run_id
LIMIT 201`;

function observedTasks(raw: string | null): StudyTaskObservation[] {
  const parsed: unknown = JSON.parse(raw || '[]');
  if (!Array.isArray(parsed)) throw new Error('Malformed task observations.');
  const tasks = new Map<string, StudyTaskObservation>();
  for (const item of parsed as unknown[]) {
    if (
      !item ||
      typeof item !== 'object' ||
      !('name' in item) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      !('checksum' in item) ||
      typeof item.checksum !== 'string' ||
      !item.checksum.trim()
    )
      continue;
    const key = JSON.stringify([item.name, item.checksum]);
    const existing = tasks.get(key) ?? { name: item.name, checksum: item.checksum, metrics: [] };
    if ('metrics' in item && Array.isArray(item.metrics)) {
      for (const metric of item.metrics as unknown[]) {
        if (typeof metric === 'string' && metric.startsWith('metric.') && !existing.metrics.includes(metric.slice(7)))
          existing.metrics.push(metric.slice(7));
      }
    }
    tasks.set(key, existing);
  }
  return [...tasks.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function runSummary(
  row: readonly (string | null)[],
  revision: number,
  suiteDigest: string,
  baselineOnly?: boolean
): StudyReadoutRun {
  const [runId, comparison, legacy, rung, better, brokenKinds, rawCost] = row;
  if (
    (row.length !== 7 && row.length !== 25 && row.length !== 27 && row.length !== 30) ||
    !runId?.trim() ||
    !comparison?.trim() ||
    !legacy?.trim() ||
    !rung?.trim()
  ) {
    throw new Error('Invalid gate summary.');
  }
  // A valid first run retains its own score even though a comparison needs
  // history. Only accept the gate's explicit no_baseline result for current.
  if (baselineOnly && (row[7] !== 'current' || comparison !== runId))
    throw new Error('Current-only study has unexpected candidate evidence.');
  const noHistory =
    baselineOnly &&
    legacy === 'no_baseline' &&
    rung === 'incomplete' &&
    !brokenKinds &&
    row[26] === 'no_baseline' &&
    row[28] === '0';
  const suppressed =
    row[28] === '1' ||
    legacy === 'incomplete' ||
    (rung === 'incomplete' && !noHistory) ||
    rung === 'not_tested' ||
    brokenKinds?.split(',').some((kind) => kind.trim() === 'sandbox_void');
  const numberAt = (index: number) => {
    const value = row[index];
    if (!value?.trim()) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const arm = row[7];
  // A run with inconsistent pins cannot be attributed to a single version.
  if ([15, 17, 19, 21, 23].some((index) => row[index] !== row[index + 1]))
    throw new Error('Different runtime identities within one arm.');
  const runtimeDigest = row[15],
    requirementsDigest = row[17],
    pinning = row[19],
    configDigest = row[21],
    wheelhouseDigest = row[23];
  if ([runtimeDigest, requirementsDigest, configDigest, wheelhouseDigest].some((v) => v && !/^[a-f0-9]{64}$/.test(v)))
    throw new Error('Invalid runtime digest.');
  const evidence =
    arm?.trim() && !suppressed && rung !== 'broken'
      ? {
          revision,
          suiteDigest,
          arm,
          ...(configDigest ? { configDigest } : {}),
          ...(wheelhouseDigest ? { wheelhouseDigest } : {}),
          ...(runtimeDigest ? { runtimeDigest } : {}),
          ...(requirementsDigest && pinning === 'requirements_hashes' ? { requirementsDigest } : {}),
          ...(pinning && !(pinning === 'requirements_hashes' && requirementsDigest) ? { unpinned: true } : {}),
          passRate: numberAt(8),
          baselineRate: baselineOnly ? null : numberAt(9),
          delta: baselineOnly ? null : numberAt(10),
          low: baselineOnly ? null : numberAt(11),
          high: baselineOnly ? null : numberAt(12),
          tasks: observedTasks(row[13]),
        }
      : undefined;
  // The general gate can compare repeated current runs to historical runs
  // outside this study. Never pass that directional claim into a baseline readout.
  let verdict = rung === 'safe' && better === 'true' ? 'better' : rung;
  if (row[28] === '1') verdict = 'incomplete';
  else if (noHistory) verdict = 'no_baseline';
  else if (baselineOnly && rung !== 'broken') {
    verdict =
      !suppressed &&
      evidence?.passRate != null &&
      ['safe', 'better', 'worse', 'inconclusive', 'no_breakage'].includes(rung)
        ? 'measured'
        : 'incomplete';
  }
  const amount = rawCost?.trim() ? Number(rawCost) : null;
  return {
    runId,
    comparison,
    ...(evidence ? { evidence } : {}),
    verdict,
    costUsd: !suppressed && amount !== null && Number.isFinite(amount) && amount >= 0 ? amount : null,
  };
}

// Use the gate's per-run coverage, never a paired mean from an unrelated historical baseline.
const referenceCoverage = z.strictObject({
  mean: z.number(),
  eligible: z.int().positive(),
  task_ids: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1),
});

async function referenceMetrics(
  sql: SqlRunner,
  catalog: string,
  runId: string,
  gateTime: string,
  suite: string,
  metrics: StudyMetricTemplateSpec[]
): Promise<NonNullable<StudyReadoutRun['referenceMetrics']>> {
  const rows = await sql(
    `SELECT metric_name,kind,direction,range_min,range_max,unit,cand_trials,cand_tasks,
      ci_status,labels['coverage_v1'],metric_spec_sha256
    FROM IDENTIFIER(:metrics)
    WHERE run_id=:run_id AND suite_digest=:suite_digest
      AND CAST(gated_at AS STRING)=:gate_time
      AND labels['arm']='current' AND labels['comparison']=:run_id
      AND labels['study_evidence_status']='eligible'
      AND gated_at=(SELECT MAX(gated_at) FROM IDENTIFIER(:gates) WHERE run_id=:run_id)
    LIMIT 101`,
    {
      metrics: `${catalog}.cap_evals.harbor_gate_metric_results`,
      gates: `${catalog}.cap_evals.harbor_gate_results`,
      run_id: runId,
      suite_digest: suite,
      gate_time: gateTime,
    }
  );
  if (rows.length > 100) return [];
  return metrics.flatMap((spec) => {
    const matches = rows.filter((row) => row[0] === spec.name);
    if (matches.length !== 1) return [];
    const [name, kind, direction, low, high, unit, trials, tasks, status, json, digest] = matches[0];
    if (
      kind !== spec.kind ||
      direction !== spec.direction ||
      !low ||
      !high ||
      Number(low) !== spec.range[0] ||
      Number(high) !== spec.range[1] ||
      (unit || null) !== (spec.unit || null) ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      !['no_baseline', 'ok', 'single_task', 'unsupported_range', 'zero_variance_tie'].includes(status)
    )
      return [];
    let raw: unknown;
    try {
      raw = JSON.parse(json) as unknown;
    } catch {
      return [];
    }
    const coverage = referenceCoverage.safeParse(raw);
    if (!coverage.success) return [];
    const { mean, eligible, task_ids } = coverage.data;
    const observed = Number(trials);
    if (
      !Number.isSafeInteger(observed) ||
      observed < task_ids.length ||
      observed > eligible ||
      task_ids.length !== Number(tasks) ||
      new Set(task_ids).size !== task_ids.length ||
      mean < spec.range[0] ||
      mean > spec.range[1]
    )
      return [];
    return [{ name, mean, observed, eligible }];
  });
}

export async function readStudyEvidence(
  oboRunSql: SqlRunner,
  catalog: string,
  { studyId, revision, lockDigest, cardDigest, reportPair, baselineOnly, metrics }: LockedIdentity
): Promise<StudyReadoutResponse> {
  const identity = { study_id: studyId, lock_digest: lockDigest, card_digest: cardDigest };
  // Use the same latest receipt as launch. Never fall back past a failing calibration.
  const receipts = await oboRunSql(
    `SELECT suite_digest, overall_trust_status, recorded_at
     FROM IDENTIFIER(:receipts)
     WHERE study_id = :study_id AND study_lock_digest = :lock_digest AND value_card_digest = :card_digest
     ORDER BY recorded_at DESC LIMIT 2`,
    { ...identity, receipts: `${catalog}.${STUDY_CALIBRATION_TABLE}` }
  );
  const [suite, trust, recorded] = receipts[0] ?? [];
  if (
    !recorded ||
    receipts[1]?.[2] === recorded ||
    !/^[a-f0-9]{64}$/.test(suite) ||
    !['pass', 'warn'].includes(trust)
  ) {
    return {
      state: 'unavailable',
      studyId,
      reason: 'Step 8 needs a current, unambiguous passing or warning calibration receipt.',
    };
  }
  const rows = await oboRunSql(RUNS_SQL, {
    ...identity,
    revision: String(revision),
    suite_digest: suite,
    gates: `${catalog}.cap_evals.harbor_gate_results`,
    usage: `${catalog}.cap_evals.harbor_trial_usage`,
    integrity: `${catalog}.cap_evals.harbor_integrity`,
  });
  if (rows.length > 200) {
    return {
      state: 'unavailable',
      studyId,
      reason: 'More than 200 runs matched. A complete cost summary is unavailable.',
    };
  }
  if (!rows.length) return { state: 'confirmed_empty', studyId };
  if (rows.some((row) => row.length >= 25 && Number(row[14]) !== rows.length))
    throw new Error('Incomplete readout response.');
  // A gate verdict alone cannot resolve the study's individual claims.
  const runs = rows.map((row) => runSummary(row, revision, suite, baselineOnly));
  if (baselineOnly) {
    // Chronology is based on the trials, so rejudging cannot reorder the series.
    const usable = runs.filter(
      (run) =>
        (run.verdict === 'measured' || run.verdict === 'no_baseline') &&
        run.evidence?.passRate != null &&
        run.evidence.passRate >= 0 &&
        run.evidence.passRate <= 1 &&
        run.evidence.tasks.length > 0 &&
        run.evidence.runtimeDigest
    );
    const first = usable[usable.length - 1];
    if (first && rows.every((r) => r[27])) {
      if (first === runs[runs.length - 1]) first.originalReference = true;
      else first.referenceAfterExclusion = true;
      const gateTime = rows[runs.indexOf(first)][29];
      if (gateTime && metrics?.length) {
        // If optional metric evidence is inaccessible, retain the independent
        // suite score and show every unavailable metric explicitly.
        first.referenceMetrics = await referenceMetrics(
          oboRunSql,
          catalog,
          first.runId,
          gateTime,
          suite,
          metrics
        ).catch(() => []);
      }
    }
  }
  if (reportPair) {
    // Both latest gate rows must still carry the exact same evaluation. Re-gating
    // either side alone invalidates a previous pair, even if the run IDs are reused.
    for (const [i, row] of rows.entries()) {
      if (row[7] !== reportPair.candidate || !row[25]) continue;
      const refs = rows.filter((r) => r[1] === row[1] && r[7] === reportPair.reference);
      if (refs.length !== 1 || refs[0][25] !== row[25]) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(row[25]);
      } catch {
        continue;
      }
      const parsed = studyPairSchema.safeParse(raw);
      if (!parsed.success) continue;
      const p = parsed.data;
      if (
        matchesPairSide(refs[0], p.referenceRun, p.left) &&
        matchesPairSide(row, p.candidateRun, p.right) &&
        p.reference === reportPair.reference &&
        p.candidate === reportPair.candidate
      ) {
        runs[i].pair = p;
      }
    }
  }
  return { state: 'partial', studyId, runs };
}

function matchesPairSide(row: readonly (string | null)[], id: string, identity: StudyPairResult['left']) {
  // A different base harness can invalidate a comparison to current while the
  // two candidates still have a valid comparison with one another.
  const baseOnly = row[3] === 'incomplete' && row[26] === 'baseline_incomplete';
  return (
    row[0] === id &&
    id === `${row[1]}-${row[7]}` &&
    (baseOnly || (row[2] !== 'incomplete' && !['incomplete', 'not_tested', 'broken'].includes(row[3] ?? ''))) &&
    !row[5]?.trim() &&
    row[15] === identity.runtime &&
    row[17] === identity.requirements &&
    row[21] === identity.config &&
    row[23] === identity.wheelhouse &&
    (identity.requirements ? row[19] === 'requirements_hashes' : !row[19])
  );
}
