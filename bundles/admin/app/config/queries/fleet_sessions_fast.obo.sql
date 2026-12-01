-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Fast 7-day agent session summary from cap_obs.gateway_requests (no trace join; ~1-2s).
SELECT
  CAST(event_time AS DATE) AS session_date,
  requester_type,
  COUNT(DISTINCT client_session_id) AS sessions,
  COUNT(*) AS requests,
  COUNT(DISTINCT CASE WHEN status_code >= 400 THEN client_session_id END) AS model_errors,
  SUM(COALESCE(input_tokens, 0)) AS input_tokens,
  SUM(COALESCE(output_tokens, 0)) AS output_tokens
FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
WHERE event_time >= current_timestamp() - INTERVAL 7 DAYS
  AND client_session_id IS NOT NULL
  AND coding_agent IS NOT NULL
GROUP BY CAST(event_time AS DATE), requester_type
ORDER BY session_date DESC, requester_type
