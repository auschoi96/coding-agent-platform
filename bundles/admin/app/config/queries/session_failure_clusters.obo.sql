-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Aggregate-only deterministic failure clusters from cap_evals.session_review flags (zero emails, zero prompts/transcripts).
SELECT
  array_join(
    array_sort(
      filter(
        coalesce(from_json(get_json_object(inputs, '$.reasons'), 'ARRAY<STRING>'), array()),
        r -> r IS NOT NULL AND r <> '' AND r <> 'sampled'
      )
    ),
    '+'
  ) AS rule,
  coalesce(
    nullif(get_json_object(inputs, '$.harness'), ''),
    nullif(get_json_object(inputs, '$.coding_agent'), ''),
    'unknown'
  ) AS harness,
  coalesce(
    nullif(
      array_join(
        slice(
          array_sort(
            filter(
              coalesce(from_json(get_json_object(inputs, '$.signals.tools'), 'ARRAY<STRING>'), array()),
              t -> t IS NOT NULL AND t RLIKE '^[A-Za-z0-9_.:-]{1,64}$'
            )
          ),
          1,
          5
        ),
        ', '
      ),
      ''
    ),
    'none'
  ) AS tool_signature,
  count(*) AS session_count,
  max(CAST(get_json_object(inputs, '$.last_request_at') AS TIMESTAMP)) AS latest_at
FROM IDENTIFIER(:catalog || '.cap_evals.session_review')
WHERE get_json_object(inputs, '$.session_id') IS NOT NULL
  AND exists(
    coalesce(from_json(get_json_object(inputs, '$.reasons'), 'ARRAY<STRING>'), array()),
    r -> r IS NOT NULL AND r <> '' AND r <> 'sampled'
  )
GROUP BY 1, 2, 3
ORDER BY session_count DESC, latest_at DESC, rule ASC, harness ASC, tool_signature ASC
LIMIT 25
