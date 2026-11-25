-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Review Queue integrity-review: its records live in the MLflow dataset table, and an answer lands in expectations. The review task
-- queues only trials with a finding other than network (the eval lane, 2026-11-25), so a record whose findings are all network stays in the
-- dataset but isn't in the queue, and isn't counted. A record whose findings can't be read is counted.
WITH records AS (
  SELECT expectations, create_time,
         coalesce(exists(from_json(get_json_object(inputs, '$.findings'), 'array<struct<rule:string>>'), f -> f.rule <> 'network'),
                  true) AS queued
  FROM IDENTIFIER(:catalog || '.cap_evals.integrity_review')
)
SELECT count_if(queued) AS items, count_if(queued AND (expectations IS NULL OR expectations IN ('', '{}'))) AS pending,
       max(CASE WHEN queued THEN create_time END) AS last_added
FROM records
