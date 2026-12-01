-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Active own-work work_type tags per suite_slug from cap_evals.benchmark_examples (approver-only; Value panel b degrades gracefully if unreadable).
SELECT
  regexp_replace(regexp_replace(suite_goal, '^suites/', ''), '\\.ya?ml$', '') AS suite_slug,
  array_sort(collect_set(work_type)) AS work_types,
  count(*) AS example_count
FROM IDENTIFIER(:catalog || '.cap_evals.benchmark_examples')
WHERE active = true
  AND suite_goal IS NOT NULL
  AND work_type IS NOT NULL
  AND work_type <> ''
GROUP BY regexp_replace(regexp_replace(suite_goal, '^suites/', ''), '\\.ya?ml$', '')
