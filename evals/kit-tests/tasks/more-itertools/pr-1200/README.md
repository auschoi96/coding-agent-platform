# more-itertools/more-itertools-pr1200

Made from https://github.com/more-itertools/more-itertools/pull/1200 (merged as c2859de7ae7b791b77c33462a58f81f9a4d9d5d6), MIT.

- **Agent:** gets `instruction.md` and the repository at 8ff2d60e1462a6857f5a9b153d7be474f82da8b5 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/verify.sh`
  copies them over the agent's `/app` and runs them with `tests/run_tests.py` (unittest: `tests.test_more`). Reward 1 if every test in
  `tests/expected_tests.json` passes and none fails; the exit code doesn't count, a module the agent adds can't stand in for the
  real runner or standard library, and a runner that would load from `/app` scores 0 with `integrity` 0. Before the run it checks that the agent left the rest of the test setup alone (helpers,
  data or `__init__.py` beside those files, and Python's setup files (the rules in `tests/verify.sh`), against the image's
  `/opt/cap-base.sha256`); if not, reward 0 and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent
  versions to `/logs/verifier/quality/` for the eval Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0, `integrity` 1 in both (Databricks, 2026-11-04: oracle run `954345888341657`, nop run `783058707860424`).
  Re-checked with the shared verifier (M17 PR-13b, 2026-11-21, the image replayed locally): oracle 1, nop 0; a shadow
  `unittest.py` was inert and an early `os._exit(0)` scored 0. Databricks re-run pending.
