-- @param catalog STRING
-- Aggregate-only per-run named benchmark metric scores from cap_evals.harbor_trials (zero raw prompts/transcripts/PII).
-- Fails closed on ungated runs (INNER JOIN latest_gate) and excludes invalid/integrity-failed trials,
-- unresolved scanner findings, gate-recorded hacks, canary-passed runs and shakedown pilots.
WITH latest_integrity AS (
  SELECT trial_id, run_id, verdict, rules_version, scanned_at,
         count_if(verdict = 'hack') OVER (PARTITION BY run_id, trial_id, scanned_at) AS flagged_at_time
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  QUALIFY row_number() OVER (PARTITION BY run_id, trial_id ORDER BY scanned_at DESC,
    CASE verdict WHEN 'hack' THEN 2 WHEN 'no_trajectory' THEN 1 ELSE 0 END DESC) = 1
),
latest_gate AS (
  SELECT
    run_id,
    gated_at,
    variant,
    reasons,
    labels
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
      AND count(*) OVER (PARTITION BY run_id, gated_at) = 1
)
SELECT
  t.run_id,
  substr(reward_key, 8) AS metric_name,
  AVG(reward_val) AS avg_score,
  COUNT(*) AS trial_count
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
INNER JOIN latest_gate lg ON lg.run_id = t.run_id
LEFT JOIN latest_integrity li ON li.run_id = t.run_id AND li.trial_id = t.trial_id
LATERAL VIEW EXPLODE(t.rewards) AS reward_key, reward_val
WHERE t.reward_valid = true
  AND COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0
  AND (COALESCE(li.verdict, '') <> 'hack' OR (
    li.run_id = t.run_id AND li.flagged_at_time = 1 AND li.scanned_at <= lg.gated_at
    AND length(li.rules_version) > 0
    AND array_contains(
      split(try_element_at(lg.labels, 'card.cleared_metric_scans'), ','),
      sha2(concat(sha2(t.run_id, 256), sha2(t.trial_id, 256), sha2(li.rules_version, 256),
                  CAST(unix_micros(li.scanned_at) AS STRING)), 256)
    )
  ))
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
  AND reward_val IS NOT NULL
GROUP BY t.run_id, reward_key
