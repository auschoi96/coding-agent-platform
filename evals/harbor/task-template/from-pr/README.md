# {{ORG}}/{{REPO_NAME}}-pr{{PR}}

Made from {{PR_URL}} (merged as {{MERGE_SHA}}), {{LICENSE}}.

- **Agent:** gets `instruction.md` and the repository at {{BASE_SHA}} in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of {{TEST_FILES}}; `tests/verify.sh`
  copies them over the agent's `/app` and runs them with `tests/run_tests.py` ({{TEST_RUNNER}}: `{{TESTS}}`). Reward 1 if every test in
  `tests/expected_tests.json` passes and none fails; the exit code doesn't count, a module the agent adds can't stand in for the
  real runner or standard library, and a runner that would load from `/app` scores 0 with `integrity` 0. Before the run it checks that the agent left the rest of the test setup alone (helpers,
  data or `__init__.py` beside those files, and {{LANGUAGE}}'s setup files (the rules in `tests/verify.sh`), against the image's
  `/opt/cap-base.sha256`); if not, reward 0 and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent
  versions to `/logs/verifier/quality/` for the eval Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle {{ORACLE_RESULT}}, nop {{NOP_RESULT}} ({{CHECK_RUN}}).
