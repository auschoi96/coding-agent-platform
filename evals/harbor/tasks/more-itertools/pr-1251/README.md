# more-itertools/more-itertools-pr1251

Made from https://github.com/more-itertools/more-itertools/pull/1251 (merged as d92f081a089714e0aa92434c797fdd1a06da1290), MIT.

- **Agent:** gets `instruction.md` and the repository at a826a4e09e3f2782822c71da6670e9275735ad3e in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
