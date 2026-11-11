-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- @param probe STRING
-- The scheduled probes run in CI as cap-probe; their last successful gateway call is how Databricks sees that CI is alive.
SELECT max(CASE WHEN requester = :probe AND status_code BETWEEN 200 AND 299 THEN event_time END) AS last_probe_ok,
  max(event_time) AS last_usage_row
FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
WHERE event_date >= current_date() - 3
