-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Aggregate labelled vs unlabelled counts for E7 value_sample items in cap_evals.session_review (zero PII).
WITH latest_samples AS (
  SELECT
    get_json_object(inputs, '$.session_id') AS session_id,
    get_json_object(expectations, '$.offline_testable.value') AS offline_testable
  FROM IDENTIFIER(:catalog || '.cap_evals.session_review')
  WHERE get_json_object(inputs, '$.session_id') IS NOT NULL
    AND array_contains(
      coalesce(from_json(get_json_object(inputs, '$.reasons'), 'ARRAY<STRING>'), array()),
      'value_sample'
    )
  QUALIFY row_number() OVER (
    PARTITION BY get_json_object(inputs, '$.session_id')
    ORDER BY last_update_time DESC
  ) = 1
)
SELECT
  count(*) AS total_drawn,
  count_if(offline_testable IN ('yes', 'no', 'unsure')) AS labelled,
  count_if(offline_testable IS NULL OR offline_testable NOT IN ('yes', 'no', 'unsure')) AS unlabelled,
  count_if(offline_testable = 'yes') AS offline_testable_yes
FROM latest_samples
