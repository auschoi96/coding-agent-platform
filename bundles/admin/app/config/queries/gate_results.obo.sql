-- @param catalog STRING = austin_choi_coding_agent_sandbox
WITH latest_gates AS (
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
    try_element_at(labels, 'card.tie_margin_points') AS card_tie_margin_points
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
partial_launches AS (
  SELECT action_id, params_summary
  FROM IDENTIFIER(:catalog || '.cap_obs.app_actions_v1')
  WHERE error_code = 'PARTIAL_GROUP_LAUNCH'
  QUALIFY row_number() OVER (PARTITION BY action_id ORDER BY clicked_at DESC) = 1
)
SELECT
  g.run_id, g.harness, g.model, g.variant, g.suite, g.trigger, g.verdict, g.reasons, g.mde,
  g.pass_at_1, g.baseline_pass_at_1, g.delta, g.ci_low, g.ci_high, g.tasks, g.stable_tasks_broken,
  g.valid_trials, g.excluded_trials, g.est_list_cost_per_success, g.gated_at,
  g.card_verdict, g.card_better, g.card_costs_more, g.card_margin, g.card_broken, g.card_broken_kinds,
  g.card_comparison, g.card_arm, g.card_cross_time_caveat, g.measurement_group, g.suite_role,
  g.launch_mode, g.pre_registered_claim, g.planned_power, g.guard_catch_15pt, g.sample_seed,
  g.sample_draws, g.measurement_group_roles, g.false_approve_rate, g.false_block_rate,
  g.guard_false_alarm_rate, g.card_tie_kind, g.card_tie_task, g.card_tie_score, g.card_tie_n,
  g.card_tie_n_min, g.card_tie_margin_points,
  pl.params_summary AS partial_launch_summary
FROM latest_gates g
LEFT JOIN partial_launches pl ON pl.action_id = g.measurement_group
ORDER BY g.gated_at DESC
LIMIT 25
