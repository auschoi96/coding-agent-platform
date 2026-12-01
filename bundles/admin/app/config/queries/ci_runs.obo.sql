-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- One row per run of a kit workflow that holds cap-ci's credentials (bundles, terraform-workspace), written by its last step (excludes cap-deploy-plan drift checks).
SELECT recorded_at, workflow, job AS target, event, conclusion, plan_add, plan_change, plan_delete, commit_sha, ref, url, run_attempt
FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
WHERE workflow <> 'cap-deploy-plan'
ORDER BY recorded_at DESC
LIMIT 60
