-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- @param probe STRING
-- The scheduled probes run in CI as cap-probe; their last successful gateway call is how Databricks sees that CI is alive.
-- 30 days, so a probe that stopped (an expired secret, a revoked grant or a runner down: none of them leave usage rows) stays red
-- for a month after its last request; probe_requests counts cap-probe's requests, and only none in 30 days reads "not set up".
SELECT max(CASE WHEN requester = :probe AND status_code BETWEEN 200 AND 299 THEN event_time END) AS last_probe_ok,
  count_if(requester = :probe) AS probe_requests,
  max(event_time) AS last_usage_row
FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
WHERE event_date >= current_date() - 30
