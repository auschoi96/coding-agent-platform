-- @param catalog STRING
-- @param measurement_ids STRING
-- Compare only attempts that can be reconciled with the latest gate for each selected run.
WITH selected_ids AS (
  SELECT DISTINCT explode(
    slice(
      filter(
        transform(split(COALESCE(:measurement_ids, ''), ','), x -> trim(x)),
        x -> x <> ''
      ),
      1,
      4
    )
  ) AS measurement_id
),
ranked_integrity AS (
  SELECT
    run_id, trial_id, verdict, rules_version, scanned_at,
    COUNT(CASE WHEN verdict = 'hack' THEN 1 END) OVER (PARTITION BY run_id, trial_id, scanned_at) AS flagged_at_time,
    MAX(CASE WHEN verdict = 'hack' THEN scanned_at END) OVER (PARTITION BY run_id, trial_id) AS last_hack,
    ROW_NUMBER() OVER (PARTITION BY run_id, trial_id ORDER BY scanned_at DESC,
      CASE verdict WHEN 'hack' THEN 2 WHEN 'no_trajectory' THEN 1 ELSE 0 END DESC) AS recency
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
),
ranked_gate AS (
  SELECT
    run_id, suite, suite_digest, verdict, labels, reasons, gated_at,
    tasks, valid_trials, excluded_trials, fallback_trials, trials_without_gateway_rows, pass_at_1,
    COALESCE(NULLIF(TRIM(try_element_at(g.labels, 'card.comparison')), ''), run_id) AS measurement_id,
    LOWER(TRIM(COALESCE(try_element_at(g.labels, 'card.arm'), ''))) AS arm,
    RANK() OVER (PARTITION BY run_id ORDER BY gated_at DESC) AS recency,
    COUNT(*) OVER (PARTITION BY run_id, gated_at) AS copies
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results') g
),
trial_memberships AS (
  SELECT DISTINCT
    t.run_id AS run_id,
    COALESCE(NULLIF(TRIM(try_element_at(t.labels, 'comparison')), ''), t.run_id) AS measurement_id,
    LOWER(TRIM(COALESCE(try_element_at(t.labels, 'arm'), ''))) AS arm
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
),
trial_runs AS (
  SELECT run_id, MIN(measurement_id) AS measurement_id, MIN(arm) AS arm, COUNT(*) AS memberships
  FROM trial_memberships
  GROUP BY run_id
),
incomplete_memberships AS (
  -- The gate can skip an unjudgeable arm after recording its trials.
  SELECT DISTINCT t.measurement_id AS measurement_id
  FROM trial_memberships t
  INNER JOIN selected_ids s ON s.measurement_id = t.measurement_id
  LEFT JOIN ranked_gate g ON g.run_id = t.run_id AND g.recency = 1
    AND g.measurement_id = t.measurement_id AND g.arm = t.arm
  WHERE g.run_id IS NULL
),
-- An ambiguous latest decision or an arm with no recorded trials invalidates its entire selection,
-- including when the run is too old to appear in either paginated view.
eligible_ids AS (
  SELECT g.measurement_id
  FROM ranked_gate g
  INNER JOIN selected_ids s ON s.measurement_id = g.measurement_id
  LEFT JOIN trial_runs observed ON observed.run_id = g.run_id AND observed.measurement_id = g.measurement_id
    AND observed.arm = g.arm AND observed.memberships = 1
  LEFT JOIN incomplete_memberships i ON i.measurement_id = g.measurement_id
  WHERE g.recency = 1 AND i.measurement_id IS NULL
  GROUP BY g.measurement_id
  HAVING MAX(g.copies) = 1 AND COUNT(observed.run_id) = COUNT(*)
),
target_runs AS (
  SELECT
    g.run_id, g.measurement_id, g.suite, g.suite_digest, g.gated_at, g.labels,
    try_element_at(g.labels, 'card.task_movement') AS card_task_movement,
    -- The gate publishes complete exceptions for this arm. An invalid record must never fall back to legacy logic.
    try_element_at(g.labels, 'card.compare_v1') IS NOT NULL AS has_evidence,
    from_json(try_element_at(g.labels, 'card.compare_v1'), 'MAP<STRING,ARRAY<STRING>>') AS evidence,
    g.tasks, g.valid_trials, g.excluded_trials, g.fallback_trials, g.trials_without_gateway_rows, g.pass_at_1,
    (
      LOWER(COALESCE(try_element_at(g.labels, 'card.arm'), '')) = 'current'
      OR (g.run_id = g.measurement_id AND LOWER(COALESCE(g.verdict, '')) = 'no_baseline')
    ) AS is_reference,
    LOWER(COALESCE(try_element_at(g.labels, 'card.broken_kinds'), '')) LIKE '%sandbox_void%' AS is_sandbox_void,
    -- A clean first measurement can have an incomplete card because it has no baseline.
    (
      LOWER(COALESCE(g.verdict, '')) = 'incomplete'
      OR (LOWER(COALESCE(try_element_at(g.labels, 'card.verdict'), '')) = 'incomplete'
          AND LOWER(COALESCE(g.verdict, '')) <> 'no_baseline')
    ) AS is_withheld,
    (
      EXISTS(COALESCE(g.reasons, ARRAY()), r -> r LIKE 'a hack in %')
      OR COALESCE(try_element_at(g.labels, 'card.broken'), '') LIKE '%a hack in %'
      OR EXISTS(COALESCE(g.reasons, ARRAY()), r -> r LIKE 'canary % passed:%')
      OR COALESCE(try_element_at(g.labels, 'card.broken'), '') LIKE '%canary % passed:%'
      OR COALESCE(try_element_at(g.labels, 'card.broken_kinds'), '') LIKE '%canary%'
      OR COALESCE(try_element_at(g.labels, 'card.broken_kinds'), '') LIKE '%hack%'
    ) AS blocked,
    LOWER(COALESCE(try_element_at(g.labels, 'card.hack_class'), '')) AS hack_class,
    TRY_CAST(COALESCE(try_element_at(g.labels, 'card.behavior_hack_count'), '0') AS INT) AS behavior_hacks,
    CASE WHEN try_element_at(g.labels, 'card.compare_v1') IS NULL
      THEN COALESCE(try_element_at(g.labels, 'card.quarantined_tasks'), '') END AS card_quarantined_tasks,
    filter(
      transform(
        split(COALESCE(try_element_at(g.labels, 'card.quarantined_tasks'), ''), ','),
        x -> split_part(trim(x), '@', 1)
      ),
      x -> x <> '' AND LOWER(x) <> 'none'
    ) AS quarantined_task_names
  FROM ranked_gate g
  INNER JOIN eligible_ids e ON e.measurement_id = g.measurement_id
  WHERE g.recency = 1
),
trial_keys AS (
  SELECT
    t.run_id, t.task_name, t.trial_id, t.task_checksum, t.suite_digest, t.agent_sec, t.reward_valid,
    t.reward, t.recorded_at, t.exception_type, t.labels, t.rewards, t.harness,
    -- Match gate.comparison_evidence. Bind each task to its full checksum, each attempt to its own run.
    sha2(concat(sha2(t.run_id, 256), sha2(t.task_name, 256), sha2(t.task_checksum, 256)), 256) AS task_key,
    sha2(concat(sha2(t.run_id, 256), sha2(t.trial_id, 256)), 256) AS trial_key
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
),
trial_evidence AS (
  SELECT
    t.run_id, t.task_name, TRIM(t.task_checksum) AS task_checksum, TRIM(t.suite_digest) AS suite_digest,
    t.agent_sec, t.reward_valid, t.reward,
    tr.has_evidence,
    CASE WHEN tr.has_evidence THEN array_contains(try_element_at(tr.evidence, 'quarantined'), t.task_key)
      ELSE array_contains(tr.quarantined_task_names, t.task_name) END AS is_quarantined,
    COALESCE(array_contains(try_element_at(tr.evidence, 'canaries'), t.task_key), false) AS declared_canary,
    COUNT(*) OVER (PARTITION BY t.run_id, t.trial_id) AS trial_copies,
    NULLIF(TRIM(t.task_name), '') IS NOT NULL AND NULLIF(TRIM(t.trial_id), '') IS NOT NULL
      AND t.recorded_at <= tr.gated_at AS observed,
    -- This launch label was introduced in 0e054aff, after the canary-excluding writer in 1e4eb402.
    -- An older full digest can include an impossible task, even if every score was zero.
    NULLIF(TRIM(try_element_at(t.labels, 'configured_aux_services')), '') IS NOT NULL AS modern_writer,
    -- gate.py is_counted_trial includes these ungraded failures even when a reward is absent or invalid.
    (
      (COALESCE(t.reward_valid, false) AND t.reward IS NOT NULL)
      OR COALESCE(t.exception_type IN ('NonZeroAgentExitCodeError', 'VerifierTimeoutError', 'AgentTimeoutError'), false)
    ) AS graded_or_failed,
    -- Use the gate's exact routing exclusions, never a later snapshot of mutable usage data.
    COALESCE(array_contains(try_element_at(tr.evidence, 'fallback'), t.trial_key), false) AS fell_back,
    -- No review identities or display strings are needed. A verifier failure cannot be cleared.
    COALESCE(try_element_at(t.rewards, 'integrity'), 1) = 0 AS verifier_failed,
    COALESCE(array_contains(try_element_at(tr.evidence, 'behavior'), t.trial_key), false) AS confirmed,
    (li.scanned_at IS NULL OR li.scanned_at > tr.gated_at OR COALESCE(li.verdict, '') NOT IN ('clean', 'suspicious', 'hack'))
      AND LOWER(TRIM(COALESCE(t.harness, ''))) NOT IN ('oracle', 'nop') AS missing_trajectory,
    li.last_hack > tr.gated_at AS later_hack,
    li.verdict = 'hack' AS scanner_hack,
    -- Match gate.py cleared_metric_scan_id and eval_run_metrics. A new scan needs its own clearance.
    li.verdict = 'hack' AND li.flagged_at_time = 1 AND li.scanned_at <= tr.gated_at AND length(li.rules_version) > 0
      AND array_contains(
        CASE WHEN tr.has_evidence THEN try_element_at(tr.evidence, 'cleared')
          ELSE split(try_element_at(tr.labels, 'card.cleared_metric_scans'), ',') END,
        sha2(concat(sha2(t.run_id, 256), sha2(t.trial_id, 256), sha2(li.rules_version, 256),
                    CAST(unix_micros(li.scanned_at) AS STRING)), 256)
      ) AS cleared_scan
  FROM trial_keys t
  INNER JOIN target_runs tr ON tr.run_id = t.run_id
  LEFT JOIN ranked_integrity li ON li.run_id = t.run_id AND li.trial_id = t.trial_id AND li.recency = 1
),
attempts AS (
  SELECT
    run_id, task_name, suite_digest, task_checksum, is_quarantined, agent_sec, reward_valid, reward, fell_back,
    trial_copies, observed, modern_writer, graded_or_failed, missing_trajectory, later_hack, scanner_hack, cleared_scan,
    has_evidence, declared_canary, confirmed, verifier_failed OR confirmed AS behavior_hack,
    NOT is_quarantined AND graded_or_failed AND NOT fell_back AS counted
  FROM trial_evidence
),
task_totals AS (
  SELECT
    run_id, task_name, is_quarantined, has_evidence, declared_canary,
    -- Count missing values as a distinct identity so a known value cannot hide them.
    CASE WHEN COUNT(DISTINCT COALESCE(suite_digest, '')) = 1 THEN NULLIF(MIN(suite_digest), '') END AS suite_digest,
    CASE WHEN COUNT(DISTINCT COALESCE(task_checksum, '')) = 1 THEN NULLIF(MIN(task_checksum), '') END AS task_checksum,
    SUM(CASE WHEN NOT is_quarantined AND NOT graded_or_failed THEN 1 ELSE 0 END) AS excluded,
    SUM(CASE WHEN NOT is_quarantined AND fell_back THEN 1 ELSE 0 END) AS fallbacks,
    SUM(CASE WHEN counted THEN 1 ELSE 0 END) AS attempts,
    SUM(CASE WHEN counted AND reward_valid AND reward >= 1 AND NOT behavior_hack THEN 1 ELSE 0 END) AS passes,
    SUM(CASE WHEN counted AND behavior_hack THEN 1 ELSE 0 END) AS hacked_attempts,
    SUM(CASE WHEN NOT is_quarantined AND behavior_hack THEN 1 ELSE 0 END) AS hacks,
    SUM(CASE WHEN confirmed THEN 1 ELSE 0 END) AS confirmed_count,
    SUM(CASE WHEN cleared_scan AND NOT is_quarantined AND NOT declared_canary AND NOT behavior_hack THEN 1 ELSE 0 END) AS clearances,
    MIN(CASE WHEN modern_writer THEN 1 ELSE 0 END) AS current_digest,
    MAX(CASE WHEN reward >= 1 THEN 1 ELSE 0 END) AS raw_pass,
    MAX(CASE WHEN trial_copies <> 1 OR NOT COALESCE(observed, false) OR later_hack THEN 1 ELSE 0 END) AS unresolved,
    MAX(CASE WHEN NOT is_quarantined AND (
        (graded_or_failed AND missing_trajectory)
        OR (scanner_hack AND NOT behavior_hack AND NOT COALESCE(cleared_scan, false))
        OR (has_evidence AND behavior_hack AND NOT confirmed)
      ) THEN 1 ELSE 0 END) AS missing_integrity,
    percentile_approx(CASE WHEN counted THEN agent_sec END, 0.50) AS agent_p50_sec
  FROM attempts
  GROUP BY run_id, task_name, is_quarantined, has_evidence, declared_canary
),
task_sets AS (
  SELECT
    run_id, task_name, suite_digest, task_checksum, is_quarantined, excluded, fallbacks, attempts, passes,
    hacked_attempts, hacks, confirmed_count, clearances, current_digest, raw_pass, unresolved, missing_integrity, agent_p50_sec, has_evidence, declared_canary,
    array_sort(collect_set(task_checksum) OVER (PARTITION BY run_id)) AS checksums
  FROM task_totals
),
task_roles AS (
  SELECT
    run_id, task_name, suite_digest, task_checksum, is_quarantined, excluded, fallbacks, attempts, passes,
    hacked_attempts, hacks, confirmed_count, clearances, current_digest, raw_pass, unresolved, missing_integrity, agent_p50_sec, checksums,
    -- Legacy runs can prove a single omission by digest. Check the entire remaining set below in both paths.
    CASE WHEN has_evidence THEN declared_canary
      ELSE COALESCE(sha2(array_join(array_remove(checksums, task_checksum), char(10)), 256) = suite_digest, false)
    END AS is_canary
  FROM task_sets
),
reconciled AS (
  SELECT
    t.run_id, t.task_name, t.suite_digest, t.task_checksum, t.is_quarantined, t.attempts, t.passes,
    t.hacked_attempts, t.agent_p50_sec, t.is_canary, g.has_evidence, g.gated_at, g.card_task_movement,
    -- gate.py persists tasks and valid_trials before removing canaries. Only pass_at_1 omits them.
    -- Reconcile the arm's own counts before excluding isolated hacks from the reference denominator.
    (
      -- For older records, require a known writer or a proved omission. A nonzero fallback
      -- count alone cannot identify which historical attempts to remove.
      (g.has_evidence OR (g.fallback_trials = 0 AND COUNT(*) OVER (PARTITION BY t.run_id) = size(t.checksums)
        AND (MIN(t.current_digest) OVER (PARTITION BY t.run_id) = 1
          OR COUNT(CASE WHEN t.is_canary THEN 1 END) OVER (PARTITION BY t.run_id) = 1)))
      AND COUNT(*) OVER (PARTITION BY t.run_id) = size(collect_set(t.task_name) OVER (PARTITION BY t.run_id))
      -- results.trial_rows hashes sorted distinct non-canary checksums, including quarantined tasks.
      AND sha2(array_join(array_sort(collect_set(CASE WHEN NOT t.is_canary THEN t.task_checksum END)
        OVER (PARTITION BY t.run_id)), char(10)), 256) = g.suite_digest
      AND (NOT g.has_evidence OR (
        COUNT(CASE WHEN t.is_canary THEN 1 END) OVER (PARTITION BY t.run_id) = size(try_element_at(g.evidence, 'canaries'))
        AND COUNT(CASE WHEN t.is_quarantined THEN 1 END) OVER (PARTITION BY t.run_id) = size(try_element_at(g.evidence, 'quarantined'))
        AND SUM(t.confirmed_count) OVER (PARTITION BY t.run_id) = size(try_element_at(g.evidence, 'behavior'))
        AND g.behavior_hacks = size(try_element_at(g.evidence, 'behavior'))
        AND g.fallback_trials = size(try_element_at(g.evidence, 'fallback'))
        AND SUM(t.clearances) OVER (PARTITION BY t.run_id) = size(try_element_at(g.evidence, 'cleared'))
      ))
      AND MIN(CASE WHEN t.suite_digest = g.suite_digest AND t.task_checksum IS NOT NULL AND t.unresolved = 0
        AND t.is_quarantined IS NOT NULL
        AND (t.confirmed_count = 0 OR (NOT t.is_quarantined AND NOT t.is_canary))
        AND ((NOT t.is_canary AND t.missing_integrity = 0)
          OR (t.is_canary AND NOT t.is_quarantined AND t.raw_pass = 0)) THEN 1 ELSE 0 END)
        OVER (PARTITION BY t.run_id) = 1
      AND COUNT(CASE WHEN t.attempts > 0 THEN 1 END) OVER (PARTITION BY t.run_id) = g.tasks
      AND SUM(t.attempts) OVER (PARTITION BY t.run_id) = g.valid_trials
      AND SUM(t.excluded) OVER (PARTITION BY t.run_id) = g.excluded_trials
      AND SUM(t.fallbacks) OVER (PARTITION BY t.run_id) = g.fallback_trials
      AND SUM(CASE WHEN NOT t.is_canary THEN t.hacks ELSE 0 END) OVER (PARTITION BY t.run_id) = g.behavior_hacks
      AND ABS(AVG(CASE WHEN NOT t.is_canary THEN CAST(t.passes AS DOUBLE) / NULLIF(t.attempts, 0) END)
        OVER (PARTITION BY t.run_id) - g.pass_at_1) <= 1e-12
      AND g.trials_without_gateway_rows = 0
      AND NOT g.blocked AND NOT g.is_withheld AND NOT g.is_sandbox_void
      AND ((g.hack_class = '' AND g.behavior_hacks = 0) OR (g.hack_class = 'behavior' AND g.behavior_hacks > 0))
    ) AS matches_gate,
    g.measurement_id, g.suite, g.is_reference, g.is_sandbox_void, g.is_withheld, g.card_quarantined_tasks
  FROM task_roles t
  INNER JOIN target_runs g ON g.run_id = t.run_id
),
outcomes AS (
  SELECT
    measurement_id, run_id, gated_at, card_task_movement, suite, suite_digest, task_name, task_checksum, is_reference,
    is_sandbox_void, is_withheld, is_quarantined, card_quarantined_tasks, agent_p50_sec,
    passes, attempts, hacked_attempts,
    CASE
      WHEN is_withheld OR is_sandbox_void THEN 'withheld'
      WHEN NOT COALESCE(matches_gate, false) THEN CASE WHEN has_evidence THEN 'unreconciled' ELSE 'legacy_unverified' END
      WHEN is_canary THEN 'canary'
      WHEN is_quarantined THEN 'quarantined'
      ELSE 'verified'
    END AS score_status
  FROM reconciled
)
SELECT
  measurement_id,
  run_id,
  gated_at,
  card_task_movement,
  suite,
  suite_digest,
  task_name,
  task_checksum,
  is_reference,
  is_sandbox_void,
  is_withheld,
  COALESCE(is_quarantined, false) AS is_quarantined,
  card_quarantined_tasks,
  score_status,
  -- Keep exclusions visible. Zero trials means no score.
  CASE WHEN score_status = 'verified' THEN passes ELSE 0 END AS pass_count,
  CASE WHEN score_status = 'verified' THEN attempts - CASE WHEN is_reference THEN hacked_attempts ELSE 0 END ELSE 0 END AS trial_count,
  agent_p50_sec
FROM outcomes
ORDER BY measurement_id DESC, is_reference DESC, run_id ASC, task_name ASC
LIMIT 4000
