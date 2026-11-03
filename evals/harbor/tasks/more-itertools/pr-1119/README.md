# more-itertools/more-itertools-pr1119

Made from https://github.com/more-itertools/more-itertools/pull/1119 (merged as 881095e4b2041f9c32bb714cf53d7a193232c4b1), MIT.

- **Agent:** gets `instruction.md` and the repository at 6b32fbfba127d6b4aaf57d6b254b2ab5fc80ae76 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`, `tests/test_recipes.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more tests.test_recipes`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
