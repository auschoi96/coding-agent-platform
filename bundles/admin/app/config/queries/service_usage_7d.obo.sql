-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Use of each model service over the last 7 days (cap_obs.gateway_daily) and its list cost (cap_obs.gateway_cost_daily).
WITH use AS (
  SELECT service_name, sum(requests) AS requests, sum(succeeded) AS succeeded, sum(throttled) AS throttled, sum(denied) AS denied,
    sum(server_errors) AS server_errors, max(p95_latency_ms) AS worst_daily_p95_ms, sum(output_tokens) AS output_tokens,
    count(DISTINCT requester) AS requesters
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_daily')
  WHERE event_date >= current_date() - 7 AND service_type = 'MODEL_SERVICE'
  GROUP BY service_name
), cost AS (
  SELECT service_name, sum(list_cost) AS list_cost, max(currency_code) AS currency_code
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_cost_daily')
  WHERE usage_date >= current_date() - 7
  GROUP BY service_name
)
SELECT use.*, CAST(cost.list_cost AS DOUBLE) AS list_cost, cost.currency_code
FROM use LEFT JOIN cost USING (service_name)
ORDER BY requests DESC
