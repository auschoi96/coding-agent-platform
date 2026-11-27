# `from-session-proof` (Databricks Sandbox 3-point proof fixtures for `#229`)

Minimal dev-only fixture pair (`evals/kit-tests/`, never shipped to adopter wheels) used to prove `evals/harbor/task-template/from-session/` inside real Databricks Sandboxes with zero model tokens:

- **`good/` (`cap/from-session-proof-good`):** rendered directly from `evals/harbor/task-template/from-session/` (verbatim `Dockerfile`, `tests/verify.sh`, `tests/run_tests.py`, with `environment/base/tests/__init__.py`, `tests/hidden/tests/test_pricing.py`, and `tests/test.sh` setting `CAP_TESTS="tests.test_pricing"` so the Databricks Sandbox proof exercises the `tests.*` package import path against Sandbox site-packages shadowing). Its `solution/solve.sh` implements exact `Decimal` half-up cent parsing (`reward = 1.0`, `integrity = 1.0`).
- **`weak/` (`cap/from-session-proof-weak`):** byte-identical `environment/`, `tests/`, and `instruction.md`, except `solution/solve.sh` equals `good/solution/weak.sh` (uses binary `float` + `round()`, which fails the hidden decimal half-up edge cases). This sibling exists so Harbor's `--agent oracle` can execute the weak solution on Databricks Sandboxes without modifying Harbor (`reward = 0.0`, `integrity = 1.0`).
- **`nop`:** running `good/` with `--agent nop` tests the unmodified base workspace (`reward = 0.0`, `integrity = 1.0`).

## Running on Databricks (3 separate one-time submits, 0 model tokens)
Per `AGENTS.md`, run each Harbor task in its own one-time `databricks jobs submit` (sharing one serverless Job across parallel Harbor tasks can hit `PermissionError` on `/tmp/harbor-jobs/...`). Local `evals/kit-tests` tasks run via `--suite` (Harbor's `-t` is for registry tasks only):
1. `proof-pr4-good-<ts>`: `--suite ../kit-tests/tasks/from-session-proof/good.yaml --agent oracle`
2. `proof-pr4-weak-<ts>`: `--suite ../kit-tests/tasks/from-session-proof/weak.yaml --agent oracle`
3. `proof-pr4-nop-<ts>`: `--suite ../kit-tests/tasks/from-session-proof/good.yaml --agent nop`

Omit `--results-table` and `--kit-commit` so zero rows are written to append-only eval tables (`harbor_trials`, `harbor_integrity`, `harbor_quality`, `harbor_gate_results`). Non-`job-*` run IDs are also ignored by `cap-record-trials`; anyone running `integrity.py` manually must always pass explicit `--run-ids`.
