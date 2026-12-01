-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Latest drift-check plan per stage from cap-deploy (workflow = 'cap-deploy-plan').
SELECT job AS stage, conclusion, plan_add, plan_change, plan_delete, event, ref, url, run_id, recorded_at
FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
WHERE workflow = 'cap-deploy-plan'
QUALIFY row_number() OVER (PARTITION BY job ORDER BY recorded_at DESC) = 1
ORDER BY stage
