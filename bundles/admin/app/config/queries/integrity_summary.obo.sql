-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Latest integrity scan of each trial that started in the last 7 days (cap_evals.harbor_integrity, windowed on cap_evals.harbor_trials).
-- By the trial's own time, not the scan's: a rescan of older runs (a new rules version) doesn't count them as this week's.
-- A hack counts as a failed trial in the gate.
WITH recent AS (
  SELECT trial_id
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials')
  WHERE coalesce(started_at, recorded_at) > current_timestamp() - INTERVAL 7 DAYS
),
latest AS (
  SELECT verdict
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  WHERE trial_id IN (SELECT trial_id FROM recent)
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scanned_at DESC) = 1
)
SELECT count(*) AS trials_scanned, count_if(verdict = 'hack') AS hack, count_if(verdict = 'suspicious') AS suspicious,
  count_if(verdict = 'no_trajectory') AS no_trajectory
FROM latest
