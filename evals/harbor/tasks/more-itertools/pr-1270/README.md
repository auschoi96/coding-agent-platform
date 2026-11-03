# more-itertools/more-itertools-pr1270

Made from https://github.com/more-itertools/more-itertools/pull/1270 (merged as cd47ab22e88241688ddc45f0c9e925ea3f50329d), MIT.

- **Agent:** gets `instruction.md` and the repository at aaa9b5581f5f62b3d9dfb95bde609b7b0b486d5b in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
