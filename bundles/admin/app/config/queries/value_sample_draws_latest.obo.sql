-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Latest E7 value-suite random draw plus per-suite draw count (zero PII; warns when draw_count > 1).
WITH per_suite AS (
  SELECT
    suite_name,
    count(*) AS draw_count
  FROM IDENTIFIER(:catalog || '.cap_evals.value_sample_draws')
  GROUP BY suite_name
),
latest_draw AS (
  SELECT
    draw_id,
    suite_name,
    seed,
    drawn_at,
    requested_n,
    eligible_n,
    sampled_n,
    pre_registration_digest
  FROM IDENTIFIER(:catalog || '.cap_evals.value_sample_draws')
  ORDER BY drawn_at DESC
  LIMIT 1
)
SELECT
  d.draw_id,
  d.suite_name,
  d.seed,
  d.drawn_at,
  d.requested_n,
  d.eligible_n,
  d.sampled_n,
  d.pre_registration_digest,
  p.draw_count
FROM latest_draw d
JOIN per_suite p ON p.suite_name = d.suite_name
