-- @param catalog STRING
-- Per-run count of PASSING trials (reward >= 1, valid) that currently have an unresolved
-- integrity review item (pending or answered 'unsure') in cap_evals.integrity_review.
-- Strictly aggregate counts only (zero transcripts, tool calls, or PII).
-- Presence-gated on review_dataset (only integrity reviewers hold SELECT on integrity_review).
WITH recent_runs AS (
  SELECT run_id
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (ORDER BY gated_at DESC) <= 25
),
passing_trials AS (
  SELECT DISTINCT
    t.run_id AS run_id,
    t.trial_id AS trial_id
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
  INNER JOIN recent_runs r ON r.run_id = t.run_id
  WHERE coalesce(t.reward_valid, true)
    AND coalesce(t.reward, 0) >= 1
),
latest_review AS (
  SELECT
    get_json_object(inputs, '$.trial_id') AS trial_id,
    get_json_object(inputs, '$.rules_version') AS rules_version,
    NOT (expectations IS NULL OR expectations IN ('', '{}')) AS answered,
    lower(coalesce(get_json_object(expectations, '$.integrity_verdict.value'), '')) AS answer,
    coalesce(
      exists(from_json(get_json_object(inputs, '$.findings'), 'array<struct<rule:string>>'), f -> f.rule <> 'network'),
      true
    ) AS queued
  FROM IDENTIFIER(:catalog || '.cap_evals.integrity_review')
  QUALIFY row_number() OVER (
    PARTITION BY get_json_object(inputs, '$.trial_id'), get_json_object(inputs, '$.rules_version')
    ORDER BY last_update_time DESC, create_time DESC
  ) = 1
),
unresolved_trials AS (
  SELECT DISTINCT trial_id
  FROM latest_review
  WHERE queued
    AND (NOT answered OR answer = 'unsure')
)
SELECT
  p.run_id,
  count(DISTINCT p.trial_id) AS passing_pending_count
FROM passing_trials p
INNER JOIN unresolved_trials u ON u.trial_id = p.trial_id
GROUP BY p.run_id
