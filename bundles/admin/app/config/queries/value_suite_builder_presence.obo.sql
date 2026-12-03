-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Presence and OBO-readability check for optional E7 Value-Suite Builder status tables.
SELECT table_name
FROM IDENTIFIER(:catalog || '.information_schema.tables')
WHERE table_schema = 'cap_evals'
  AND table_name IN ('value_sample_draws', 'session_review', 'harbor_gate_results')
