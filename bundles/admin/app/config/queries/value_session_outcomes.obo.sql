-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Unbiased sampled session outcomes (cap_evals.session_review) joined to cap_obs.agent_session_costs.
-- Kept separate from value_change_effects so a fresh workspace without session_review degrades gracefully.
WITH reviews AS (
  SELECT
    get_json_object(inputs, '$.session_id') AS session_id,
    get_json_object(expectations, '$.session_outcome.value') AS outcome,
    from_json(get_json_object(inputs, '$.reasons'), 'ARRAY<STRING>') AS reasons
  FROM IDENTIFIER(:catalog || '.cap_evals.session_review')
  QUALIFY row_number() OVER (PARTITION BY get_json_object(inputs, '$.session_id') ORDER BY last_update_time DESC) = 1
)
SELECT
  c.started_at,
  CAST(c.started_at AS DATE) AS day,
  c.coding_agent,
  CASE
    WHEN array_contains(r.reasons, 'sampled') AND r.outcome IN ('done', 'partly_done', 'not_done')
      THEN CAST(c.est_list_cost AS DOUBLE)
  END AS sampled_cost,
  CASE
    WHEN array_contains(r.reasons, 'sampled') AND r.outcome = 'done' THEN 1
    ELSE 0
  END AS sampled_done,
  CASE
    WHEN array_contains(r.reasons, 'sampled') AND r.outcome IN ('done', 'partly_done', 'not_done') THEN 1
    ELSE 0
  END AS sampled_judged
FROM reviews r
JOIN IDENTIFIER(:catalog || '.cap_obs.agent_session_costs') c
  ON c.client_session_id = r.session_id
WHERE array_contains(r.reasons, 'sampled')
  AND r.outcome IN ('done', 'partly_done', 'not_done')
ORDER BY c.started_at DESC
