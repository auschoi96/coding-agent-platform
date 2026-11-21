# more-itertools/more-itertools-pr1128

Made from https://github.com/more-itertools/more-itertools/pull/1128 (merged as 3bbe636e23bdfa359d80e6851e0c37abbc860d4c), MIT.

- **Agent:** gets `instruction.md` and the repository at 1c21c3ae9c7991b73044fe16807b70d1cac61e0b in `/app` (no history; one fresh commit).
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
