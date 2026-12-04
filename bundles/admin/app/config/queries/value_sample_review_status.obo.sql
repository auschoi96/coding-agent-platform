-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Aggregate labelled vs unlabelled counts across ALL drawn sessions in the latest E7 draw
-- (joining cap_evals.value_sample_draws.drawn_session_ids to cap_evals.session_review so
-- reused existing labels are counted alongside newly queued sessions; zero PII).
WITH latest_draw AS (
  SELECT drawn_session_ids
  FROM IDENTIFIER(:catalog || '.cap_evals.value_sample_draws')
  ORDER BY drawn_at DESC
  LIMIT 1
),
exploded_sessions AS (
  SELECT explode(coalesce(drawn_session_ids, array())) AS session_id
  FROM latest_draw
),
drawn_sessions AS (
  SELECT DISTINCT session_id
  FROM exploded_sessions
  WHERE session_id IS NOT NULL AND trim(session_id) <> ''
),
latest_reviews AS (
  SELECT
    get_json_object(inputs, '$.session_id') AS session_id,
    get_json_object(expectations, '$.offline_testable.value') AS offline_testable
  FROM IDENTIFIER(:catalog || '.cap_evals.session_review')
  WHERE get_json_object(inputs, '$.session_id') IS NOT NULL
  QUALIFY row_number() OVER (
    PARTITION BY get_json_object(inputs, '$.session_id')
    ORDER BY last_update_time DESC
  ) = 1
)
SELECT
  count(*) AS total_drawn,
  count_if(r.offline_testable IN ('yes', 'no', 'unsure')) AS labelled,
  count_if(r.offline_testable IS NULL OR r.offline_testable NOT IN ('yes', 'no', 'unsure')) AS unlabelled,
  count_if(r.offline_testable = 'yes') AS offline_testable_yes
FROM drawn_sessions d
LEFT JOIN latest_reviews r ON r.session_id = d.session_id
