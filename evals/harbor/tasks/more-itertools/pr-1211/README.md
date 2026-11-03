# more-itertools/more-itertools-pr1211

Made from https://github.com/more-itertools/more-itertools/pull/1211 (merged as da37f9de442b69fbcaa9f54fb042c2a6999473a6), MIT.

- **Agent:** gets `instruction.md` and the repository at 301c957c8a50eca09c3b6eae416508a91487b552 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
