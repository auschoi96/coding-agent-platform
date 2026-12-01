-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Recent harbor_gate_results per suite (up to 10 points for sparklines) joined to harbor_trials latency and benchmark_examples work_type tags.
WITH gate_runs AS (
  SELECT
    run_id,
    suite,
    regexp_replace(regexp_replace(suite, '^suites/', ''), '\\.ya?ml$', '') AS suite_slug,
    harness,
    model,
    variant,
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
recent_per_suite AS (
  SELECT
    run_id,
    suite,
    suite_slug,
    harness,
    model,
    variant,
    verdict,
    pass_at_1,
    baseline_pass_at_1,
    delta,
    est_list_cost_per_success,
    gated_at,
    card_verdict,
    card_costs_more
  FROM gate_runs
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
  GROUP BY run_id
),
suite_work_types AS (
  SELECT
    regexp_replace(regexp_replace(suite_goal, '^suites/', ''), '\\.ya?ml$', '') AS suite_slug,
    array_sort(collect_set(work_type)) AS work_types,
    count(*) AS example_count
  FROM IDENTIFIER(:catalog || '.cap_evals.benchmark_examples')
  WHERE active = true
    AND suite_goal IS NOT NULL
    AND work_type IS NOT NULL
    AND work_type <> ''
  GROUP BY regexp_replace(regexp_replace(suite_goal, '^suites/', ''), '\\.ya?ml$', '')
)
SELECT
  g.suite,
  g.suite_slug,
  g.run_id,
  g.harness,
  g.model,
  g.variant,
  g.verdict,
  g.pass_at_1,
  g.baseline_pass_at_1,
  g.delta,
  g.est_list_cost_per_success,
  g.gated_at,
  g.card_verdict,
  g.card_costs_more,
  l.p50_sec,
  l.p95_sec,
  l.trial_count,
  coalesce(w.work_types, array()) AS work_types,
  coalesce(w.example_count, 0) > 0 AS has_own_work
FROM recent_per_suite g
LEFT JOIN trial_latency l ON l.run_id = g.run_id
LEFT JOIN suite_work_types w ON w.suite_slug = g.suite_slug
ORDER BY g.gated_at DESC
