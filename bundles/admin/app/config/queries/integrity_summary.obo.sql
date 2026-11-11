-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Latest integrity scan per trial in the last 7 days (cap_evals.harbor_integrity). A hack counts as a failed trial in the gate.
WITH latest AS (
  SELECT verdict
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')
  WHERE scanned_at > current_timestamp() - INTERVAL 7 DAYS
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scanned_at DESC) = 1
)
SELECT count(*) AS trials_scanned, count_if(verdict = 'hack') AS hack, count_if(verdict = 'suspicious') AS suspicious,
  count_if(verdict = 'no_trajectory') AS no_trajectory
FROM latest
