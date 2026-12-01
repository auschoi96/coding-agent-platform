-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Aggregate-only per-run trial duration percentiles from cap_evals.harbor_trials (zero raw prompts/transcripts/PII).
SELECT
  run_id,
  percentile_approx(
    CAST(unix_timestamp(finished_at) - unix_timestamp(started_at) AS DOUBLE),
    0.50
  ) AS p50_sec,
  percentile_approx(
    CAST(unix_timestamp(finished_at) - unix_timestamp(started_at) AS DOUBLE),
    0.95
  ) AS p95_sec,
  count(*) AS trial_count
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials')
WHERE reward_valid = true
  AND started_at IS NOT NULL
  AND finished_at IS NOT NULL
  AND finished_at >= started_at
GROUP BY run_id
