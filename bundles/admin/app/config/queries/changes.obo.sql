-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- What changed, newest first: deploys and applies (cap_obs.ci_runs; a manual run can deploy another branch, shown with its ref) and secrets recorded at mint (cap_obs.secret_expiry).
-- Edits to the coding-agent config and to grants aren't in the audit log (gap 29); the app adds the config's update_time itself.
SELECT recorded_at AS at, 'deploy' AS kind, job AS what,
  concat(conclusion, ' at ', left(commit_sha, 7), CASE WHEN ref <> 'refs/heads/main' THEN concat(' (', ref, ')') ELSE '' END,
    coalesce(concat(': ', plan_add, ' add, ', plan_change, ' change, ', plan_delete, ' delete'), '')) AS detail,
  url
FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
WHERE event IN ('push', 'workflow_dispatch') AND workflow <> 'cap-deploy-plan'
UNION ALL
SELECT checked_at, 'secret', principal_name, concat('secret recorded, expires ', date_format(expire_time, 'yyyy-MM-dd')), CAST(NULL AS STRING)
FROM IDENTIFIER(:catalog || '.cap_obs.secret_expiry')
ORDER BY at DESC
LIMIT 50
