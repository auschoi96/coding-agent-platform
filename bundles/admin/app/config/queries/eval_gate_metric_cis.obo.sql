-- @param catalog STRING
-- Aggregate-only per-metric paired 95% CIs from cap_evals.harbor_gate_metric_results (zero raw prompts/transcripts/PII).
-- INNER JOINs latest harbor_gate_results on exact (run_id, gated_at) so repaired gates never mix timestamps or surface orphan metric rows.
-- Fails closed to ci_status='suppressed' if any trial of the candidate run OR any run in m.baseline_run_ids has a later harbor_integrity verdict='hack'.
WITH latest_gate AS (
  SELECT
    run_id,
    gated_at
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
latest_integrity AS (
  SELECT
    trial_id,
    verdict,
    scanned_at
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scanned_at DESC) = 1
),
latest_run_hack AS (
  SELECT
    t.run_id AS run_id,
    MAX(li.scanned_at) AS latest_hack_at
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
  INNER JOIN latest_integrity li ON li.trial_id = t.trial_id
  WHERE li.verdict = 'hack'
  GROUP BY t.run_id
),
post_gate_hack_runs AS (
  SELECT
    lg.run_id AS run_id
  FROM latest_gate lg
  INNER JOIN latest_run_hack lrh ON lrh.run_id = lg.run_id
  WHERE lrh.latest_hack_at > lg.gated_at
  GROUP BY lg.run_id
),
baseline_post_gate_hack_rows AS (
  SELECT
    m.run_id AS run_id,
    m.gated_at AS gated_at,
    m.metric_name AS metric_name
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_metric_results') m
  INNER JOIN latest_gate lg
    ON lg.run_id = m.run_id
   AND lg.gated_at = m.gated_at
  INNER JOIN latest_run_hack brh
    ON ARRAY_CONTAINS(COALESCE(m.baseline_run_ids, ARRAY()), brh.run_id)
  WHERE brh.latest_hack_at > lg.gated_at
  GROUP BY m.run_id, m.gated_at, m.metric_name
)
SELECT
  m.run_id,
  CAST(m.gated_at AS STRING) AS gated_at,
  m.metric_name,
  m.kind,
  m.direction,
  m.range_min,
  m.range_max,
  m.unit,
  m.metric_spec_sha256,
  m.suite_digest,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.arm_mean END AS arm_mean,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.baseline_mean END AS baseline_mean,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.delta END AS delta,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.ci_low END AS ci_low,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.ci_high END AS ci_high,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.se END AS se,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.mde END AS mde,
  m.n_tasks,
  m.cand_tasks,
  m.cand_trials,
  m.baseline_trials,
  m.k_min,
  CASE
    WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL THEN 'suppressed'
    ELSE m.ci_status
  END AS ci_status,
  CASE
    WHEN pgh.run_id IS NOT NULL THEN 'integrity verdict changed after gating'
    WHEN bpgh.run_id IS NOT NULL THEN 'integrity verdict of a baseline run changed after gating'
    ELSE m.reason
  END AS reason,
  try_element_at(m.labels, 'arm') AS arm,
  try_element_at(m.labels, 'comparison') AS comparison,
  try_element_at(m.labels, 'hack_exclusion_note') AS hack_exclusion_note,
  CASE WHEN pgh.run_id IS NOT NULL OR bpgh.run_id IS NOT NULL OR m.ci_status = 'suppressed'
       THEN CAST(NULL AS STRING) ELSE try_element_at(m.labels, 'coverage_v1') END AS coverage_json,
  (pgh.run_id IS NOT NULL) AS post_gate_hack,
  (bpgh.run_id IS NOT NULL) AS baseline_post_gate_hack
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_metric_results') m
INNER JOIN latest_gate lg
  ON lg.run_id = m.run_id
 AND lg.gated_at = m.gated_at
LEFT JOIN post_gate_hack_runs pgh
  ON pgh.run_id = m.run_id
LEFT JOIN baseline_post_gate_hack_rows bpgh
  ON bpgh.run_id = m.run_id
 AND bpgh.gated_at = m.gated_at
 AND bpgh.metric_name = m.metric_name
ORDER BY m.gated_at DESC, m.run_id, m.metric_name
LIMIT 1000
