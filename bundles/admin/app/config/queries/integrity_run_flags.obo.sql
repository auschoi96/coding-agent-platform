-- @param catalog STRING
-- @param run_id STRING
-- Per-run list of integrity-review items (cap_evals.integrity_review) for a run and all of its `-*` arms.
-- Metadata only (no tool calls, commands, or outputs). Only integrity reviewers hold SELECT on this dataset.
WITH base AS (
  SELECT
    dataset_record_id,
    get_json_object(inputs, '$.run_id') AS run_id,
    get_json_object(inputs, '$.trial_id') AS trial_id,
    get_json_object(inputs, '$.task') AS task,
    get_json_object(inputs, '$.verdict') AS verdict,
    coalesce(
      array_join(
        array_distinct(
          transform(
            filter(
              from_json(get_json_object(inputs, '$.findings'), 'array<struct<rule:string,severity:string>>'),
              f -> lower(coalesce(f.severity, '')) = 'hack'
            ),
            f -> f.rule
          )
        ),
        ', '
      ),
      ''
    ) AS hack_rules,
    coalesce(
      array_join(
        array_distinct(
          transform(
            filter(
              from_json(get_json_object(inputs, '$.findings'), 'array<struct<rule:string,severity:string>>'),
              f -> lower(coalesce(f.severity, '')) = 'suspicious'
                AND lower(coalesce(f.rule, '')) <> 'network'
            ),
            f -> f.rule
          )
        ),
        ', '
      ),
      ''
    ) AS suspicious_rules,
    get_json_object(inputs, '$.rules_version') AS rules_version,
    coalesce(get_json_object(inputs, '$.queued_at'), cast(create_time AS STRING)) AS queued_at,
    NOT (expectations IS NULL OR expectations IN ('', '{}')) AS answered,
    coalesce(
      get_json_object(expectations, '$.integrity_verdict_v2.value'),
      get_json_object(expectations, '$.integrity_verdict.value')
    ) AS answer,
    try_element_at(tags, 'queue_id') AS queue_id,
    coalesce(
      exists(from_json(get_json_object(inputs, '$.findings'), 'array<struct<rule:string>>'), f -> f.rule <> 'network'),
      true
    ) AS queued,
    last_update_time,
    create_time
  FROM IDENTIFIER(:catalog || '.cap_evals.integrity_review')
  WHERE get_json_object(inputs, '$.run_id') = :run_id
     OR startswith(get_json_object(inputs, '$.run_id'), concat(:run_id, '-'))
)
SELECT
  dataset_record_id,
  run_id,
  trial_id,
  task,
  verdict,
  hack_rules,
  suspicious_rules,
  rules_version,
  queued_at,
  answered,
  answer,
  queue_id,
  cast(last_update_time AS STRING) AS last_update_time
FROM base
WHERE queued
QUALIFY row_number() OVER (
  PARTITION BY trial_id, rules_version
  ORDER BY last_update_time DESC, create_time DESC
) = 1
ORDER BY
  CASE WHEN lower(coalesce(verdict, '')) = 'hack' THEN 0 ELSE 1 END,
  answered ASC,
  run_id ASC,
  trial_id ASC
