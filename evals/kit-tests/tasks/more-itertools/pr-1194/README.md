# more-itertools/more-itertools-pr1194

Made from https://github.com/more-itertools/more-itertools/pull/1194 (merged as 586ccc4d5af7263108c0f51386acff27469a28e4), MIT.

- **Agent:** gets `instruction.md` and the repository at fe24c338d8c3264a82cdc2bed49fb156cfd11a86 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_recipes.py`; `tests/verify.sh`
  copies them over the agent's `/app` and runs them with `tests/run_tests.py` (unittest: `tests.test_recipes`). Reward 1 if every test in
  `tests/expected_tests.json` passes and none fails; the exit code doesn't count, a module the agent adds can't stand in for the
  real runner or standard library, and a runner that would load from `/app` scores 0 with `integrity` 0. Before the run it checks that the agent left the rest of the test setup alone (helpers,
  data or `__init__.py` beside those files, and Python's setup files (the rules in `tests/verify.sh`), against the image's
  `/opt/cap-base.sha256`); if not, reward 0 and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent
  versions to `/logs/verifier/quality/` for the eval Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0, `integrity` 1 in both (Databricks, 2026-11-04: oracle run `954345888341657`, nop run `783058707860424`).
  Re-checked with the shared verifier (M17 PR-13b, 2026-11-21, the image replayed locally): oracle 1, nop 0; a shadow
  `unittest.py` was inert and an early `os._exit(0)` scored 0. Databricks re-run pending.
