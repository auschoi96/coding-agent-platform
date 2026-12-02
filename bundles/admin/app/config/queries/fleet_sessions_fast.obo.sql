-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Provisional 7-day agent session summary from cap_obs.gateway_requests (no trace join; expected 2 to 4 s, measured in the proof run).
-- Matches trace-session semantics: first-request session_date, per-request status_code >= 400 error count, session_date >= current_date() - 7.
WITH per_session AS (
  SELECT
    client_session_id,
    CAST(MIN(event_time) AS DATE) AS session_date,
    ANY_VALUE(requester_type) AS requester_type,
    COUNT_IF(status_code >= 400) AS model_errors
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
  WHERE event_time >= current_timestamp() - INTERVAL 30 DAYS
    AND client_session_id IS NOT NULL
    AND coding_agent IS NOT NULL
  GROUP BY client_session_id
)
SELECT
  session_date,
  requester_type,
  COUNT(*) AS sessions,
  SUM(model_errors) AS model_errors
FROM per_session
WHERE session_date >= current_date() - 7
GROUP BY session_date, requester_type
ORDER BY session_date DESC, requester_type
