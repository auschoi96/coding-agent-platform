# more-itertools/more-itertools-pr1279

Made from https://github.com/more-itertools/more-itertools/pull/1279 (merged as b2f3aff7633057d234ec9186c18a53f4df306d08), MIT.

- **Agent:** gets `instruction.md` and the repository at 4ebeea3e569388911a0bec740092f3cf996d79f3 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
