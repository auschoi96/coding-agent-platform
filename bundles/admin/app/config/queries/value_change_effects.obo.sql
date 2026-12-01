-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Last 10 successful deploys from cap_obs.ci_runs (excluding cap-deploy-plan), strictly linked by verdict_id to
-- cap_evals.harbor_gate_results via cap_obs.change_approvals_v1, plus 7d pre/post observed human session counts.
WITH deploys AS (
  SELECT
    recorded_at,
    workflow,
    job AS target,
    conclusion,
    plan_add,
    plan_change,
    plan_delete,
    commit_sha,
    url
  FROM IDENTIFIER(:catalog || '.cap_obs.ci_runs')
  WHERE workflow <> 'cap-deploy-plan'
    AND conclusion = 'success'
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
  QUALIFY row_number() OVER (PARTITION BY change_id ORDER BY _metadata.row_commit_version DESC) = 1
),
gate_latest AS (
  SELECT
    run_id,
    suite,
    verdict,
    pass_at_1,
    baseline_pass_at_1,
    delta,
    est_list_cost_per_success,
    gated_at,
    try_element_at(labels, 'card.verdict') AS card_verdict,
    try_element_at(labels, 'card.costs_more') AS card_costs_more
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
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
  a.change_id,
  a.verdict_id,
  a.note,
  g.run_id AS gate_run_id,
  g.suite,
  g.verdict,
  g.pass_at_1,
  g.baseline_pass_at_1,
  g.delta,
  g.est_list_cost_per_success,
  g.gated_at,
  g.card_verdict,
  g.card_costs_more,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at - INTERVAL 7 DAYS AND s.started_at < d.recorded_at THEN s.client_session_id END) AS pre_sessions,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at - INTERVAL 7 DAYS AND s.started_at < d.recorded_at THEN s.requester END) AS pre_active_devs,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at AND s.started_at < d.recorded_at + INTERVAL 7 DAYS THEN s.client_session_id END) AS post_sessions,
  COUNT(DISTINCT CASE WHEN s.started_at >= d.recorded_at AND s.started_at < d.recorded_at + INTERVAL 7 DAYS THEN s.requester END) AS post_active_devs
FROM deploys d
LEFT JOIN approvals a ON a.change_id = d.target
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
  a.change_id,
  a.verdict_id,
  a.note,
  g.run_id,
  g.suite,
  g.verdict,
  g.pass_at_1,
  g.baseline_pass_at_1,
  g.delta,
  g.est_list_cost_per_success,
  g.gated_at,
  g.card_verdict,
  g.card_costs_more
ORDER BY d.recorded_at DESC
