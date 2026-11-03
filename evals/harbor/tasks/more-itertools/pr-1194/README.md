# more-itertools/more-itertools-pr1194

Made from https://github.com/more-itertools/more-itertools/pull/1194 (merged as 586ccc4d5af7263108c0f51386acff27469a28e4), MIT.

- **Agent:** gets `instruction.md` and the repository at fe24c338d8c3264a82cdc2bed49fb156cfd11a86 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_recipes.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_recipes`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
