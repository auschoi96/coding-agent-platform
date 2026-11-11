-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Agent sessions per day and requester type over the last 7 days (cap_obs.agent_sessions, flags only, no message text).
SELECT session_date, requester_type, count(*) AS sessions, count_if(looped) AS looped, count_if(touched_credentials) AS touched_credentials,
  sum(tool_errors) AS tool_errors, sum(model_errors) AS model_errors
FROM IDENTIFIER(:catalog || '.cap_obs.agent_sessions')
WHERE session_date >= current_date() - 7
GROUP BY ALL
ORDER BY session_date DESC, requester_type
