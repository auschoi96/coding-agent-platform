-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Latest quality row per from-pr trial in the last 7 days (cap_evals.harbor_quality, report only).
WITH latest AS (
  SELECT *
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_quality')
  WHERE scored_at > current_timestamp() - INTERVAL 7 DAYS
  QUALIFY row_number() OVER (PARTITION BY trial_id ORDER BY scored_at DESC) = 1
)
SELECT count(*) AS trials, sum(lint_new) AS lint_new, sum(security_new_high) AS security_new_high, sum(secrets_new) AS secrets_new,
  count_if(extra_files > 0) AS trials_with_extra_files
FROM latest
