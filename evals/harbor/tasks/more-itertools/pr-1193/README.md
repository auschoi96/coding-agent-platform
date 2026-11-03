# more-itertools/more-itertools-pr1193

Made from https://github.com/more-itertools/more-itertools/pull/1193 (merged as b363d6b82c7082db647bd350560fca5e1d724a16), MIT.

- **Agent:** gets `instruction.md` and the repository at 5d946b3590bfe92f1465c1b9b9830dd434745c84 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
