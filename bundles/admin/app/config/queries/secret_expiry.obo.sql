-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Kit service-principal secrets, as recorded at mint time by the admin (cap_obs.secret_expiry; never holds a secret value).
SELECT principal_name, application_id, secret_id, expire_time, checked_at,
  datediff(DAY, current_timestamp(), expire_time) AS days_left,
  expire_time = max(expire_time) OVER (PARTITION BY principal_name) AS newest
FROM IDENTIFIER(:catalog || '.cap_obs.secret_expiry')
QUALIFY row_number() OVER (PARTITION BY secret_id ORDER BY checked_at DESC) = 1
ORDER BY principal_name, expire_time DESC
