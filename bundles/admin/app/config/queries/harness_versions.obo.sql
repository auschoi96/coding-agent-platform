-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Harness versions seen at the gateway in the last 7 days. USER rows are developers; SERVICE_PRINCIPAL rows are the kit's probes and evals.
SELECT coalesce(coding_agent, 'none (API call)') AS coding_agent, coalesce(agent_version, '') AS agent_version, requester_type,
  count(DISTINCT requester) AS principals, count(*) AS requests, max(event_time) AS last_seen_at
FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
WHERE event_date >= current_date() - 7
GROUP BY ALL
ORDER BY requests DESC
LIMIT 25
