-- @param catalog STRING = austin_choi_coding_agent_sandbox
SELECT run_id, harness, model, variant, suite, trigger, verdict, reasons, mde, pass_at_1, baseline_pass_at_1, delta, valid_trials,
  excluded_trials, est_list_cost_per_success, gated_at
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
ORDER BY gated_at DESC
LIMIT 25
