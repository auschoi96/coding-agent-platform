# more-itertools/more-itertools-pr1261

Made from https://github.com/more-itertools/more-itertools/pull/1261 (merged as 926acab4ae876eea0697a885996efdf3a32bf0ac), MIT.

- **Agent:** gets `instruction.md` and the repository at b656ecc0a64e328549a9858af1c4b609f9922b07 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
