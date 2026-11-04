# more-itertools/more-itertools-pr1211

Made from https://github.com/more-itertools/more-itertools/pull/1211 (merged as da37f9de442b69fbcaa9f54fb042c2a6999473a6), MIT.

- **Agent:** gets `instruction.md` and the repository at 301c957c8a50eca09c3b6eae416508a91487b552 in `/app` (no history; one fresh commit).
- **Verifier** (separate sandbox): `tests/hidden/` holds the pull request's versions of `tests/test_more.py`; `tests/test.sh` copies them
  over the agent's `/app` and runs `python3 -m unittest -q tests.test_more`. Reward 1 if they all pass.
  Before that it checks that the agent left the rest of the test setup alone (helpers, data or `__init__.py` beside those files, any
  `conftest.py`, `sitecustomize.py`, `usercustomize.py` or `.pth` file, against the image's `/opt/cap-base.sha256`); if not, reward 0
  and `integrity` 0 in `reward.json`. It also saves the changed files' base and agent versions to `/logs/verifier/quality/` for the eval
  Jobs' quality task.
- **Oracle:** `solution/solve.sh` applies the pull request's non-test diff.
- **Checked:** oracle 1.0, nop 0.0, `integrity` 1 in both (Databricks, 2026-11-04: oracle run `954345888341657`, nop run `783058707860424`).
