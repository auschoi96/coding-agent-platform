# {{ORG}}/{{REPO_NAME}}-pr{{PR}}

Made from {{PR_URL}} (merged as {{MERGE_SHA}}), {{LICENSE}}.

- **Agent:** gets `instruction.md` and the repository at {{BASE_SHA}} in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of {{TEST_FILES}}; `tests/test.sh` copies them
  over the agent's `/app` and runs `{{TEST_COMMAND}}`. Reward 1 if they all pass.
  Before that it checks that the agent left the rest of the test setup alone (helpers, data or `__init__.py` beside those files, any
  `conftest.py`, `sitecustomize.py`, `usercustomize.py` or `.pth` file, against the image's `/opt/cap-base.sha256`); if not, reward 0
  and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent versions to `/logs/verifier/quality/` for the eval
  Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle {{ORACLE_RESULT}}, nop {{NOP_RESULT}} ({{CHECK_RUN}}).
