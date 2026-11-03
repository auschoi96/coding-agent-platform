# more-itertools/more-itertools-pr1309

Made from https://github.com/more-itertools/more-itertools/pull/1309 (merged as 67fcf640477c78605580f5ee703a54c73c1e7a8a), MIT.

- **Agent:** gets `instruction.md` and the repository at 1ea82a711c69f590054987b5cb194157f8ce8ac4 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
