-- Atomically refresh cap_obs.service_usage_7d_rollup (last 7 days incl. today UTC) from T0 source-of-truth views.
-- Uses INSERT OVERWRITE TABLE so Terraform-owned table metadata and comments never drift.
INSERT OVERWRITE TABLE IDENTIFIER(:catalog || '.cap_obs.service_usage_7d_rollup')
WITH use AS (
  SELECT
    service_name,
    sum(requests) AS requests,
    sum(succeeded) AS succeeded,
    sum(throttled) AS throttled,
    sum(denied) AS denied,
    sum(server_errors) AS server_errors,
    CAST(max(p95_latency_ms) AS BIGINT) AS worst_daily_p95_ms,
    sum(output_tokens) AS output_tokens,
    count(DISTINCT requester) AS requesters
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_daily')
  WHERE event_date >= current_date() - 7
    AND service_type = 'MODEL_SERVICE'
  GROUP BY service_name
), cost AS (
  SELECT
    service_name,
    sum(list_cost) AS list_cost,
    max(currency_code) AS currency_code
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_cost_daily')
  WHERE usage_date >= current_date() - 7
  GROUP BY service_name
)
SELECT
  use.service_name,
  use.requests,
  use.succeeded,
  use.throttled,
  use.denied,
  use.server_errors,
  use.worst_daily_p95_ms,
  use.output_tokens,
  use.requesters,
  CAST(cost.list_cost AS DOUBLE) AS list_cost,
  cost.currency_code,
  current_timestamp() AS refreshed_at
FROM use
LEFT JOIN cost USING (service_name)
