-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Recent harbor_gate_results for value suites only (suite_role = 'value', up to 10 points per suite for sparklines)
-- joined to harbor_trials latency (limited to selected run_ids). Excludes guard, diagnostic, targeted, and unlabelled suites.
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
    try_element_at(labels, 'card.launch_mode') AS launch_mode,
    try_element_at(labels, 'card.cross_time_caveat') AS card_cross_time_caveat,
    try_element_at(labels, 'card.sample_seed') AS sample_seed,
    try_element_at(labels, 'card.verdict') AS card_verdict,
    try_element_at(labels, 'card.better') AS card_better,
    try_element_at(labels, 'card.costs_more') AS card_costs_more
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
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
    card_verdict,
    card_better,
    card_costs_more
  FROM gate_runs
  WHERE suite_role = 'value'
  QUALIFY row_number() OVER (PARTITION BY suite ORDER BY gated_at DESC) <= 10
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
  g.card_verdict,
  g.card_better,
  g.card_costs_more,
  l.p50_sec,
  l.p95_sec,
  l.trial_count
FROM recent_per_suite g
LEFT JOIN trial_latency l ON l.run_id = g.run_id
ORDER BY g.gated_at DESC
