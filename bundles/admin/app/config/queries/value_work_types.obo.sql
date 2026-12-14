-- @param catalog STRING
-- Return ten completed value results per suite plus the latest unfinished attempt.
-- Keep incomplete groups visible as status only. The client splits them before computing effects.
WITH gate_runs AS (
  SELECT
    run_id,
    suite,
    regexp_replace(regexp_replace(suite, '^suites/', ''), '\\.ya?ml$', '') AS suite_slug,
    suite_digest,
    harness,
    model,
    reasoning_effort,
    variant,
    verdict,
    reasons,
    pass_at_1,
    baseline_pass_at_1,
    delta,
    ci_low,
    ci_high,
    mde,
    est_list_cost_per_success,
    gated_at,
    valid_trials,
    tasks,
    try_element_at(labels, 'card.suite_role') AS suite_role,
    try_element_at(labels, 'card.measurement_group') AS measurement_group,
    try_element_at(labels, 'card.measurement_group_roles') AS measurement_group_roles,
    try_element_at(labels, 'card.launch_mode') AS launch_mode,
    try_element_at(labels, 'card.cross_time_caveat') AS card_cross_time_caveat,
    try_element_at(labels, 'card.sample_seed') AS sample_seed,
    try_element_at(labels, 'card.sample_draws') AS sample_draws,
    try_element_at(labels, 'card.planned_power') AS planned_power,
    try_element_at(labels, 'card.pre_registered_claim') AS pre_registered_claim,
    try_element_at(labels, 'card.margin') AS card_margin,
    try_element_at(labels, 'card.verdict') AS card_verdict,
    try_element_at(labels, 'card.better') AS card_better,
    try_element_at(labels, 'card.costs_more') AS card_costs_more,
    try_element_at(labels, 'card.faithfulness') AS card_faithfulness,
    try_element_at(labels, 'card.informative_tasks') AS card_informative_tasks,
    try_element_at(labels, 'card.mcp_replay') AS card_mcp_replay,
    try_element_at(labels, 'card.incomplete_kinds') AS card_incomplete_kinds,
    CASE
      WHEN work_types IS NULL OR trim(work_types) = '' OR trim(work_types) = '{}' THEN 'unweighted'
      WHEN get_json_object(work_types, '$._weighted.pass_at_1_basis') = 'unweighted' THEN 'unweighted'
      ELSE 'weighted_legacy'
    END AS pass_at_1_basis
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
complete_groups AS (
  SELECT measurement_group
  FROM gate_runs
  WHERE measurement_group IS NOT NULL AND trim(measurement_group) <> ''
  GROUP BY measurement_group
  HAVING count_if(lower(coalesce(card_verdict, verdict, '')) = 'incomplete') = 0
    AND count(DISTINCT nullif(lower(trim(measurement_group_roles)), '')) = 1
    AND count_if(nullif(lower(trim(measurement_group_roles)), '') IS NULL) = 0
    AND size(array_except(
      split(min(lower(trim(measurement_group_roles))), ','),
      collect_set(CASE WHEN lower(trim(suite_role)) = 'targeted' THEN 'diagnostic' ELSE lower(trim(suite_role)) END)
    )) = 0
),
classified AS (
  SELECT
    g.run_id,
    g.suite,
    g.suite_slug,
    g.suite_digest,
    g.harness,
    g.model,
    g.reasoning_effort,
    g.variant,
    g.verdict,
    g.reasons,
    g.pass_at_1,
    g.baseline_pass_at_1,
    g.delta,
    g.ci_low,
    g.ci_high,
    g.mde,
    g.est_list_cost_per_success,
    g.gated_at,
    g.valid_trials,
    g.tasks,
    g.suite_role,
    g.launch_mode,
    g.card_cross_time_caveat,
    g.sample_seed,
    g.sample_draws,
    g.planned_power,
    g.pre_registered_claim,
    g.card_margin,
    g.card_verdict,
    g.card_better,
    g.card_costs_more,
    g.card_faithfulness,
    g.card_informative_tasks,
    g.card_mcp_replay,
    g.card_incomplete_kinds,
    g.pass_at_1_basis,
    CASE WHEN lower(coalesce(g.card_verdict, g.verdict, '')) <> 'incomplete'
      AND lower(coalesce(g.verdict, '')) <> 'incomplete'
      AND (g.measurement_group IS NULL OR trim(g.measurement_group) = '' OR c.measurement_group IS NOT NULL)
      THEN 1 ELSE 0 END AS is_complete
  FROM gate_runs g
  LEFT JOIN complete_groups c ON c.measurement_group = g.measurement_group
),
recent_per_suite AS (
  SELECT
    run_id,
    suite,
    suite_slug,
    suite_digest,
    harness,
    model,
    reasoning_effort,
    variant,
    verdict,
    reasons,
    pass_at_1,
    baseline_pass_at_1,
    delta,
    ci_low,
    ci_high,
    mde,
    est_list_cost_per_success,
    gated_at,
    valid_trials,
    tasks,
    suite_role,
    launch_mode,
    card_cross_time_caveat,
    sample_seed,
    sample_draws,
    planned_power,
    pre_registered_claim,
    card_margin,
    CASE WHEN is_complete = 1 THEN card_verdict ELSE 'incomplete' END AS card_verdict,
    card_better,
    card_costs_more,
    card_faithfulness,
    card_informative_tasks,
    card_mcp_replay,
    card_incomplete_kinds,
    pass_at_1_basis
  FROM classified
  WHERE suite_role = 'value'
    AND lower(trim(coalesce(variant, ''))) NOT LIKE 'shakedown%'
  QUALIFY row_number() OVER (PARTITION BY suite, is_complete ORDER BY gated_at DESC, run_id DESC)
    <= CASE WHEN is_complete = 1 THEN 10 ELSE 1 END
),
trial_latency AS (
  SELECT
    run_id,
    percentile_approx(CAST(unix_timestamp(finished_at) - unix_timestamp(started_at) AS DOUBLE), 0.50) AS p50_sec,
    percentile_approx(CAST(unix_timestamp(finished_at) - unix_timestamp(started_at) AS DOUBLE), 0.95) AS p95_sec,
    count(*) AS trial_count
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials')
  WHERE reward_valid = true
    AND started_at IS NOT NULL
    AND finished_at IS NOT NULL
    AND finished_at >= started_at
    AND run_id IN (SELECT run_id FROM recent_per_suite)
  GROUP BY run_id
)
SELECT
  g.suite,
  g.suite_slug,
  g.suite_digest,
  g.run_id,
  g.harness,
  g.model,
  g.reasoning_effort,
  g.variant,
  g.verdict,
  g.reasons,
  g.pass_at_1,
  g.baseline_pass_at_1,
  g.delta,
  g.ci_low,
  g.ci_high,
  g.mde,
  g.est_list_cost_per_success,
  g.gated_at,
  g.valid_trials,
  g.tasks,
  g.suite_role,
  g.launch_mode,
  g.card_cross_time_caveat,
  g.sample_seed,
  g.sample_draws,
  g.planned_power,
  g.pre_registered_claim,
  g.card_margin,
  g.card_verdict,
  g.card_better,
  g.card_costs_more,
  g.card_faithfulness,
  g.card_informative_tasks,
  g.card_mcp_replay,
  g.card_incomplete_kinds,
  g.pass_at_1_basis,
  l.p50_sec,
  l.p95_sec,
  l.trial_count
FROM recent_per_suite g
LEFT JOIN trial_latency l ON l.run_id = g.run_id
ORDER BY g.gated_at DESC
