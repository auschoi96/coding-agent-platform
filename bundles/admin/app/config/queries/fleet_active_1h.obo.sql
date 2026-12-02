-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Active developers and service principals in the last full hour of arrived gateway data (zero trace join, zero prompts).
-- Gateway usage rows arrive 20 to 25 minutes behind, so INTERVAL 85 MINUTES covers a full 60-minute window ending ~25 min ago.
SELECT
  requester,
  requester_type,
  coding_agent,
  COUNT(DISTINCT client_session_id) AS agents,
  COUNT(*) AS requests,
  COUNT_IF(client_session_id IS NULL) AS null_session_requests,
  MAX(event_time) AS last_seen_at
FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
WHERE event_time >= current_timestamp() - INTERVAL 85 MINUTES
  AND coding_agent IS NOT NULL
  AND requester IS NOT NULL
GROUP BY requester, requester_type, coding_agent
ORDER BY
  CASE WHEN requester_type = 'USER' THEN 0 ELSE 1 END,
  agents DESC,
  requests DESC
LIMIT 500
