-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- The nightly canary's latest gate verdict per harness. The gate appends a row per run; a repaired gate adds a newer one. Only the last 7
-- days, so a harness whose nightly stopped (Codex, while its evals are paused) drops out instead of showing its last verdict forever. As
-- shipped only (variant IS NULL): a control or candidate run isn't the canary.
SELECT harness, model, run_id, verdict, reasons, mde, pass_at_1, baseline_pass_at_1, delta, valid_trials, excluded_trials, gated_at
FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')
WHERE trigger = 'periodic' AND variant IS NULL AND gated_at >= current_timestamp() - INTERVAL 7 DAYS
QUALIFY row_number() OVER (PARTITION BY harness ORDER BY gated_at DESC) = 1
ORDER BY harness
