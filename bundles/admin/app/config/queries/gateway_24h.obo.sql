-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Gateway requests in the last 24 hours (cap_obs.gateway_requests, about 25 minutes behind). The kit's success rate counts 2xx as
-- success and leaves 403 and 429 out (bundles/telemetry/README.md).
SELECT count(*) AS requests,
  count_if(status_code BETWEEN 200 AND 299) AS succeeded,
  count_if(status_code = 403) AS denied,
  count_if(status_code = 429) AS throttled,
  count_if(status_code >= 500) AS server_errors,
  count_if(status_code NOT BETWEEN 200 AND 299 AND status_code NOT IN (403, 429)) AS failed,
  max(event_time) AS last_request_at
FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
WHERE event_date >= current_date() - 1 AND event_time > current_timestamp() - INTERVAL 24 HOURS
