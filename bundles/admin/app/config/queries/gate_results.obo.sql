-- @param catalog STRING = austin_choi_coding_agent_sandbox
SELECT run_id, harness, model, variant, suite, trigger, verdict, reasons, mde, pass_at_1, baseline_pass_at_1, delta,
  ci_low, ci_high, tasks, stable_tasks_broken, valid_trials,
  excluded_trials, est_list_cost_per_success, gated_at,
  try_element_at(labels, 'card.verdict') AS card_verdict,
  try_element_at(labels, 'card.better') AS card_better,
  try_element_at(labels, 'card.costs_more') AS card_costs_more,
  try_element_at(labels, 'card.margin') AS card_margin,
  try_element_at(labels, 'card.broken') AS card_broken,
  try_element_at(labels, 'card.broken_kinds') AS card_broken_kinds,
  try_element_at(labels, 'card.comparison') AS card_comparison,
  try_element_at(labels, 'card.arm') AS card_arm,
  try_element_at(labels, 'measurement_group') AS measurement_group,
  try_element_at(labels, 'suite_role') AS suite_role,
  try_element_at(labels, 'launch_mode') AS launch_mode,
  try_element_at(labels, 'pre_registered_claim') AS pre_registered_claim,
  try_element_at(labels, 'planned_power') AS planned_power,
  try_element_at(labels, 'guard_catch_15pt') AS guard_catch_15pt,
  try_element_at(labels, 'sample_seed') AS sample_seed,
  try_element_at(labels, 'sample_draws') AS sample_draws,
  try_element_at(labels, 'measurement_group_roles') AS measurement_group_roles,
  try_element_at(labels, 'false_approve_rate') AS false_approve_rate,
  try_element_at(labels, 'false_block_rate') AS false_block_rate,
  try_element_at(labels, 'guard_false_alarm_rate') AS guard_false_alarm_rate,
  try_element_at(labels, 'card.tie_kind') AS card_tie_kind,
  try_element_at(labels, 'card.tie_task') AS card_tie_task,
  try_element_at(labels, 'card.tie_score') AS card_tie_score,
  try_element_at(labels, 'card.tie_n') AS card_tie_n,
  try_element_at(labels, 'card.tie_n_min') AS card_tie_n_min,
  try_element_at(labels, 'card.tie_margin_points') AS card_tie_margin_points
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
ORDER BY gated_at DESC
LIMIT 25
