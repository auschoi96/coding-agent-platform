# more-itertools/more-itertools-pr1088

Made from https://github.com/more-itertools/more-itertools/pull/1088 (merged as 22cf656cc0458cfcee2286c0a02369da000023ad), MIT.

- **Agent:** gets `instruction.md` and the repository at 55fcdd8013baff9d2f5b3ab890904a0964fb61df in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
