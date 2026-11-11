-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Review Queue integrity-review: its records live in the MLflow dataset table, and an answer lands in expectations.
SELECT count(*) AS items, count_if(expectations IS NULL OR expectations IN ('', '{}')) AS pending, max(create_time) AS last_added
FROM IDENTIFIER(:catalog || '.cap_evals.integrity_review')
