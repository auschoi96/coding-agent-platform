-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- 7-day request and NULL client_session_id counts per coding_agent so Fleet never shows a silent 0 when a harness omits session ids.
SELECT
  coding_agent,
  count(*) AS requests_7d,
  count_if(client_session_id IS NULL) AS null_session_requests_7d
FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
WHERE event_date >= current_date() - 7
  AND coding_agent IS NOT NULL
GROUP BY coding_agent
ORDER BY requests_7d DESC
