-- Atomically refresh cap_obs.service_usage_daily_7d_rollup (last 7 completed UTC days) from T0 source-of-truth views.
-- Uses INSERT OVERWRITE TABLE so Terraform-owned table metadata and comments never drift.
INSERT OVERWRITE TABLE IDENTIFIER(:catalog || '.cap_obs.service_usage_daily_7d_rollup')
WITH use AS (
  SELECT
    event_date,
    service_name,
    sum(requests) AS requests,
    sum(throttled) AS throttled,
    sum(denied) AS denied,
    sum(server_errors) AS server_errors
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_daily')
  WHERE event_date >= current_date() - 7
    AND event_date < current_date()
    AND service_type = 'MODEL_SERVICE'
  GROUP BY event_date, service_name
), cost AS (
  SELECT
    usage_date AS event_date,
    service_name,
    sum(CAST(list_cost AS DOUBLE)) AS list_cost,
    count_if(list_cost IS NULL) AS unpriced_rows,
    max(currency_code) AS currency_code
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_cost_daily')
  WHERE usage_date >= current_date() - 7
    AND usage_date < current_date()
  GROUP BY usage_date, service_name
)
SELECT
  use.event_date,
  use.service_name,
  use.requests,
  use.throttled,
  use.denied,
  use.server_errors,
  CAST(cost.list_cost AS DOUBLE) AS list_cost,
  coalesce(cost.unpriced_rows, 0) AS unpriced_rows,
  cost.currency_code,
  current_timestamp() AS refreshed_at
FROM use
LEFT JOIN cost USING (event_date, service_name)
