-- @param catalog STRING
-- Aggregate-only per-metric paired 95% CIs from cap_evals.harbor_gate_metric_results (zero raw prompts/transcripts/PII).
-- INNER JOINs latest harbor_gate_results on exact (run_id, gated_at) so repaired gates never mix timestamps or surface orphan metric rows.
-- Fails closed to ci_status='suppressed' ('integrity verdict changed after gating') if any trial of the run has a later harbor_integrity verdict='hack'.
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
post_gate_hack_runs AS (
  SELECT
    t.run_id AS run_id
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
  INNER JOIN latest_gate lg ON lg.run_id = t.run_id
  INNER JOIN latest_integrity li ON li.trial_id = t.trial_id
  WHERE li.verdict = 'hack'
    AND li.scanned_at > lg.gated_at
  GROUP BY t.run_id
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
  CASE WHEN pgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.arm_mean END AS arm_mean,
  CASE WHEN pgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.baseline_mean END AS baseline_mean,
  CASE WHEN pgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.delta END AS delta,
  CASE WHEN pgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.ci_low END AS ci_low,
  CASE WHEN pgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.ci_high END AS ci_high,
  CASE WHEN pgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.se END AS se,
  CASE WHEN pgh.run_id IS NOT NULL THEN CAST(NULL AS DOUBLE) ELSE m.mde END AS mde,
  m.n_tasks,
  m.cand_tasks,
  m.cand_trials,
  m.baseline_trials,
  m.k_min,
  CASE WHEN pgh.run_id IS NOT NULL THEN 'suppressed' ELSE m.ci_status END AS ci_status,
  CASE WHEN pgh.run_id IS NOT NULL THEN 'integrity verdict changed after gating' ELSE m.reason END AS reason,
  try_element_at(m.labels, 'arm') AS arm,
  try_element_at(m.labels, 'comparison') AS comparison,
  (pgh.run_id IS NOT NULL) AS post_gate_hack
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_metric_results') m
INNER JOIN latest_gate lg
  ON lg.run_id = m.run_id
 AND lg.gated_at = m.gated_at
LEFT JOIN post_gate_hack_runs pgh
  ON pgh.run_id = m.run_id
ORDER BY m.gated_at DESC, m.run_id, m.metric_name
LIMIT 1000
