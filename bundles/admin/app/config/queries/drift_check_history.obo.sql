-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Recent drift-check plan rows from cap-deploy (workflow = 'cap-deploy-plan'), newest first.
SELECT recorded_at, workflow, job AS target, event, conclusion, plan_add, plan_change, plan_delete, commit_sha, ref, url, run_id, run_attempt
FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
WHERE workflow = 'cap-deploy-plan'
ORDER BY recorded_at DESC
LIMIT 60
