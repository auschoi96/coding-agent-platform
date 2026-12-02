-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Aggregate-only per-run named benchmark metric scores from cap_evals.harbor_trials (zero raw prompts/transcripts/PII).
-- Fails closed on ungated runs (INNER JOIN latest_gate) and excludes invalid/integrity-failed trials,
-- scan-flagged hacks, gate-recorded/reviewed hacks, and canary-passed runs.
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
)
SELECT
  t.run_id,
  substr(reward_key, 8) AS metric_name,
  AVG(reward_val) AS avg_score,
  COUNT(*) AS trial_count
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
LATERAL VIEW EXPLODE(t.rewards) AS reward_key, reward_val
INNER JOIN latest_gate lg ON lg.run_id = t.run_id
LEFT JOIN latest_integrity li ON li.trial_id = t.trial_id
WHERE t.reward_valid = true
  AND (NOT array_contains(map_keys(t.rewards), 'integrity') OR t.rewards['integrity'] = 1)
  AND COALESCE(li.verdict, '') <> 'hack'
  AND NOT EXISTS(COALESCE(lg.reasons, ARRAY()), r -> r LIKE 'a hack in %')
  AND COALESCE(try_element_at(lg.labels, 'card.broken'), '') NOT LIKE '%a hack in %'
  AND NOT EXISTS(COALESCE(lg.reasons, ARRAY()), r -> r LIKE 'canary % passed:%')
  AND COALESCE(try_element_at(lg.labels, 'card.broken'), '') NOT LIKE '%canary % passed:%'
  AND reward_key LIKE 'metric.%'
GROUP BY t.run_id, reward_key
