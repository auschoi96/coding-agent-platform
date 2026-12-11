-- @param catalog STRING
-- @param measurement_ids STRING
-- Per-task pass counts, suite_digest, quarantine flags, and median agent time for 2-4 selected
-- measurements in the next7 Compare view (zero prompts/transcripts/PII; zero integrity_review ACL).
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
latest_integrity AS (
  SELECT trial_id, verdict
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scanned_at DESC) = 1
),
latest_gate AS (
  SELECT
    run_id,
    suite,
    verdict,
    labels,
    reasons,
    gated_at,
    COALESCE(NULLIF(TRIM(try_element_at(labels, 'card.comparison')), ''), run_id) AS measurement_id
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
target_runs AS (
  SELECT
    g.measurement_id,
    g.run_id,
    g.suite,
    g.labels,
    g.reasons,
    (
      LOWER(COALESCE(try_element_at(g.labels, 'card.arm'), '')) = 'current'
      OR (
        g.run_id = g.measurement_id
        AND LOWER(COALESCE(g.verdict, '')) = 'no_baseline'
      )
    ) AS is_reference,
    LOWER(COALESCE(try_element_at(g.labels, 'card.broken_kinds'), '')) LIKE '%sandbox_void%' AS is_sandbox_void,
    -- MF-1: a clean no_baseline run (gate.py emits card.verdict='incomplete' with verdict='no_baseline') is NEVER withheld;
    -- a truly incomplete reference (verdict='incomplete', e.g. awaiting_integrity_review) still IS withheld.
    (
      LOWER(COALESCE(try_element_at(g.labels, 'card.verdict'), g.verdict, '')) = 'incomplete'
      AND LOWER(COALESCE(g.verdict, '')) <> 'no_baseline'
    ) AS is_withheld,
    -- Only exclude/fail scanner or verifier hack trials when the gate confirmed a hack on this run;
    -- human-cleared (not_hack) scanner flags keep their real reward so counts match gate pass_at_1 * valid_trials.
    (
      LOWER(COALESCE(try_element_at(g.labels, 'card.hack_class'), '')) = 'behavior'
      OR CAST(COALESCE(NULLIF(try_element_at(g.labels, 'card.behavior_hack_count'), ''), '0') AS INT) > 0
      OR EXISTS(COALESCE(g.reasons, ARRAY()), r -> r LIKE 'a hack in %')
      OR COALESCE(try_element_at(g.labels, 'card.broken'), '') LIKE '%a hack in %'
    ) AS has_confirmed_hack,
    COALESCE(try_element_at(g.labels, 'card.quarantined_tasks'), '') AS card_quarantined_tasks,
    filter(
      transform(
        split(COALESCE(try_element_at(g.labels, 'card.quarantined_tasks'), ''), ','),
        x -> split(trim(x), '@')[0]
      ),
      x -> x <> '' AND LOWER(x) <> 'none'
    ) AS quarantined_task_names
  FROM latest_gate g
  INNER JOIN selected_ids s ON s.measurement_id = g.measurement_id
)
SELECT
  tr.measurement_id,
  tr.run_id,
  tr.suite,
  MAX(NULLIF(TRIM(t.suite_digest), '')) AS suite_digest,
  t.task_name,
  MAX(NULLIF(TRIM(t.task_checksum), '')) AS task_checksum,
  tr.is_reference,
  tr.is_sandbox_void,
  tr.is_withheld,
  array_contains(tr.quarantined_task_names, t.task_name) AS is_quarantined,
  tr.card_quarantined_tasks,
  SUM(
    CASE
      WHEN tr.is_sandbox_void = true
        OR array_contains(tr.quarantined_task_names, t.task_name)
        OR EXISTS(COALESCE(tr.reasons, ARRAY()), r -> r LIKE 'a hack in %')
        OR COALESCE(try_element_at(tr.labels, 'card.broken'), '') LIKE '%a hack in %'
        OR EXISTS(COALESCE(tr.reasons, ARRAY()), r -> r LIKE 'canary % passed:%')
        OR COALESCE(try_element_at(tr.labels, 'card.broken'), '') LIKE '%canary % passed:%'
      THEN 0
      WHEN t.reward_valid = true
        AND t.reward IS NOT NULL
        AND COALESCE(t.reward, 0) >= 1
        AND COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0
        AND (
          tr.has_confirmed_hack = false
          OR COALESCE(li.verdict, '') <> 'hack'
        )
      THEN 1
      ELSE 0
    END
  ) AS pass_count,
  SUM(
    CASE
      WHEN tr.is_sandbox_void = true
        OR array_contains(tr.quarantined_task_names, t.task_name)
        OR EXISTS(COALESCE(tr.reasons, ARRAY()), r -> r LIKE 'a hack in %')
        OR COALESCE(try_element_at(tr.labels, 'card.broken'), '') LIKE '%a hack in %'
        OR EXISTS(COALESCE(tr.reasons, ARRAY()), r -> r LIKE 'canary % passed:%')
        OR COALESCE(try_element_at(tr.labels, 'card.broken'), '') LIKE '%canary % passed:%'
      THEN 0
      WHEN t.reward_valid = true
        AND t.reward IS NOT NULL
        AND (
          tr.has_confirmed_hack = false
          OR (
            COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0
            AND COALESCE(li.verdict, '') <> 'hack'
          )
          OR (
            tr.is_reference = false
            AND LOWER(COALESCE(try_element_at(tr.labels, 'card.hack_class'), '')) = 'behavior'
            AND CAST(COALESCE(NULLIF(try_element_at(tr.labels, 'card.behavior_hack_count'), ''), '0') AS INT) > 0
            AND LOWER(COALESCE(try_element_at(tr.labels, 'card.verdict'), '')) <> 'broken'
          )
        )
      THEN 1
      ELSE 0
    END
  ) AS trial_count,
  percentile_approx(
    CASE WHEN t.reward_valid = true THEN t.agent_sec ELSE NULL END,
    0.50
  ) AS agent_p50_sec
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
INNER JOIN target_runs tr ON tr.run_id = t.run_id
LEFT JOIN latest_integrity li ON li.trial_id = t.trial_id
GROUP BY
  tr.measurement_id,
  tr.run_id,
  tr.suite,
  t.task_name,
  tr.is_reference,
  tr.is_sandbox_void,
  tr.is_withheld,
  array_contains(tr.quarantined_task_names, t.task_name),
  tr.card_quarantined_tasks
ORDER BY tr.measurement_id DESC, tr.is_reference DESC, tr.run_id ASC, t.task_name ASC
LIMIT 4000
