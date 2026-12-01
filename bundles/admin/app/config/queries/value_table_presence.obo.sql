-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Presence check for optional cap_evals tables so Value.tsx gates autoStart instead of guessing from 'Query execution failed'.
SELECT table_name
FROM IDENTIFIER(:catalog || '.information_schema.tables')
WHERE table_schema = 'cap_evals'
  AND table_name IN ('session_review', 'custom_metrics', 'harbor_gate_results', 'benchmark_examples')
