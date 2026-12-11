-- @param catalog STRING
-- Active quarantined tasks from cap_evals.harbor_task_quarantine left-joined to cap_evals.harbor_trials proof status.
-- Metadata only (zero trajectories, secrets, or raw reviewer emails; no integrity_review ACL required).
WITH quarantined AS (
  SELECT
    task_name,
    task_checksum,
    recorded_at,
    source_run_id,
    answered_by
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_task_quarantine')
  WHERE event_type = 'quarantined'
    AND task_name IS NOT NULL
    AND task_checksum IS NOT NULL
  QUALIFY row_number() OVER (PARTITION BY task_name, task_checksum ORDER BY recorded_at DESC) = 1
),
lifted AS (
  SELECT
    task_name,
    replaces_checksum,
    MAX(recorded_at) AS lifted_at
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_task_quarantine')
  WHERE event_type = 'lifted'
    AND task_name IS NOT NULL
    AND replaces_checksum IS NOT NULL
  GROUP BY task_name, replaces_checksum
),
latest_proofs AS (
  SELECT
    task_name,
    task_checksum,
    MAX(CASE WHEN harness = 'oracle' AND reward >= 1.0 THEN 1 ELSE 0 END) AS oracle_passed,
    MAX(CASE WHEN harness = 'nop' AND reward <= 0.0 THEN 1 ELSE 0 END) AS nop_failed
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials')
  WHERE reward_valid = true
    AND harness IN ('oracle', 'nop')
    AND task_name IS NOT NULL
    AND task_checksum IS NOT NULL
  GROUP BY task_name, task_checksum
),
new_checksum_proofs AS (
  SELECT
    q.task_name,
    q.task_checksum,
    COUNT(*) AS proven_replacement_count
  FROM quarantined q
  INNER JOIN latest_proofs lp
    ON lp.task_name = q.task_name
   AND lp.task_checksum <> q.task_checksum
   AND lp.oracle_passed = 1
   AND lp.nop_failed = 1
  GROUP BY q.task_name, q.task_checksum
)
SELECT
  q.task_name,
  q.task_checksum,
  CAST(q.recorded_at AS STRING) AS recorded_at,
  q.source_run_id,
  q.answered_by,
  CASE
    WHEN COALESCE(ncp.proven_replacement_count, 0) > 0 THEN 'new_checksum_proven'
    ELSE 'needs_reproof'
  END AS proof_status
FROM quarantined q
LEFT JOIN lifted l
  ON l.task_name = q.task_name
 AND l.replaces_checksum = q.task_checksum
LEFT JOIN new_checksum_proofs ncp
  ON ncp.task_name = q.task_name
 AND ncp.task_checksum = q.task_checksum
WHERE l.lifted_at IS NULL
ORDER BY q.recorded_at DESC, q.task_name ASC
LIMIT 500
