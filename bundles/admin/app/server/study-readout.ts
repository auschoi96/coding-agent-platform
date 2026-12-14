import {
  STUDY_CALIBRATION_TABLE,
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
SELECT g.gated_at, g.run_id, g.comparison_id, g.verdict, g.rung, g.better, g.broken_kinds,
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
       MAX(g.incomplete_kinds) AS incomplete_kinds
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
       pinning_min, pinning_max, config_min, config_max, wheelhouse_min, wheelhouse_max, pair_result, incomplete_kinds
FROM matched
ORDER BY gated_at DESC, run_id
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

function runSummary(row: readonly (string | null)[], revision: number, suiteDigest: string): StudyReadoutRun {
  const [runId, comparison, legacy, rung, better, brokenKinds, rawCost] = row;
  if (
    (row.length !== 7 && row.length !== 25 && row.length !== 27) ||
    !runId?.trim() ||
    !comparison?.trim() ||
    !legacy?.trim() ||
    !rung?.trim()
  ) {
    throw new Error('Invalid gate summary.');
  }
  // gate.py suppresses effect and cost fields for incomplete and sandbox-void runs.
  // Never reconstruct those fields from usage, or sum the gate's per-success price.
  const suppressed =
    legacy === 'incomplete' ||
    rung === 'incomplete' ||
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
          baselineRate: numberAt(9),
          delta: numberAt(10),
          low: numberAt(11),
          high: numberAt(12),
          tasks: observedTasks(row[13]),
        }
      : undefined;
  const amount = rawCost?.trim() ? Number(rawCost) : null;
  return {
    runId,
    comparison,
    ...(evidence ? { evidence } : {}),
    verdict: rung === 'safe' && better === 'true' ? 'better' : rung,
    costUsd: !suppressed && amount !== null && Number.isFinite(amount) && amount >= 0 ? amount : null,
  };
}

export async function readStudyEvidence(
  oboRunSql: SqlRunner,
  catalog: string,
  { studyId, revision, lockDigest, cardDigest, reportPair }: LockedIdentity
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
  const runs = rows.map((row) => runSummary(row, revision, suite));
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
