-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- 7d active human developers, observed gateway list cost per active developer-day (completed UTC days, priced rows only),
-- 30d skill + MCP adoption, and per-harness 7d NULL session_id reporting.
WITH human_daily AS (
  SELECT
    event_date,
    requester,
    sum(requests) AS requests,
    sum(input_tokens + output_tokens) AS tokens
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_daily')
  WHERE event_date >= current_date() - 7
    AND event_date < current_date()
    AND requester_type = 'USER'
  GROUP BY event_date, requester
),
human_cost AS (
  SELECT
    c.usage_date,
    c.requester,
    sum(CAST(c.list_cost AS DOUBLE)) AS list_cost
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_cost_daily') c
  JOIN (SELECT DISTINCT requester FROM human_daily) h
    ON h.requester = c.requester
  WHERE c.usage_date >= current_date() - 7
    AND c.usage_date < current_date()
    AND c.list_cost IS NOT NULL
  GROUP BY c.usage_date, c.requester
),
human_unpriced AS (
  SELECT
    count_if(c.list_cost IS NULL) AS unpriced_cost_rows_7d
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_cost_daily') c
  JOIN (SELECT DISTINCT requester FROM human_daily) h
    ON h.requester = c.requester
  WHERE c.usage_date >= current_date() - 7
    AND c.usage_date < current_date()
),
summary_7d AS (
  SELECT
    'summary' AS kind,
    '7d' AS component,
    count(DISTINCT d.requester) AS active_devs_7d,
    count(*) AS active_dev_days_7d,
    count(c.list_cost) AS priced_dev_days_7d,
    coalesce(max(u.unpriced_cost_rows_7d), 0) AS unpriced_cost_rows_7d,
    coalesce(sum(d.requests), 0) AS requests_7d,
    coalesce(sum(d.tokens), 0) AS tokens_7d,
    CAST(sum(c.list_cost) AS DOUBLE) AS list_cost_7d,
    CAST(sum(c.list_cost) / nullif(count(c.list_cost), 0) AS DOUBLE) AS cost_per_active_dev_day,
    CAST(0 AS BIGINT) AS sessions_30d,
    CAST(0 AS BIGINT) AS null_session_requests_7d
  FROM human_daily d
  CROSS JOIN human_unpriced u
  LEFT JOIN human_cost c
    ON c.usage_date = d.event_date
   AND c.requester = d.requester
),
sessions_30d AS (
  SELECT
    skills,
    mcp_calls
  FROM IDENTIFIER(:catalog || '.cap_obs.agent_sessions')
  WHERE session_date >= current_date() - 30
    AND requester_type = 'USER'
),
exploded_skills AS (
  SELECT explode(skills) AS skill
  FROM sessions_30d
),
skill_use AS (
  SELECT
    'component' AS kind,
    concat('skill: ', skill) AS component,
    CAST(0 AS BIGINT) AS active_devs_7d,
    CAST(0 AS BIGINT) AS active_dev_days_7d,
    CAST(0 AS BIGINT) AS priced_dev_days_7d,
    CAST(0 AS BIGINT) AS unpriced_cost_rows_7d,
    CAST(0 AS BIGINT) AS requests_7d,
    CAST(0 AS BIGINT) AS tokens_7d,
    CAST(NULL AS DOUBLE) AS list_cost_7d,
    CAST(NULL AS DOUBLE) AS cost_per_active_dev_day,
    count(*) AS sessions_30d,
    CAST(0 AS BIGINT) AS null_session_requests_7d
  FROM exploded_skills
  WHERE skill IS NOT NULL AND skill <> ''
  GROUP BY concat('skill: ', skill)
),
mcp_use AS (
  SELECT
    'component' AS kind,
    'MCP (any server)' AS component,
    CAST(0 AS BIGINT) AS active_devs_7d,
    CAST(0 AS BIGINT) AS active_dev_days_7d,
    CAST(0 AS BIGINT) AS priced_dev_days_7d,
    CAST(0 AS BIGINT) AS unpriced_cost_rows_7d,
    CAST(0 AS BIGINT) AS requests_7d,
    CAST(0 AS BIGINT) AS tokens_7d,
    CAST(NULL AS DOUBLE) AS list_cost_7d,
    CAST(NULL AS DOUBLE) AS cost_per_active_dev_day,
    count_if(mcp_calls > 0) AS sessions_30d,
    CAST(0 AS BIGINT) AS null_session_requests_7d
  FROM sessions_30d
),
total_30d AS (
  SELECT
    'total_30d' AS kind,
    'all_sessions' AS component,
    CAST(0 AS BIGINT) AS active_devs_7d,
    CAST(0 AS BIGINT) AS active_dev_days_7d,
    CAST(0 AS BIGINT) AS priced_dev_days_7d,
    CAST(0 AS BIGINT) AS unpriced_cost_rows_7d,
    CAST(0 AS BIGINT) AS requests_7d,
    CAST(0 AS BIGINT) AS tokens_7d,
    CAST(NULL AS DOUBLE) AS list_cost_7d,
    CAST(NULL AS DOUBLE) AS cost_per_active_dev_day,
    count(*) AS sessions_30d,
    CAST(0 AS BIGINT) AS null_session_requests_7d
  FROM sessions_30d
),
harness_reporting_7d AS (
  SELECT
    'harness_reporting' AS kind,
    coding_agent AS component,
    CAST(0 AS BIGINT) AS active_devs_7d,
    CAST(0 AS BIGINT) AS active_dev_days_7d,
    CAST(0 AS BIGINT) AS priced_dev_days_7d,
    CAST(0 AS BIGINT) AS unpriced_cost_rows_7d,
    count(*) AS requests_7d,
    CAST(0 AS BIGINT) AS tokens_7d,
    CAST(NULL AS DOUBLE) AS list_cost_7d,
    CAST(NULL AS DOUBLE) AS cost_per_active_dev_day,
    CAST(0 AS BIGINT) AS sessions_30d,
    count_if(client_session_id IS NULL) AS null_session_requests_7d
  FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
  WHERE event_date >= current_date() - 7
    AND requester_type = 'USER'
    AND coding_agent IS NOT NULL
  GROUP BY coding_agent
)
SELECT kind, component, active_devs_7d, active_dev_days_7d, priced_dev_days_7d, unpriced_cost_rows_7d, requests_7d, tokens_7d, list_cost_7d, cost_per_active_dev_day, sessions_30d, null_session_requests_7d FROM summary_7d
UNION ALL
SELECT kind, component, active_devs_7d, active_dev_days_7d, priced_dev_days_7d, unpriced_cost_rows_7d, requests_7d, tokens_7d, list_cost_7d, cost_per_active_dev_day, sessions_30d, null_session_requests_7d FROM skill_use
UNION ALL
SELECT kind, component, active_devs_7d, active_dev_days_7d, priced_dev_days_7d, unpriced_cost_rows_7d, requests_7d, tokens_7d, list_cost_7d, cost_per_active_dev_day, sessions_30d, null_session_requests_7d FROM mcp_use
UNION ALL
SELECT kind, component, active_devs_7d, active_dev_days_7d, priced_dev_days_7d, unpriced_cost_rows_7d, requests_7d, tokens_7d, list_cost_7d, cost_per_active_dev_day, sessions_30d, null_session_requests_7d FROM total_30d
UNION ALL
SELECT kind, component, active_devs_7d, active_dev_days_7d, priced_dev_days_7d, unpriced_cost_rows_7d, requests_7d, tokens_7d, list_cost_7d, cost_per_active_dev_day, sessions_30d, null_session_requests_7d FROM harness_reporting_7d
