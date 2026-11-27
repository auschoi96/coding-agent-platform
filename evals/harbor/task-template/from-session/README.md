# example-org/session-task-example

Distilled from user-provided session export(s) (never auto-pulled from `cap_traces`):
- **Good session:** `replace-with-good-session-export-id`
- **Weak session (optional):** `replace-with-weak-session-export-id-or-none`

## Layout
- **Agent:** gets `instruction.md` and the starting workspace snapshot from `environment/base/` in `/app` (one fresh commit, no history).
- **Verifier** (separate sandbox): `tests/hidden/` holds deterministic tests; `tests/verify.sh` copies them over `/app` and runs them via `tests/run_tests.py` (`unittest` or `pytest`). Reward is `1` only when every test ID in `tests/expected_tests.json` passes, none fail, and `/opt/cap-base.sha256` integrity checks pass. No LLM judges.
- **Solutions & 3-point proof:**
  - `solution/solve.sh` (good reference): must score `reward = 1`, `integrity = 1`.
  - `solution/weak.sh` (optional weak session reproduction): must score `reward < 1` (the proof fails if the weak fixture passes).
  - `nop` (unmodified base workspace): must score `reward = 0`.
- **Checked:** `harbor lint` clean; 3-point proof `good = TBD, weak = TBD, nop = TBD`; Databricks oracle `TBD`, nop `TBD`.
