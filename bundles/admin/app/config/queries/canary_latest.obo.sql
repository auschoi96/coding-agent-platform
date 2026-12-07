-- @param catalog STRING
-- The nightly canary's latest gate verdict per harness. The gate appends a row per run; a repaired gate adds a newer one. Only the last 7
-- days, so a harness whose nightly stopped (Codex, while its evals are paused) drops out instead of showing its last verdict forever. As
-- shipped only (variant IS NULL): a control or candidate run isn't the canary.
SELECT harness, model, run_id, verdict, reasons, mde, pass_at_1, baseline_pass_at_1, delta, valid_trials, excluded_trials, gated_at,
  try_element_at(labels, 'card.verdict') AS card_verdict,
  try_element_at(labels, 'card.better') AS card_better,
  try_element_at(labels, 'card.costs_more') AS card_costs_more,
  try_element_at(labels, 'card.margin') AS card_margin,
  try_element_at(labels, 'card.incomplete_kinds') AS card_incomplete_kinds,
  try_element_at(labels, 'card.mcp_replay') AS card_mcp_replay,
  try_element_at(labels, 'card.fallback') AS card_fallback,
  CASE
    WHEN work_types IS NULL OR trim(work_types) = '' OR trim(work_types) = '{}' THEN 'unweighted'
    WHEN get_json_object(work_types, '$._weighted.pass_at_1_basis') = 'unweighted' THEN 'unweighted'
    ELSE 'weighted_legacy'
  END AS pass_at_1_basis
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
WHERE trigger = 'periodic' AND variant IS NULL AND gated_at >= current_timestamp() - INTERVAL 7 DAYS
QUALIFY row_number() OVER (PARTITION BY harness ORDER BY gated_at DESC) = 1
ORDER BY harness
