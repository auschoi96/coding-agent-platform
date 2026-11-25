-- @param catalog STRING = austin_choi_coding_agent_sandbox
-- Whether the integrity-review queue's MLflow dataset exists yet. The review task creates it when it first queues a trial
-- (evals/harbor/cap_harbor/review.py), and review_pending fails until then, so the pages ask this first.
SELECT count(*) AS present
FROM IDENTIFIER(:catalog || '.information_schema.tables')
WHERE table_schema = 'cap_evals' AND table_name = 'integrity_review'
