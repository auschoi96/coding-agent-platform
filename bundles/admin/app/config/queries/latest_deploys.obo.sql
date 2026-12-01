-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- The last deploy or apply per target: pushes to main and manual runs (from any branch) deploy; pull_request runs only plan.
SELECT job AS target, workflow, event, ref, conclusion, plan_add, plan_change, plan_delete, commit_sha, url, recorded_at
FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
WHERE event IN ('push', 'workflow_dispatch')
  AND workflow <> 'cap-deploy-plan'
QUALIFY row_number() OVER (PARTITION BY job ORDER BY recorded_at DESC) = 1
ORDER BY target
