-- Databricks SQL. Bind workspace_id as String and both dates as Date.
-- Includes start_date and excludes end_date in the SQL session time zone.
-- Based on infra/terraform/workspace/t0/gateway_{requests,daily}.sql.tftpl.
WITH requests_in_scope AS (
  SELECT
    CAST(event_time AS DATE) AS event_date,
    service_type,
    session_metadata.coding_agent AS coding_agent,
    status_code,
    latency_ms,
    input_tokens,
    output_tokens,
    token_details.cache_read_input_tokens AS cache_read_input_tokens
  FROM system.ai_gateway.usage
  WHERE workspace_id = :workspace_id
    AND CAST(event_time AS DATE) >= :start_date
    AND CAST(event_time AS DATE) < :end_date
)
SELECT
  event_date,
  service_type,
  count(*) AS requests,
  count_if(coding_agent IS NOT NULL) AS requests_with_agent_tag,
  count_if(status_code BETWEEN 200 AND 299) AS succeeded,
  count_if(status_code = 403) AS denied,
  count_if(status_code = 429) AS throttled,
  count_if(status_code >= 500) AS server_errors,
  sum(input_tokens) AS input_tokens,
  sum(output_tokens) AS output_tokens,
  sum(cache_read_input_tokens) AS cache_read_input_tokens,
  percentile_approx(latency_ms, 0.5) FILTER (WHERE status_code BETWEEN 200 AND 299) AS p50_latency_ms,
  percentile_approx(latency_ms, 0.95) FILTER (WHERE status_code BETWEEN 200 AND 299) AS p95_latency_ms
FROM requests_in_scope
GROUP BY ALL
ORDER BY event_date, service_type
