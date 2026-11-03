# more-itertools/more-itertools-pr1082

Made from https://github.com/more-itertools/more-itertools/pull/1082 (merged as 5a1d64d1915df11481dcd31ffaf7165419064116), MIT.

- **Agent:** gets `instruction.md` and the repository at aa8c480086052d4c2a64490d3214e67b7c6e674b in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
