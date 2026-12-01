-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Deterministic custom business metrics written by cap-custom-metrics or adopter scorers into cap_evals.custom_metrics.
SELECT
  metric,
  work_type,
  value,
  unit,
  scope,
  ref_id,
  scorer_name,
  recorded_at
FROM IDENTIFIER(:catalog || '.cap_evals.custom_metrics')
WHERE recorded_at >= current_timestamp() - INTERVAL 30 DAYS
ORDER BY recorded_at DESC
LIMIT 500
