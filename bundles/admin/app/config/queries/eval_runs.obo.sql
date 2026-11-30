-- The kit's Job runs (names start with cap-) in the last 7 days, from the Lakeflow system tables, which trail the Jobs API by minutes.
-- The timeline splits a run into time slices; a run with no result yet is still going (or its last slice hasn't landed).
WITH jobs AS (
  SELECT job_id, name
  FROM system.lakeflow.jobs
  WHERE workspace_id = :workspaceId
    AND name LIKE 'cap-%'
  QUALIFY row_number() OVER (PARTITION BY job_id ORDER BY change_time DESC) = 1
)
SELECT j.name AS job_name, t.job_id, t.run_id,
  min(t.period_start_time) AS started_at,
  max(t.period_end_time) AS last_seen_at,
  max_by(t.result_state, t.period_end_time) AS result_state,
  max_by(t.trigger_type, t.period_end_time) AS trigger_type,
  -- A repaired run has a result per attempt; the first one ends the first attempt.
  count(t.result_state) AS results,
  min_by(t.result_state, CASE WHEN t.result_state IS NOT NULL THEN t.period_end_time END) AS first_result_state,
  min(CASE WHEN t.result_state IS NOT NULL THEN t.period_end_time END) AS first_ended_at
FROM system.lakeflow.job_run_timeline t
JOIN jobs j USING (job_id)
WHERE t.workspace_id = :workspaceId
  AND t.run_type = 'JOB_RUN'
  AND t.period_start_time > current_timestamp() - INTERVAL 7 DAYS
GROUP BY j.name, t.job_id, t.run_id
ORDER BY started_at DESC
LIMIT 50
