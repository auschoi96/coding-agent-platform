-- @param catalog STRING
-- Configuration-version fingerprint and first-sighting name computed directly from cap_evals.harbor_trials
-- (no new table; zero prompts/transcripts/PII). Fingerprint covers all 10 fields:
-- harness, harness_version, model, configured_primary_model, reasoning_effort,
-- skills, mcp_servers, policy_digest, variant, kit_commit.
-- Naming is content-based (per fingerprint, never diff-based against one baseline) with
-- deterministic short-hash disambiguation so distinct fingerprints never share a name.
WITH latest_gate AS (
  SELECT
    run_id,
    COALESCE(NULLIF(TRIM(try_element_at(labels, 'card.comparison')), ''), run_id) AS measurement_id,
    try_element_at(labels, 'card.arm') AS card_arm,
    try_element_at(labels, 'card.verdict') AS card_verdict,
    verdict
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
  QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1
),
trial_runs AS (
  SELECT
    t.run_id AS run_id,
    COALESCE(MAX(NULLIF(TRIM(t.harness), '')), '') AS harness,
    COALESCE(MAX(NULLIF(TRIM(t.harness_version), '')), '') AS harness_version,
    COALESCE(MAX(NULLIF(TRIM(t.model), '')), '') AS model,
    COALESCE(MAX(NULLIF(TRIM(try_element_at(t.labels, 'configured_primary_model')), '')), '') AS configured_primary_model,
    COALESCE(MAX(NULLIF(TRIM(t.reasoning_effort), '')), '') AS reasoning_effort,
    COALESCE(
      MAX(array_sort(COALESCE(t.skills, CAST(ARRAY() AS ARRAY<STRING>)))),
      CAST(ARRAY() AS ARRAY<STRING>)
    ) AS skills,
    COALESCE(
      MAX(array_sort(COALESCE(t.mcp_servers, CAST(ARRAY() AS ARRAY<STRING>)))),
      CAST(ARRAY() AS ARRAY<STRING>)
    ) AS mcp_servers,
    COALESCE(MAX(NULLIF(TRIM(t.policy_digest), '')), '') AS policy_digest,
    COALESCE(MAX(NULLIF(TRIM(t.variant), '')), '') AS variant,
    COALESCE(MAX(NULLIF(TRIM(t.kit_commit), '')), '') AS kit_commit,
    MAX(NULLIF(TRIM(t.suite_digest), '')) AS suite_digest,
    MIN(COALESCE(t.started_at, t.recorded_at)) AS run_started_at
  FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t
  WHERE LOWER(COALESCE(t.harness, '')) NOT IN ('oracle', 'nop')
  GROUP BY t.run_id
),
fingerprinted AS (
  SELECT
    tr.run_id,
    tr.harness,
    tr.harness_version,
    tr.model,
    tr.configured_primary_model,
    tr.reasoning_effort,
    tr.skills,
    tr.mcp_servers,
    tr.policy_digest,
    tr.variant,
    tr.kit_commit,
    tr.suite_digest,
    tr.run_started_at,
    COALESCE(lg.measurement_id, tr.run_id) AS measurement_id,
    (
      LOWER(COALESCE(lg.card_arm, '')) = 'current'
      OR (
        lg.run_id = lg.measurement_id
        AND LOWER(COALESCE(lg.verdict, '')) = 'no_baseline'
      )
    ) AS is_reference,
    sha2(
      to_json(
        named_struct(
          'harness', tr.harness,
          'harness_version', tr.harness_version,
          'model', tr.model,
          'configured_primary_model', tr.configured_primary_model,
          'reasoning_effort', tr.reasoning_effort,
          'skills', tr.skills,
          'mcp_servers', tr.mcp_servers,
          'policy_digest', tr.policy_digest,
          'variant', tr.variant,
          'kit_commit', tr.kit_commit
        )
      ),
      256
    ) AS config_fingerprint
  FROM trial_runs tr
  LEFT JOIN latest_gate lg ON lg.run_id = tr.run_id
),
first_sightings AS (
  SELECT
    config_fingerprint,
    MIN(run_started_at) AS first_seen_at,
    date_format(MIN(run_started_at), 'MMM d') AS first_seen_date,
    COUNT(DISTINCT measurement_id) AS measurement_count,
    ANY_VALUE(harness) AS harness,
    ANY_VALUE(model) AS model,
    ANY_VALUE(configured_primary_model) AS configured_primary_model,
    ANY_VALUE(reasoning_effort) AS reasoning_effort,
    ANY_VALUE(skills) AS skills,
    ANY_VALUE(mcp_servers) AS mcp_servers,
    ANY_VALUE(variant) AS variant
  FROM fingerprinted
  GROUP BY config_fingerprint
),
fingerprint_base_names AS (
  SELECT
    config_fingerprint,
    first_seen_at,
    first_seen_date,
    measurement_count,
    concat(
      concat_ws(
        ' · ',
        CASE LOWER(harness)
          WHEN 'claude-code' THEN 'Claude Code'
          WHEN 'codex' THEN 'Codex'
          WHEN 'gemini-cli' THEN 'Gemini CLI'
          WHEN 'cursor-agent' THEN 'Cursor Agent'
          WHEN 'copilot-cli' THEN 'Copilot CLI'
          WHEN 'opencode' THEN 'OpenCode'
          WHEN 'kilo' THEN 'Kilo'
          WHEN 'pi' THEN 'Pi'
          ELSE COALESCE(NULLIF(harness, ''), 'Unknown harness')
        END,
        COALESCE(
          NULLIF(element_at(split(configured_primary_model, '/'), -1), ''),
          NULLIF(element_at(split(model, '\\.'), -1), ''),
          'Unknown model'
        ),
        first_seen_date
      ),
      CASE
        WHEN size(
          filter(
            ARRAY(
              CASE
                WHEN size(skills) > 0
                THEN concat_ws(', ', transform(skills, sk -> split(sk, '@')[0]))
              END,
              CASE
                WHEN reasoning_effort <> ''
                  AND LOWER(reasoning_effort) NOT IN ('default', 'medium')
                THEN concat('reasoning:', reasoning_effort)
              END,
              CASE
                WHEN variant <> ''
                  AND LOWER(variant) <> 'default'
                  AND NOT (size(skills) > 0 AND LOWER(variant) LIKE 'arm:%')
                THEN variant
              END
            ),
            x -> x IS NOT NULL AND x <> ''
          )
        ) > 0
        THEN concat(
          ' + ',
          concat_ws(
            ', ',
            filter(
              ARRAY(
                CASE
                  WHEN size(skills) > 0
                  THEN concat_ws(', ', transform(skills, sk -> split(sk, '@')[0]))
                END,
                CASE
                  WHEN reasoning_effort <> ''
                    AND LOWER(reasoning_effort) NOT IN ('default', 'medium')
                  THEN concat('reasoning:', reasoning_effort)
                END,
                CASE
                  WHEN variant <> ''
                    AND LOWER(variant) <> 'default'
                    AND NOT (size(skills) > 0 AND LOWER(variant) LIKE 'arm:%')
                  THEN variant
                END
              ),
              x -> x IS NOT NULL AND x <> ''
            )
          )
        )
        ELSE ''
      END
    ) AS base_version_name
  FROM first_sightings
),
fingerprint_named AS (
  SELECT
    config_fingerprint,
    first_seen_at,
    first_seen_date,
    measurement_count,
    CASE
      WHEN COUNT(*) OVER (PARTITION BY base_version_name) > 1
      THEN concat(base_version_name, ' · #', substr(config_fingerprint, 1, 6))
      ELSE base_version_name
    END AS config_version_name
  FROM fingerprint_base_names
),
ref_arms AS (
  SELECT
    measurement_id,
    config_fingerprint,
    harness,
    harness_version,
    model,
    configured_primary_model,
    reasoning_effort,
    skills,
    mcp_servers,
    policy_digest,
    variant,
    kit_commit
  FROM fingerprinted
  WHERE is_reference = true
  QUALIFY row_number() OVER (PARTITION BY measurement_id ORDER BY run_started_at ASC, run_id ASC) = 1
)
SELECT
  f.run_id,
  f.measurement_id,
  f.is_reference,
  f.config_fingerprint,
  fn.first_seen_at,
  fn.first_seen_date,
  fn.measurement_count,
  f.suite_digest,
  f.run_started_at,
  f.harness,
  f.harness_version,
  f.model,
  f.configured_primary_model,
  f.reasoning_effort,
  f.skills,
  f.mcp_servers,
  f.policy_digest,
  f.variant,
  f.kit_commit,
  ra.config_fingerprint AS baseline_config_fingerprint,
  CASE
    WHEN f.is_reference = true OR ra.measurement_id IS NULL THEN CAST(ARRAY() AS ARRAY<STRING>)
    ELSE filter(
      ARRAY(
        CASE WHEN f.harness <> ra.harness THEN 'harness' END,
        CASE WHEN f.harness_version <> ra.harness_version THEN 'harness_version' END,
        CASE WHEN f.model <> ra.model THEN 'model' END,
        CASE WHEN f.configured_primary_model <> ra.configured_primary_model THEN 'configured_primary_model' END,
        CASE WHEN f.reasoning_effort <> ra.reasoning_effort THEN 'reasoning_effort' END,
        CASE WHEN f.skills <> ra.skills THEN 'skills' END,
        CASE WHEN f.mcp_servers <> ra.mcp_servers THEN 'mcp_servers' END,
        CASE WHEN f.policy_digest <> ra.policy_digest THEN 'policy_digest' END,
        CASE WHEN f.variant <> ra.variant THEN 'variant' END,
        CASE WHEN f.kit_commit <> ra.kit_commit THEN 'kit_commit' END
      ),
      x -> x IS NOT NULL
    )
  END AS diff_fields,
  fn.config_version_name
FROM fingerprinted f
INNER JOIN fingerprint_named fn ON fn.config_fingerprint = f.config_fingerprint
LEFT JOIN ref_arms ra ON ra.measurement_id = f.measurement_id
ORDER BY f.run_started_at DESC, f.run_id DESC
LIMIT 2000
