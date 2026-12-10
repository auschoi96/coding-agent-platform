-- @param catalog STRING
-- Aggregate-only per-run trial duration percentiles, efficiency, and behavior totals from cap_evals.harbor_trials
-- (zero raw prompts/transcripts/PII). Extends wall-time p50/p95 with agent, setup, and verifier medians plus
-- token, step, tool-hallucination, and failed-command aggregates for the R1 measurement-detail view.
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
  percentile_approx(agent_sec, 0.50) AS agent_p50_sec,
  percentile_approx(agent_sec, 0.95) AS agent_p95_sec,
  percentile_approx(
    CASE
      WHEN environment_setup_sec IS NOT NULL OR agent_setup_sec IS NOT NULL
        THEN coalesce(environment_setup_sec, 0.0) + coalesce(agent_setup_sec, 0.0)
      ELSE NULL
    END,
    0.50
  ) AS setup_p50_sec,
  percentile_approx(verifier_sec, 0.50) AS verifier_p50_sec,
  avg(
    CASE
      WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL
        THEN CAST(coalesce(input_tokens, 0) + coalesce(output_tokens, 0) AS DOUBLE)
      ELSE NULL
    END
  ) AS avg_total_tokens,
  avg(CAST(output_tokens AS DOUBLE)) AS avg_output_tokens,
  avg(CAST(agent_steps AS DOUBLE)) AS avg_agent_steps,
  avg(CAST(tool_calls AS DOUBLE)) AS avg_tool_calls,
  sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) AS total_tokens_sum,
  sum(coalesce(command_calls, 0)) AS command_calls_sum,
  sum(coalesce(command_failures, 0)) AS command_failures_sum,
  sum(coalesce(tool_calls, 0)) AS tool_calls_sum,
  sum(coalesce(tool_hallucinations, 0)) AS tool_hallucinations_sum,
  sum(CASE WHEN coalesce(reward, 0) >= 1 THEN 1 ELSE 0 END) AS pass_count,
  count(*) AS trial_count
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials')
WHERE reward_valid = true
  AND started_at IS NOT NULL
  AND finished_at IS NOT NULL
  AND finished_at >= started_at
GROUP BY run_id
