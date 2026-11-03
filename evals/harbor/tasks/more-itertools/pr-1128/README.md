# more-itertools/more-itertools-pr1128

Made from https://github.com/more-itertools/more-itertools/pull/1128 (merged as 3bbe636e23bdfa359d80e6851e0c37abbc860d4c), MIT.

- **Agent:** gets `instruction.md` and the repository at 1c21c3ae9c7991b73044fe16807b70d1cac61e0b in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
