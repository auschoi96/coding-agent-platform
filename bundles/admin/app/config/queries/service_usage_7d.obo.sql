-- @param catalog STRING
-- Precomputed 7-day (incl. today UTC) per-service model usage and list cost from cap_obs.service_usage_7d_rollup
-- (refreshed by bundles/telemetry's [cap] Usage rollup Job; no view reference so SQL skips deltasharing compilation).
SELECT
  service_name,
  requests,
  succeeded,
  throttled,
  denied,
  server_errors,
  worst_daily_p95_ms,
  output_tokens,
  requesters,
  CAST(list_cost AS DOUBLE) AS list_cost,
  currency_code,
  CAST(refreshed_at AS STRING) AS refreshed_at
FROM IDENTIFIER(:catalog || '.cap_obs.service_usage_7d_rollup')
ORDER BY requests DESC
