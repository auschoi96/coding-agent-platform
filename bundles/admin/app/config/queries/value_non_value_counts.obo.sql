-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Server-side counts of gated runs excluded from the Value page (latest row per run_id):
--   unlabelled_runs: runs missing card.suite_role ("before suite roles")
--   guard_or_diagnostic_runs: runs whose card.suite_role is guard, diagnostic, or targeted
WITH latest_runs AS (
  SELECT
    run_id,
    try_element_at(labels, 'card.suite_role') AS suite_role
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
)
SELECT
  count_if(suite_role IS NULL OR trim(suite_role) = '') AS unlabelled_runs,
  count_if(lower(trim(suite_role)) IN ('guard', 'diagnostic', 'targeted')) AS guard_or_diagnostic_runs
FROM latest_runs
