-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Upgrade-safe companion to value_change_effects.obo.sql used before cap_obs.ci_runs.change_id exists:
-- returns CAST(NULL AS STRING) for ci_change_id and all linked eval fields, plus 7d pre/post observed human session counts.
WITH deploys AS (
  SELECT
    max(recorded_at) AS recorded_at,
    workflow,
    run_id,
    array_join(array_sort(collect_set(job)), ', ') AS target,
    max(conclusion) AS conclusion,
    sum(plan_add) AS plan_add,
    sum(plan_change) AS plan_change,
    sum(plan_delete) AS plan_delete,
    max(commit_sha) AS commit_sha,
    max(url) AS url,
    CAST(NULL AS STRING) AS ci_change_id
  FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
  WHERE workflow <> 'cap-deploy-plan'
    AND event <> 'pull_request'
    AND recorded_at >= current_timestamp() - INTERVAL 90 DAYS
  GROUP BY workflow, run_id
  HAVING count_if(conclusion <> 'success') = 0
  ORDER BY recorded_at DESC
  LIMIT 10
),
human_sessions AS (
  SELECT
    client_session_id,
    requester,
    started_at
  FROM IDENTIFIER(:catalog || '.cap_obs.agent_sessions')
  WHERE requester_type = 'USER'
    AND started_at >= current_timestamp() - INTERVAL 90 DAYS
)
SELECT
  d.recorded_at,
  d.workflow,
  d.target,
  d.conclusion,
  d.plan_add,
  d.plan_change,
  d.plan_delete,
  d.commit_sha,
  d.url,
  d.ci_change_id AS change_id,
  CAST(NULL AS STRING) AS verdict_id,
  CAST(NULL AS STRING) AS note,
  CAST(NULL AS STRING) AS gate_run_id,
  CAST(NULL AS STRING) AS suite,
  CAST(NULL AS STRING) AS verdict,
  CAST(NULL AS DOUBLE) AS pass_at_1,
  CAST(NULL AS DOUBLE) AS baseline_pass_at_1,
  CAST(NULL AS DOUBLE) AS delta,
  CAST(NULL AS DOUBLE) AS ci_low,
  CAST(NULL AS DOUBLE) AS ci_high,
  CAST(NULL AS DOUBLE) AS mde,
  CAST(NULL AS DOUBLE) AS est_list_cost_per_success,
  CAST(NULL AS TIMESTAMP) AS gated_at,
  CAST(NULL AS BIGINT) AS valid_trials,
  CAST(NULL AS BIGINT) AS tasks,
  CAST(NULL AS STRING) AS suite_role,
  CAST(NULL AS STRING) AS launch_mode,
  CAST(NULL AS STRING) AS card_cross_time_caveat,
  CAST(NULL AS STRING) AS card_verdict,
  CAST(NULL AS STRING) AS card_better,
  CAST(NULL AS STRING) AS card_costs_more,
  CAST(NULL AS STRING) AS pass_at_1_basis,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at - INTERVAL 7 DAYS AND s.started_at < d.recorded_at THEN s.client_session_id END) AS pre_sessions,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at - INTERVAL 7 DAYS AND s.started_at < d.recorded_at THEN s.requester END) AS pre_active_devs,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at AND s.started_at < d.recorded_at + INTERVAL 7 DAYS THEN s.client_session_id END) AS post_sessions,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at AND s.started_at < d.recorded_at + INTERVAL 7 DAYS THEN s.requester END) AS post_active_devs
FROM deploys d
LEFT JOIN human_sessions s
  ON s.started_at >= d.recorded_at - INTERVAL 7 DAYS
 AND s.started_at < d.recorded_at + INTERVAL 7 DAYS
GROUP BY
  d.recorded_at,
  d.workflow,
  d.target,
  d.conclusion,
  d.plan_add,
  d.plan_change,
  d.plan_delete,
  d.commit_sha,
  d.url,
  d.ci_change_id
ORDER BY d.recorded_at DESC
