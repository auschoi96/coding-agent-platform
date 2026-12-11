-- @param catalog STRING
-- Aggregate-only per-run named benchmark metric scores from cap_evals.harbor_trials (zero raw prompts/transcripts/PII).
-- Fails closed on ungated runs (INNER JOIN latest_gate) and excludes invalid/integrity-failed trials,
-- scan-flagged hacks, gate-recorded/reviewed hacks, canary-passed runs, and shakedown pilot runs (variant LIKE 'shakedown%').
WITH latest_integrity AS (
  SELECT trial_id, verdict
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scanned_at DESC) = 1
),
latest_gate AS (
  SELECT
    run_id,
    variant,
    reasons,
    labels
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
)
SELECT
  t.run_id,
  substr(reward_key, 8) AS metric_name,
  AVG(reward_val) AS avg_score,
  COUNT(*) AS trial_count
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
INNER JOIN latest_gate lg ON lg.run_id = t.run_id
LEFT JOIN latest_integrity li ON li.trial_id = t.trial_id
LATERAL VIEW EXPLODE(t.rewards) AS reward_key, reward_val
WHERE t.reward_valid = true
  AND COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0
  AND COALESCE(li.verdict, '') <> 'hack'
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
  AND lower(trim(coalesce(lg.variant, ''))) NOT LIKE 'shakedown%'
  AND lower(trim(coalesce(t.variant, ''))) NOT LIKE 'shakedown%'
  AND reward_key LIKE 'metric.%'
GROUP BY t.run_id, reward_key
