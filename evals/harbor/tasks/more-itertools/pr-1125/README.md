# more-itertools/more-itertools-pr1125

Made from https://github.com/more-itertools/more-itertools/pull/1125 (merged as c0ed9d187906d202b9276a0750b3c377584cb75f), MIT.

- **Agent:** gets `instruction.md` and the repository at fdbd43c569feb4388302ddee0551d18edd39fadc in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0 (Databricks, 2026-11-03: oracle run `642788993155467`, nop run `867095538951662`).
