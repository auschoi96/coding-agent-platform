# more-itertools/more-itertools-pr1117

Made from https://github.com/more-itertools/more-itertools/pull/1117 (merged as 6b32fbfba127d6b4aaf57d6b254b2ab5fc80ae76), MIT.

- **Agent:** gets `instruction.md` and the repository at f2bd64cea7c9a92e4c1fae0be9a1271f6a3fbfb9 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`, `tests/test_recipes.py`; `tests/verify.sh`
  copies them over the agent's `/app` and runs them with `tests/run_tests.py` (unittest: `tests.test_more tests.test_recipes`). Reward 1 if every test in
  `tests/expected_tests.json` passes and none fails; the exit code doesn't count, a module the agent adds can't stand in for the
  real runner or standard library, and a runner that would load from `/app` scores 0 with `integrity` 0. Before the run it checks that the agent left the rest of the test setup alone (helpers,
  data or `__init__.py` beside those files, and Python's setup files (the rules in `tests/verify.sh`), against the image's
  `/opt/cap-base.sha256`); if not, reward 0 and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent
  versions to `/logs/verifier/quality/` for the eval Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0, `integrity` 1 in both (Databricks, 2026-11-04: oracle run `954345888341657`, nop run `783058707860424`).
  Re-checked with the shared verifier (M17 PR-13b, 2026-11-21, the image replayed locally): oracle 1, nop 0; a shadow
  `unittest.py` was inert and an early `os._exit(0)` scored 0. Databricks re-run pending.
