-- @param catalog STRING
-- Aggregate-only per-task pass rates for discarded pilot (shakedown-*) runs (zero prompts/transcripts/PII).
-- Fails closed on ungated runs (INNER JOIN latest_gate), scopes strictly to shakedown variants,
-- and excludes invalid/integrity-failed trials and scan-flagged hacks.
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
    reasons
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
)
SELECT
  t.run_id AS run_id,
  COALESCE(try_element_at(lg.labels, 'card.comparison'), '') AS comparison,
  COALESCE(NULLIF(try_element_at(lg.labels, 'card.arm'), ''), 'current') AS arm,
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
INNER JOIN latest_gate lg ON lg.run_id = t.run_id
LEFT JOIN latest_integrity li ON li.trial_id = t.trial_id
WHERE (
    LOWER(COALESCE(lg.variant, '')) = 'shakedown'
    OR LOWER(COALESCE(lg.variant, '')) LIKE 'shakedown-%'
  )
  AND t.reward_valid = true
  AND t.reward IS NOT NULL
  AND (
    (
      COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0
      AND COALESCE(li.verdict, '') <> 'hack'
    )
    OR (
      LOWER(COALESCE(try_element_at(lg.labels, 'card.hack_class'), '')) = 'behavior'
      AND CAST(COALESCE(NULLIF(try_element_at(lg.labels, 'card.behavior_hack_count'), ''), '0') AS INT) > 0
      AND LOWER(COALESCE(try_element_at(lg.labels, 'card.verdict'), '')) <> 'broken'
    )
  )
  AND NOT EXISTS(COALESCE(lg.reasons, ARRAY()), r -> r LIKE 'a hack in %')
  AND COALESCE(try_element_at(lg.labels, 'card.broken'), '') NOT LIKE '%a hack in %'
  AND COALESCE(try_element_at(lg.labels, 'card.broken_kinds'), '') NOT LIKE '%sandbox_void%'
  AND NOT EXISTS(COALESCE(lg.reasons, ARRAY()), r -> r LIKE 'canary % passed:%')
  AND COALESCE(try_element_at(lg.labels, 'card.broken'), '') NOT LIKE '%canary % passed:%'
  AND NOT ARRAY_CONTAINS(
    transform(
      split(COALESCE(try_element_at(lg.labels, 'card.quarantined_tasks'), ''), ','),
      x -> split(trim(x), '@')[0]
    ),
    t.task_name
  )
GROUP BY
  t.run_id,
  COALESCE(try_element_at(lg.labels, 'card.comparison'), ''),
  COALESCE(NULLIF(try_element_at(lg.labels, 'card.arm'), ''), 'current'),
  t.task_name
ORDER BY t.run_id DESC, arm ASC, t.task_name ASC
LIMIT 2000
