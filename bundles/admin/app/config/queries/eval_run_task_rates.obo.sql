-- @param catalog STRING
-- Aggregate-only per-task pass rates for the latest 25 non-shakedown gated runs (zero prompts/transcripts/PII).
-- Mirrors eval_pilot_task_rates exclusions (reward_valid, integrity, scan-flagged hacks, canary passes) so
-- the R1 measurement-detail view can compute pass^k, descriptive task movement (+N/=M/-K), R5 pass-count
-- floors, and "Tasks with a different result" (regressions first) even on historical runs without gate labels.
WITH latest_integrity AS (
  SELECT trial_id, verdict
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scanned_at DESC) = 1
),
latest_gate AS (
  SELECT
    run_id,
    variant,
    labels,
    reasons,
    gated_at
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
recent_gate AS (
  SELECT
    run_id,
    variant,
    labels,
    reasons
  FROM latest_gate
  WHERE LOWER(COALESCE(variant, '')) <> 'shakedown'
    AND LOWER(COALESCE(variant, '')) NOT LIKE 'shakedown-%'
  ORDER BY gated_at DESC
  LIMIT 25
)
SELECT
  t.run_id AS run_id,
  t.task_name AS task_name,
  SUM(
    CASE
      WHEN COALESCE(t.reward, 0) >= 1
        AND COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0
        AND COALESCE(li.verdict, '') <> 'hack'
      THEN 1
      ELSE 0
    END
  ) AS pass_count,
  COUNT(*) AS trial_count
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
INNER JOIN recent_gate rg ON rg.run_id = t.run_id
LEFT JOIN latest_integrity li ON li.trial_id = t.trial_id
WHERE t.reward_valid = true
  AND t.reward IS NOT NULL
  AND (
    (
      COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0
      AND COALESCE(li.verdict, '') <> 'hack'
    )
    OR (
      LOWER(COALESCE(try_element_at(rg.labels, 'card.hack_class'), '')) = 'behavior'
      AND CAST(COALESCE(NULLIF(try_element_at(rg.labels, 'card.behavior_hack_count'), ''), '0') AS INT) > 0
      AND LOWER(COALESCE(try_element_at(rg.labels, 'card.verdict'), '')) <> 'broken'
    )
  )
  AND NOT EXISTS(COALESCE(rg.reasons, ARRAY()), r -> r LIKE 'a hack in %')
  AND COALESCE(try_element_at(rg.labels, 'card.broken'), '') NOT LIKE '%a hack in %'
  AND COALESCE(try_element_at(rg.labels, 'card.broken_kinds'), '') NOT LIKE '%sandbox_void%'
  AND NOT EXISTS(COALESCE(rg.reasons, ARRAY()), r -> r LIKE 'canary % passed:%')
  AND COALESCE(try_element_at(rg.labels, 'card.broken'), '') NOT LIKE '%canary % passed:%'
  AND NOT ARRAY_CONTAINS(
    transform(
      split(COALESCE(try_element_at(rg.labels, 'card.quarantined_tasks'), ''), ','),
      x -> split(trim(x), '@')[0]
    ),
    t.task_name
  )
GROUP BY
  t.run_id,
  t.task_name
ORDER BY t.run_id DESC, t.task_name ASC
LIMIT 2000
