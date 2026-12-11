-- @param catalog STRING
-- Precomputed daily per-service requests, errors, list cost, and unpriced cost-row count over the last 7 completed UTC days
-- from cap_obs.service_usage_daily_7d_rollup (refreshed by bundles/telemetry's [cap] Usage rollup Job; no view reference).
SELECT
  event_date,
  service_name,
  requests,
  throttled,
  denied,
  server_errors,
  CAST(list_cost AS DOUBLE) AS list_cost,
  coalesce(unpriced_rows, 0) AS unpriced_rows,
  currency_code,
  CAST(refreshed_at AS STRING) AS refreshed_at
FROM IDENTIFIER(:catalog || '.cap_obs.service_usage_daily_7d_rollup')
ORDER BY event_date ASC, requests DESC
