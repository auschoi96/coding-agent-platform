-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- @param env STRING = dev
-- Last 10 successful deploys/applies from cap_obs.ci_runs (grouped per (workflow, run_id), bounded to 90 days),
-- strictly linked on ci_runs.change_id = change_approvals_v1.change_id (for :env) and verdict_id = harbor_gate_results.run_id,
-- plus 7d pre/post observed human session counts.
WITH deploys AS (
  SELECT
    max(recorded_at) AS recorded_at,
    workflow,
    run_id,
    array_join(array_sort(collect_set(job)), ', ') AS target,
    max(conclusion) AS conclusion,
    sum(plan_add) AS plan_add,
    sum(plan_change) AS plan_change,
    sum(plan_delete) AS plan_delete,
    max(commit_sha) AS commit_sha,
    max(url) AS url,
    max(change_id) AS ci_change_id
  FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
  WHERE workflow <> 'cap-deploy-plan'
    AND event <> 'pull_request'
    AND recorded_at >= current_timestamp() - INTERVAL 90 DAYS
  GROUP BY workflow, run_id
  HAVING count_if(conclusion <> 'success') = 0
  ORDER BY recorded_at DESC
  LIMIT 10
),
approvals AS (
  SELECT
    change_id,
    env,
    verdict_id,
    note
  FROM IDENTIFIER(:catalog || '.cap_obs.change_approvals_v1')
  QUALIFY row_number() OVER (PARTITION BY change_id, env ORDER BY _metadata.row_commit_version DESC) = 1
),
gate_raw AS (
  SELECT
    run_id,
    suite,
    verdict,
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
    try_element_at(labels, 'card.verdict') AS card_verdict,
    try_element_at(labels, 'card.better') AS card_better,
    try_element_at(labels, 'card.costs_more') AS card_costs_more,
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
  FROM gate_raw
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
gate_latest AS (
  SELECT
    run_id,
    suite,
    verdict,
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
    card_verdict,
    card_better,
    card_costs_more,
    pass_at_1_basis
  FROM gate_raw
  WHERE lower(coalesce(card_verdict, verdict, '')) <> 'incomplete'
    AND (
      measurement_group IS NULL
      OR trim(measurement_group) = ''
      OR measurement_group IN (SELECT measurement_group FROM complete_groups)
    )
),
human_sessions AS (
  SELECT
    client_session_id,
    requester,
    started_at
  FROM IDENTIFIER(:catalog || '.cap_obs.agent_sessions')
  WHERE requester_type = 'USER'
    AND started_at >= current_timestamp() - INTERVAL 90 DAYS
)
SELECT
  d.recorded_at,
  d.workflow,
  d.target,
  d.conclusion,
  d.plan_add,
  d.plan_change,
  d.plan_delete,
  d.commit_sha,
  d.url,
  coalesce(a.change_id, d.ci_change_id) AS change_id,
  a.verdict_id,
  a.note,
  g.run_id AS gate_run_id,
  g.suite,
  g.verdict,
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
  g.card_verdict,
  g.card_better,
  g.card_costs_more,
  g.pass_at_1_basis,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at - INTERVAL 7 DAYS AND s.started_at < d.recorded_at THEN s.client_session_id END) AS pre_sessions,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at - INTERVAL 7 DAYS AND s.started_at < d.recorded_at THEN s.requester END) AS pre_active_devs,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at AND s.started_at < d.recorded_at + INTERVAL 7 DAYS THEN s.client_session_id END) AS post_sessions,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at AND s.started_at < d.recorded_at + INTERVAL 7 DAYS THEN s.requester END) AS post_active_devs
FROM deploys d
LEFT JOIN approvals a ON d.ci_change_id = a.change_id AND a.env = :env
LEFT JOIN gate_latest g ON a.verdict_id = g.run_id
LEFT JOIN human_sessions s
  ON s.started_at >= d.recorded_at - INTERVAL 7 DAYS
 AND s.started_at < d.recorded_at + INTERVAL 7 DAYS
GROUP BY
  d.recorded_at,
  d.workflow,
  d.target,
  d.conclusion,
  d.plan_add,
  d.plan_change,
  d.plan_delete,
  d.commit_sha,
  d.url,
  coalesce(a.change_id, d.ci_change_id),
  a.verdict_id,
  a.note,
  g.run_id,
  g.suite,
  g.verdict,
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
  g.card_verdict,
  g.card_better,
  g.card_costs_more,
  g.pass_at_1_basis
ORDER BY d.recorded_at DESC
