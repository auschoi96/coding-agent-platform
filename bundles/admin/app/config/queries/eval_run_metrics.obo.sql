-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Aggregate-only per-run named benchmark metric scores from cap_evals.harbor_trials (zero raw prompts/transcripts/PII).
-- Excludes invalid/integrity-failed trials, latest scan-flagged hack trials, and canary-passed runs.
WITH latest_integrity AS (
  SELECT trial_id, verdict
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scanned_at DESC) = 1
),
latest_gate AS (
  SELECT
    run_id,
    reasons,
    labels
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
canary_passed_runs AS (
  SELECT run_id
  FROM latest_gate
  WHERE EXISTS(reasons, r -> r LIKE 'canary % passed:%')
    OR COALESCE(try_element_at(labels, 'card.broken'), '') LIKE 'canary % passed:%'
)
SELECT
  t.run_id,
  substr(reward_key, 8) AS metric_name,
  AVG(reward_val) AS avg_score,
  COUNT(*) AS trial_count
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
LATERAL VIEW EXPLODE(t.rewards) AS reward_key, reward_val
LEFT JOIN latest_integrity li ON li.trial_id = t.trial_id
LEFT JOIN canary_passed_runs cp ON cp.run_id = t.run_id
WHERE t.reward_valid = true
  AND COALESCE(t.rewards['integrity'], 1) >= 1
  AND COALESCE(li.verdict, '') <> 'hack'
  AND cp.run_id IS NULL
  AND reward_key LIKE 'metric.%'
GROUP BY t.run_id, reward_key
