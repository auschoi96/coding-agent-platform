# more-itertools/more-itertools-pr1200

Made from https://github.com/more-itertools/more-itertools/pull/1200 (merged as c2859de7ae7b791b77c33462a58f81f9a4d9d5d6), MIT.

- **Agent:** gets `instruction.md` and the repository at 8ff2d60e1462a6857f5a9b153d7be474f82da8b5 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
