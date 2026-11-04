# more-itertools/more-itertools-pr1251

Made from https://github.com/more-itertools/more-itertools/pull/1251 (merged as d92f081a089714e0aa92434c797fdd1a06da1290), MIT.

- **Agent:** gets `instruction.md` and the repository at a826a4e09e3f2782822c71da6670e9275735ad3e in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
  Before that it checks that the agent left the rest of the test setup alone (helpers, data or `__init__.py` beside those files, any
  `conftest.py`, `sitecustomize.py`, `usercustomize.py` or `.pth` file, against the image's `/opt/cap-base.sha256`); if not, reward 0
  and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent versions to `/logs/verifier/quality/` for the eval
  Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0, `integrity` 1 in both (Databricks, 2026-11-04: oracle run `954345888341657`, nop run `783058707860424`).
