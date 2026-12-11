-- @param catalog STRING
-- Count of successful deploy applies per UTC day over the last 7 completed UTC days (cap_obs.ci_runs).
-- Uses the same filters as value_change_effects.obo.sql (excludes cap-deploy-plan and pull_request,
-- keeps only (workflow, run_id) groups with every row conclusion = 'success') with NO LIMIT so new
-- applies never push older day markers off the Home spend chart.
WITH deploys AS (
  SELECT
    CAST(max(recorded_at) AS DATE) AS event_date,
    workflow,
    run_id
  FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
  WHERE workflow <> 'cap-deploy-plan'
    AND event <> 'pull_request'
    AND recorded_at >= current_timestamp() - INTERVAL 14 DAYS
  GROUP BY workflow, run_id
  HAVING count_if(conclusion <> 'success') = 0
)
SELECT
  event_date,
  COUNT(*) AS change_count
FROM deploys
WHERE event_date >= current_date() - 7
  AND event_date < current_date()
GROUP BY event_date
ORDER BY event_date ASC
