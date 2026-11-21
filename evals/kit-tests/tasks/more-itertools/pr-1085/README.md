# more-itertools/more-itertools-pr1085

Made from https://github.com/more-itertools/more-itertools/pull/1085 (merged as da2457e66b17da2859078770079ed3efb284cd0d), MIT.

- **Agent:** gets `instruction.md` and the repository at e1c36c297359dd6790f9c37f93b828b0fabbae7f in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
  Before that it checks that the agent left the rest of the test setup alone (helpers, data or `__init__.py` beside those files, and
  Python's setup files (the rules in `tests/test.sh`), against the image's `/opt/cap-base.sha256`); if not, reward 0
  and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent versions to `/logs/verifier/quality/` for the eval
  Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0, `integrity` 1 in both (Databricks, 2026-11-19: oracle run `187441637283345`, nop run `633143646790495`).
