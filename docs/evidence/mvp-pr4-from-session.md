# MVP PR-4 (`#229`): `task-from-session` Databricks Sandbox 3-Point Proof

- **Date:** 2026-11-27 (`19:25Z`–`19:30Z`)
- **Fixtures:** `evals/kit-tests/tasks/from-session-proof/{good,weak}` (merged in `#233` at `b525643`, deployed to dev in `bundles` run `46056112617`, wheel `/Volumes/austin_choi_coding_agent_sandbox/cap_evals/evals_code/.internal/cap_kit_evals-0.1.0+2eea2a21a24f-py3-none-any.whl`)
- **Template verified:** `evals/harbor/task-template/from-session/` (`Dockerfile`, `tests/verify.sh`, `tests/run_tests.py` byte-identical to template; `environment/base/tests/__init__.py` + `tests/hidden/tests/test_pricing.py` + `CAP_TESTS="tests.test_pricing"` exercising the `tests.*` package import path against Databricks Sandbox `site-packages/tests` shadowing per `#160`).
- **Execution model (per `AGENTS.md`):**
  - **Three separate one-time `databricks jobs submit` runs** (each Harbor task in its own submit to avoid shared-host `/tmp/harbor-jobs/...` `PermissionError`).
  - Triggered via Austin's `--profile harness-deployment` (no other credential), `run_as` `cap-eval` (`6928a414-d702-4592-8a7a-d52d0b5cbae7`), Sandboxes created as `cap-trial` (`579e6b2f-0e06-4181-8433-6b0409faeeee`), `attempts = 1`, `n_concurrent = 1`.
  - **Zero model tokens** (`--agent oracle` and `--agent nop`).
  - **Zero append-only table writes:** omitted `--results-table` and `--kit-commit`, and no `integrity`/`quality`/`gate` tasks ran.

## Results (Real Databricks Sandboxes)

| Point | Suite / Agent | Submit `run_id` | Volume `run_id` / Trial | Harbor runtime | `reward.json` | Verifier summary (`test-stdout.txt`) |
|---|---|---|---|---:|---|---|
| **good** | `good.yaml` / `oracle` | `336245719096246` | `proof-pr4-good-20261127` / `good__fYEJMMN` | `59s` (`250s` total) | `{"reward": 1, "integrity": 1}` | `4 of 4 expected tests passed; 0 failed or errored` (`tests.test_pricing` loaded from `/app/tests/test_pricing.py`) |
| **weak** | `weak.yaml` / `oracle` | `837299271886112` | `proof-pr4-weak-20261127` / `weak__V9NNgAE` | `48s` (`238s` total) | `{"reward": 0, "integrity": 1}` | `3 of 4 expected tests passed; 1 failed` (`tests.test_pricing.TestParsePriceCents.test_half_up_decimal_edge_cases`: `100 != 101`) |
| **nop** | `good.yaml` / `nop` | `846589165064059` | `proof-pr4-nop-20261127` / `good__weDqY9r` | `59s` (`254s` total) | `{"reward": 0, "integrity": 1}` | `1 of 4 expected tests passed; 3 failed or errored` |

## Hygiene Checks
- **Append-only eval tables untouched:** `SELECT COUNT(*) FROM austin_choi_coding_agent_sandbox.cap_evals.harbor_trials WHERE run_id LIKE 'proof-pr4-%'` returned **`0`**.
- **Model spend:** `$0` (`n_input_tokens = null`, `cost_usd = null` on all 3 `result.json` files).
- **Volume hygiene note:** `cap-record-trials` records only `job-*` folders, so `proof-pr4-*` folders in `harbor_runs` stay out of the tables automatically. Anyone running `evals/harbor/cap_harbor/integrity.py` manually must **always pass explicit `--run-ids`**, never the empty "all" mode.

## Conclusion
**PASSED.** `evals/harbor/task-template/from-session/` (`#229`) is proven end-to-end on real Databricks Sandboxes (`good = 1, weak = 0, nop = 0`, all `integrity = 1`, `tests.*` package import path verified against Sandbox `site-packages/tests` shadowing).
