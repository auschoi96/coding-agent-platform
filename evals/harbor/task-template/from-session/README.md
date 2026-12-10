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

## Optional Split-Phase Randomized Oracle (A1b)
Tasks with gating collector metrics or anti-cheat randomized grading may add `tests/oracle_eval.py` and `tests/process_boundary.py`:
- **CLI contract (`oracle_eval.py`):** accepts `prepare --inputs-dir <dir> --seed-stdin` (writes ONLY agent-facing inputs; never expected answers) and `grade --inputs-dir <dir> --actual <file> --out <file> --seed-stdin` (recomputes expected answers from seed in memory and writes `{"passed": bool, "metrics": {...}}`).
- **Tier 1 (`CAP_ORACLE_TIER=1`, default, `provenance: "oracle-recomputed"`):** `run_tests.py` (`uid=0`, `PR_SET_DUMPABLE=0`) unlinks `oracle_eval.py` off disk, locks `oracle_priv` and `$logs` to `0700` root, drops the test-runner child to `65534:65534` (`PR_CAPBSET_DROP(19)` + `PR_SET_NO_NEW_PRIVS=1`), sweeps `/proc` survivors in a bounded 10-pass loop (failing closed if pass 1 saw any post-spawn survivor), then runs `oracle_eval.py grade`.
- **Tier 2 (`CAP_ORACLE_TIER=2`, `provenance: "parent-process"`):** the measuring child stays `uid=0` (`PR_SET_DUMPABLE=0`) with zero `/app` modules in `sys.modules` (fail-closed `tier2_tainted`), and hidden tests use `process_boundary.IsolatedGraderSession` to drop ONLY agent grandchildren to `65534:65534`.
- **Seed replay:** `CAP_EVAL_SEED` is refused by default unless `CAP_EVAL_REPLAY=1` is explicitly set (and refused unconditionally when `CAP_GATED_RUN=1`). Real runs always use a fresh CSPRNG seed logged strictly after grading completes.
