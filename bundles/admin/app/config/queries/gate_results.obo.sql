-- @param catalog STRING
SELECT run_id, mlflow_run_id, harness, model, variant, suite, trigger, verdict, reasons, mde, pass_at_1, baseline_pass_at_1, delta,
  ci_low, ci_high, tasks, stable_tasks_broken, valid_trials,
  excluded_trials, est_list_cost_per_success, gated_at,
  try_element_at(labels, 'card.verdict') AS card_verdict,
  try_element_at(labels, 'card.better') AS card_better,
  try_element_at(labels, 'card.costs_more') AS card_costs_more,
  try_element_at(labels, 'card.margin') AS card_margin,
  try_element_at(labels, 'card.broken') AS card_broken,
  try_element_at(labels, 'card.broken_kinds') AS card_broken_kinds,
  try_element_at(labels, 'card.incomplete_kinds') AS card_incomplete_kinds,
  try_element_at(labels, 'card.review_provenance') AS card_review_provenance,
  try_element_at(labels, 'card.comparison') AS card_comparison,
  try_element_at(labels, 'card.arm') AS card_arm,
  try_element_at(labels, 'card.cross_time_caveat') AS card_cross_time_caveat,
  try_element_at(labels, 'card.measurement_group') AS measurement_group,
  try_element_at(labels, 'card.suite_role') AS suite_role,
  try_element_at(labels, 'card.launch_mode') AS launch_mode,
  try_element_at(labels, 'card.pre_registered_claim') AS pre_registered_claim,
  try_element_at(labels, 'card.planned_power') AS planned_power,
  try_element_at(labels, 'card.guard_catch_15pt') AS guard_catch_15pt,
  try_element_at(labels, 'card.sample_seed') AS sample_seed,
  try_element_at(labels, 'card.sample_draws') AS sample_draws,
  try_element_at(labels, 'card.measurement_group_roles') AS measurement_group_roles,
  try_element_at(labels, 'card.false_approve_rate') AS false_approve_rate,
  try_element_at(labels, 'card.false_block_rate') AS false_block_rate,
  try_element_at(labels, 'card.guard_false_alarm_rate') AS guard_false_alarm_rate,
  try_element_at(labels, 'card.tie_kind') AS card_tie_kind,
  try_element_at(labels, 'card.tie_task') AS card_tie_task,
  try_element_at(labels, 'card.tie_score') AS card_tie_score,
  try_element_at(labels, 'card.tie_n') AS card_tie_n,
  try_element_at(labels, 'card.tie_n_min') AS card_tie_n_min,
  try_element_at(labels, 'card.tie_margin_points') AS card_tie_margin_points,
  try_element_at(labels, 'card.plan_check') AS card_plan_check,
  try_element_at(labels, 'card.mcp_replay') AS card_mcp_replay,
  try_element_at(labels, 'card.fallback') AS card_fallback,
  try_element_at(labels, 'card.tested') AS card_tested,
  try_element_at(labels, 'card.informative_tasks') AS card_informative_tasks,
  try_element_at(labels, 'card.total_tokens_per_trial') AS card_total_tokens_per_trial,
  try_element_at(labels, 'card.tool_calls_per_trial') AS card_tool_calls_per_trial,
  try_element_at(labels, 'card.task_movement') AS card_task_movement,
  CASE
    WHEN work_types IS NULL OR trim(work_types) = '' OR trim(work_types) = '{}' THEN 'unweighted'
    WHEN get_json_object(work_types, '$._weighted.pass_at_1_basis') = 'unweighted' THEN 'unweighted'
    ELSE 'weighted_legacy'
  END AS pass_at_1_basis
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
ORDER BY gated_at DESC
LIMIT 25
