-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Optional approver / obs-reader lookup for partial measurement-group launch cancellations.
-- Queried separately from gate_results.obo.sql so eval_readers without SELECT on cap_obs.app_actions_v1
-- fail soft without breaking Evals.
SELECT
  action_id AS measurement_group,
  params_summary AS partial_launch_summary
FROM IDENTIFIER(:catalog || '.cap_obs.app_actions_v1')
WHERE error_code = 'PARTIAL_GROUP_LAUNCH'
QUALIFY row_number() OVER (PARTITION BY action_id ORDER BY clicked_at DESC) = 1
ORDER BY clicked_at DESC
LIMIT 100
