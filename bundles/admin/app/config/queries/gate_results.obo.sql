-- @param catalog STRING = austin_choi_coding_agent_sandbox
SELECT run_id, harness, model, variant, suite, trigger, verdict, reasons, mde, pass_at_1, baseline_pass_at_1, delta, valid_trials,
  excluded_trials, est_list_cost_per_success, gated_at,
  try_element_at(labels, 'card.verdict') AS card_verdict,
  try_element_at(labels, 'card.better') AS card_better,
  try_element_at(labels, 'card.costs_more') AS card_costs_more,
  try_element_at(labels, 'card.margin') AS card_margin,
  try_element_at(labels, 'card.comparison') AS card_comparison,
  try_element_at(labels, 'card.arm') AS card_arm
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
ORDER BY gated_at DESC
LIMIT 25
