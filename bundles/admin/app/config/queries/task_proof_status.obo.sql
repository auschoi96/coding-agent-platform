-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Per-(task_name, task_checksum) proof status from recorded oracle and nop runs in cap_evals.harbor_trials.
-- A task checksum is proven only when an oracle trial passed (reward >= 1.0) and a nop trial failed (reward <= 0.0).
SELECT
  task_name,
  task_checksum,
  max(CASE WHEN harness = 'oracle' AND reward >= 1.0 THEN 1 ELSE 0 END) AS oracle_passed,
  max(CASE WHEN harness = 'nop' AND reward <= 0.0 THEN 1 ELSE 0 END) AS nop_failed,
  max(CASE WHEN harness = 'oracle' THEN finished_at END) AS last_oracle_at,
  max(CASE WHEN harness = 'nop' THEN finished_at END) AS last_nop_at
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials')
WHERE reward_valid = true
  AND harness IN ('oracle', 'nop')
  AND task_name IS NOT NULL
  AND task_checksum IS NOT NULL
GROUP BY task_name, task_checksum
