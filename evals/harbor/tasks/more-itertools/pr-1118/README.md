# more-itertools/more-itertools-pr1118

Made from https://github.com/more-itertools/more-itertools/pull/1118 (merged as f2bd64cea7c9a92e4c1fae0be9a1271f6a3fbfb9), MIT.

- **Agent:** gets `instruction.md` and the repository at b110a77364ec0ed5bb06194b591f97a54591dbc9 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_recipes.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_recipes`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
