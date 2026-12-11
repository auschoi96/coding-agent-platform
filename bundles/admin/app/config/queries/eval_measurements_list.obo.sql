-- @param catalog STRING
-- @param harness STRING
-- @param suite STRING
-- @param model STRING
-- @param skill STRING
-- @param verdict STRING
-- @param search STRING
-- @param tab STRING
-- @param page_size INT = 25
-- @param page_offset INT = 0
-- Measurement-grouped, server-side paginated (default 25 measurements/page) and filtered gate results
-- (replaces the 25-run cap on gate_results.obo.sql; zero prompts/transcripts/PII; zero integrity_review ACL).
WITH latest_gate AS (
  SELECT
    run_id,
    mlflow_run_id,
    harness,
    model,
    variant,
    suite,
    trigger,
    verdict,
    reasons,
    mde,
    pass_at_1,
    baseline_pass_at_1,
    delta,
    ci_low,
    ci_high,
    tasks,
    stable_tasks_broken,
    valid_trials,
    excluded_trials,
    est_list_cost_per_success,
    gated_at,
    try_element_at(labels, 'card.verdict') AS card_verdict,
    try_element_at(labels, 'card.better') AS card_better,
    try_element_at(labels, 'card.costs_more') AS card_costs_more,
    try_element_at(labels, 'card.margin') AS card_margin,
    try_element_at(labels, 'card.broken') AS card_broken,
    try_element_at(labels, 'card.broken_kinds') AS card_broken_kinds,
    try_element_at(labels, 'card.incomplete_kinds') AS card_incomplete_kinds,
    try_element_at(labels, 'card.hack_class') AS card_hack_class,
    try_element_at(labels, 'card.behavior_hack_count') AS card_behavior_hack_count,
    try_element_at(labels, 'card.quarantined_tasks') AS card_quarantined_tasks,
    try_element_at(labels, 'card.quarantined_task_count') AS card_quarantined_task_count,
    try_element_at(labels, 'card.review_provenance') AS card_review_provenance,
    try_element_at(labels, 'card.comparison') AS card_comparison,
    try_element_at(labels, 'card.arm') AS card_arm,
    try_element_at(labels, 'card.cross_time_caveat') AS card_cross_time_caveat,
    try_element_at(labels, 'card.measurement_group') AS measurement_group,
    try_element_at(labels, 'card.suite_role') AS suite_role,
    try_element_at(labels, 'card.launch_mode') AS card_launch_mode,
    try_element_at(labels, 'card.pre_registered_claim') AS pre_registered_claim,
    try_element_at(labels, 'card.mcp_replay') AS card_mcp_replay,
    try_element_at(labels, 'card.fallback') AS card_fallback,
    try_element_at(labels, 'card.tested') AS card_tested,
    try_element_at(labels, 'card.informative_tasks') AS card_informative_tasks,
    try_element_at(labels, 'card.task_movement') AS card_task_movement,
    try_element_at(labels, 'card.cost_basis') AS card_cost_basis,
    try_element_at(labels, 'card.cost_priced') AS card_cost_priced,
    try_element_at(labels, 'card.cost_left_out') AS card_cost_left_out,
    try_element_at(labels, 'card.cost_left_out_reason') AS card_cost_left_out_reason,
    try_element_at(labels, 'card.price_list_version') AS card_price_list_version,
    COALESCE(NULLIF(TRIM(try_element_at(labels, 'card.comparison')), ''), run_id) AS measurement_id,
    CASE
      WHEN work_types IS NULL OR trim(work_types) = '' OR trim(work_types) = '{}' THEN 'unweighted'
      WHEN get_json_object(work_types, '$._weighted.pass_at_1_basis') = 'unweighted' THEN 'unweighted'
      ELSE 'weighted_legacy'
    END AS pass_at_1_basis
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
trial_meta AS (
  SELECT
    run_id,
    MAX(NULLIF(TRIM(suite_digest), '')) AS suite_digest,
    MIN(COALESCE(started_at, recorded_at)) AS run_started_at,
    COALESCE(
      MAX(array_sort(COALESCE(skills, CAST(ARRAY() AS ARRAY<STRING>)))),
      CAST(ARRAY() AS ARRAY<STRING>)
    ) AS skills
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials')
  GROUP BY run_id
),
arms AS (
  SELECT
    g.run_id,
    g.mlflow_run_id,
    g.harness,
    g.model,
    g.variant,
    g.suite,
    g.trigger,
    g.verdict,
    g.reasons,
    g.mde,
    g.pass_at_1,
    g.baseline_pass_at_1,
    g.delta,
    g.ci_low,
    g.ci_high,
    g.tasks,
    g.stable_tasks_broken,
    g.valid_trials,
    g.excluded_trials,
    g.est_list_cost_per_success,
    g.gated_at,
    g.card_verdict,
    g.card_better,
    g.card_costs_more,
    g.card_margin,
    g.card_broken,
    g.card_broken_kinds,
    g.card_incomplete_kinds,
    g.card_hack_class,
    g.card_behavior_hack_count,
    g.card_quarantined_tasks,
    g.card_quarantined_task_count,
    g.card_review_provenance,
    g.card_comparison,
    g.card_arm,
    g.card_cross_time_caveat,
    g.measurement_group,
    g.suite_role,
    g.card_launch_mode,
    g.pre_registered_claim,
    g.card_mcp_replay,
    g.card_fallback,
    g.card_tested,
    g.card_informative_tasks,
    g.card_task_movement,
    g.card_cost_basis,
    g.card_cost_priced,
    g.card_cost_left_out,
    g.card_cost_left_out_reason,
    g.card_price_list_version,
    g.measurement_id,
    g.pass_at_1_basis,
    tm.suite_digest,
    tm.run_started_at,
    COALESCE(tm.skills, CAST(ARRAY() AS ARRAY<STRING>)) AS skills,
    (
      LOWER(COALESCE(g.card_arm, '')) = 'current'
      OR (
        g.run_id = g.measurement_id
        AND LOWER(COALESCE(g.verdict, '')) = 'no_baseline'
      )
    ) AS is_reference,
    LOWER(COALESCE(g.card_broken_kinds, '')) LIKE '%sandbox_void%' AS is_sandbox_void,
    -- MF-2: check verdict = 'no_baseline' BEFORE card_verdict = 'incomplete' (gate.py emits card.verdict='incomplete' on clean no_baseline runs).
    CASE
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'broken' THEN 'broken'
      WHEN LOWER(COALESCE(g.verdict, '')) = 'no_baseline' THEN 'no_baseline'
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'incomplete' THEN 'incomplete'
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'worse' THEN 'worse'
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'safe' AND LOWER(COALESCE(g.card_better, '')) = 'true' THEN 'better'
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'safe' THEN 'safe'
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'no_breakage' THEN 'no_breakage'
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'inconclusive' THEN 'inconclusive'
      WHEN LOWER(COALESCE(g.card_verdict, '')) = 'no_baseline' THEN 'no_baseline'
      WHEN LOWER(COALESCE(g.verdict, '')) = 'improvement' THEN 'better'
      WHEN LOWER(COALESCE(g.verdict, '')) = 'regression' THEN 'worse'
      WHEN LOWER(COALESCE(g.verdict, '')) = 'incomplete' THEN 'incomplete'
      ELSE 'inconclusive'
    END AS normalized_verdict
  FROM latest_gate g
  LEFT JOIN trial_meta tm ON tm.run_id = g.run_id
),
arms_with_counts AS (
  SELECT
    a.measurement_id,
    a.run_id,
    a.gated_at,
    a.run_started_at,
    a.suite_digest,
    a.is_reference,
    a.is_sandbox_void,
    a.card_incomplete_kinds,
    a.harness,
    a.suite,
    a.model,
    a.variant,
    a.skills,
    a.normalized_verdict,
    COUNT(*) OVER (PARTITION BY a.measurement_id) AS arm_count_hint
  FROM arms a
),
measurement_rollups AS (
  SELECT
    measurement_id,
    MAX(gated_at) AS latest_gated_at,
    MIN(COALESCE(run_started_at, gated_at)) AS measurement_started_at,
    MAX(suite_digest) AS suite_digest,
    COUNT(*) AS arm_count,
    SUM(CASE WHEN is_reference = false THEN 1 ELSE 0 END) AS candidate_count,
    -- S3: needs_you covers review-waiting kinds on ALL arms (incl. current reference arms) plus judge_flagged_integrity_review.
    MAX(
      CASE
        WHEN LOWER(COALESCE(card_incomplete_kinds, '')) LIKE '%awaiting_integrity_review%'
          OR LOWER(COALESCE(card_incomplete_kinds, '')) LIKE '%expired_integrity_review%'
          OR LOWER(COALESCE(card_incomplete_kinds, '')) LIKE '%integrity_review_pending%'
          OR LOWER(COALESCE(card_incomplete_kinds, '')) LIKE '%judge_flagged_integrity_review%'
          OR (
            (is_reference = false OR arm_count_hint = 1)
            AND LOWER(COALESCE(card_incomplete_kinds, '')) LIKE '%baseline_incomplete%'
          )
        THEN 1
        ELSE 0
      END
    ) = 1 AS needs_you,
    MAX(CASE WHEN is_sandbox_void THEN 1 ELSE 0 END) = 1 AS measurement_sandbox_void,
    collect_set(LOWER(COALESCE(harness, ''))) AS meas_harnesses,
    collect_set(LOWER(COALESCE(suite, ''))) AS meas_suites,
    collect_set(LOWER(COALESCE(model, ''))) AS meas_models,
    flatten(collect_set(skills)) AS meas_skills,
    collect_set(
      CASE
        WHEN is_reference = false OR arm_count_hint = 1 THEN normalized_verdict
        ELSE NULL
      END
    ) AS meas_candidate_verdicts,
    concat_ws(
      ' ',
      collect_set(
        LOWER(
          concat_ws(
            ' ',
            COALESCE(measurement_id, ''),
            COALESCE(run_id, ''),
            COALESCE(suite, ''),
            COALESCE(model, ''),
            COALESCE(variant, ''),
            COALESCE(harness, '')
          )
        )
      )
    ) AS search_blob
  FROM arms_with_counts
  GROUP BY measurement_id
),
global_counts AS (
  SELECT
    SUM(CASE WHEN needs_you THEN 1 ELSE 0 END) AS needs_you_count
  FROM measurement_rollups
),
filtered_measurements AS (
  SELECT
    mr.measurement_id,
    mr.latest_gated_at,
    mr.measurement_started_at,
    mr.suite_digest,
    mr.needs_you,
    mr.measurement_sandbox_void,
    gc.needs_you_count,
    COUNT(*) OVER () AS total_measurements,
    ROW_NUMBER() OVER (ORDER BY mr.latest_gated_at DESC, mr.measurement_id DESC) AS meas_row_num
  FROM measurement_rollups mr
  CROSS JOIN global_counts gc
  WHERE (
      NULLIF(TRIM(COALESCE(:harness, '')), '') IS NULL
      OR array_contains(mr.meas_harnesses, LOWER(TRIM(:harness)))
    )
    AND (
      NULLIF(TRIM(COALESCE(:suite, '')), '') IS NULL
      OR exists(mr.meas_suites, s -> s = LOWER(TRIM(:suite)) OR s LIKE concat('%', LOWER(TRIM(:suite)), '%'))
    )
    AND (
      NULLIF(TRIM(COALESCE(:model, '')), '') IS NULL
      OR exists(mr.meas_models, m -> m = LOWER(TRIM(:model)) OR m LIKE concat('%', LOWER(TRIM(:model)), '%'))
    )
    AND (
      NULLIF(TRIM(COALESCE(:skill, '')), '') IS NULL
      OR exists(mr.meas_skills, sk -> LOWER(split(sk, '@')[0]) = LOWER(TRIM(:skill)) OR LOWER(sk) LIKE concat('%', LOWER(TRIM(:skill)), '%'))
    )
    AND (
      NULLIF(TRIM(COALESCE(:verdict, '')), '') IS NULL
      OR (LOWER(TRIM(:verdict)) = 'sandbox_void' AND mr.measurement_sandbox_void = true)
      OR (LOWER(TRIM(:verdict)) = 'needs_you' AND mr.needs_you = true)
      OR array_contains(mr.meas_candidate_verdicts, LOWER(TRIM(:verdict)))
    )
    AND (
      NULLIF(TRIM(COALESCE(:search, '')), '') IS NULL
      OR instr(mr.search_blob, LOWER(TRIM(:search))) > 0
    )
    AND (
      LOWER(TRIM(COALESCE(:tab, 'all'))) <> 'needs_you'
      OR mr.needs_you = true
    )
),
paged_measurements AS (
  SELECT
    measurement_id,
    latest_gated_at,
    measurement_started_at,
    suite_digest AS measurement_suite_digest,
    needs_you,
    measurement_sandbox_void,
    needs_you_count,
    total_measurements,
    meas_row_num
  FROM filtered_measurements
  WHERE meas_row_num > GREATEST(0, COALESCE(:page_offset, 0))
    AND meas_row_num <= GREATEST(0, COALESCE(:page_offset, 0)) + LEAST(100, GREATEST(1, COALESCE(:page_size, 25)))
)
SELECT
  pm.measurement_id,
  pm.latest_gated_at,
  pm.measurement_started_at,
  pm.measurement_suite_digest AS suite_digest,
  pm.needs_you,
  pm.measurement_sandbox_void,
  pm.needs_you_count,
  pm.total_measurements,
  pm.meas_row_num,
  a.is_reference,
  a.normalized_verdict,
  a.run_id,
  a.mlflow_run_id,
  a.harness,
  a.model,
  a.variant,
  a.suite,
  a.trigger,
  a.verdict,
  a.reasons,
  a.mde,
  a.pass_at_1,
  a.baseline_pass_at_1,
  a.delta,
  a.ci_low,
  a.ci_high,
  a.tasks,
  a.stable_tasks_broken,
  a.valid_trials,
  a.excluded_trials,
  a.est_list_cost_per_success,
  a.gated_at,
  a.card_verdict,
  a.card_better,
  a.card_costs_more,
  a.card_margin,
  a.card_broken,
  a.card_broken_kinds,
  a.card_incomplete_kinds,
  a.card_hack_class,
  a.card_behavior_hack_count,
  a.card_quarantined_tasks,
  a.card_quarantined_task_count,
  a.card_review_provenance,
  a.card_comparison,
  a.card_arm,
  a.card_cross_time_caveat,
  a.measurement_group,
  a.suite_role,
  a.card_launch_mode,
  a.pre_registered_claim,
  a.card_mcp_replay,
  a.card_fallback,
  a.card_tested,
  a.card_informative_tasks,
  a.card_task_movement,
  a.card_cost_basis,
  a.card_cost_priced,
  a.card_cost_left_out,
  a.card_cost_left_out_reason,
  a.card_price_list_version,
  a.pass_at_1_basis,
  a.skills
FROM paged_measurements pm
INNER JOIN arms a ON a.measurement_id = pm.measurement_id
ORDER BY pm.meas_row_num ASC, a.is_reference DESC, a.run_id ASC
