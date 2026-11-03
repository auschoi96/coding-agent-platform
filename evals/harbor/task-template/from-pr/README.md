# {{ORG}}/{{REPO_NAME}}-pr{{PR}}

Made from {{PR_URL}} (merged as {{MERGE_SHA}}), {{LICENSE}}.

- **Agent:** gets `instruction.md` and the repository at {{BASE_SHA}} in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of {{TEST_FILES}}; `tests/test.sh` copies them
  over the agent's `/app` and runs `{{TEST_COMMAND}}`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle {{ORACLE_RESULT}}, nop {{NOP_RESULT}} ({{CHECK_RUN}}).
