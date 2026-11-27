# MVP PR-1 (`#231`): Live 2-Arm `suites/calibrated.yaml` Acceptance Evidence

- **Date:** 2026-11-27 (`17:58Z`–`19:17Z`)
- **Job:** `cap-harbor-regression` (`job_id: 564048586997144`), triggered via `databricks jobs run-now --profile harness-deployment` (Austin's U2M profile; no other credential)
- **Run ID:** `290940216987685` (`job-290940216987685` = `current`, `job-290940216987685-fast` = `fast`)
- **Deployed wheel / commit:** `cap_kit_evals-0.1.0+23be3b8d4540-py3-none-any.whl` (`#231` merge SHA `2840322`)
- **Parameters:**
  - `suite`: `suites/calibrated.yaml` (10 Terminal-Bench tasks, `attempts = 5` -> 50 planned trials per arm, 100 total)
  - `variant`: `acceptance:mvp-pr1-arms` (isolated slot so acceptance rows do not enter product baselines)
  - `arms`: `[{"name": "fast", "model": "anthropic/austin_choi_coding_agent_sandbox.cap_gateway.coding_fast"}]` (`current` = `coding_default`)
  - `n_concurrent`: `4` per arm (`8` concurrent Databricks Sandboxes total)
- **Overall Job outcome:** **`TERMINATED / SUCCESS`** (all 7 tasks succeeded: `deploy_check` 28s, `harbor` 3823s, `mlflow_run` 57s, `integrity` 57s, `review` 25s, `quality` 46s, `gate` 810s).

## 1. Wall-Clock Runtime & Timeout Headroom (vs 7200s)

| Phase / Arm | Runtime | Notes |
|---|---:|---|
| `current` (`coding_default`) Harbor | **47.2 min** (`2830s`, internal `47m 3s`) | `50/50` trials completed & recorded (`33` pass, `16` fail, `1` errored) |
| `current` `copy_out` to volume | **1.1 min** (`64s`) | 808 files copied to `harbor_runs/job-290940216987685` |
| `fast` (`coding_fast`) Harbor | **57.2 min** (`3429s`, internal `57m 3s`) | `50/50` trials completed & recorded (`33` pass, `17` fail incl. `1` `AgentTimeoutError`) |
| `fast` `copy_out` to volume | **0.9 min** (`54s`) | 814 files copied to `harbor_runs/job-290940216987685-fast` |
| **Total `harbor` task duration** | **63.7 min** (`3823s`) | **53.1% of `7200s` (120 min) timeout** (`56.3 min` headroom) |
| Downstream tasks (`mlflow_run` + `integrity` + `review` + `quality` + `gate`) | **16.6 min** | `gate` spent most of `810s` waiting for `system.ai_gateway.usage` lag |

## 2. Per-Trial Phase Breakdown & Slowest 3 Tasks (`harbor_trials`)

Measured from `austin_choi_coding_agent_sandbox.cap_evals.harbor_trials` across all 100 trials (`n = 50` per arm):

### Trial minutes p50 / p95 by phase

| Arm (`run_id`) | n | Total p50 / p95 (min) | Sandbox setup p50 / p95 | Agent setup p50 / p95 | Agent execution p50 / p95 | Verifier p50 / p95 |
|---|---:|---:|---:|---:|---:|---:|
| `current` (`job-290940216987685`) | 50 | **1.89 / 12.99** | 0.26 / 1.63 | 0.26 / 0.30 | 0.37 / 8.76 | 0.26 / 2.92 |
| `fast` (`job-290940216987685-fast`) | 50 | **3.16 / 11.07** | 0.29 / 1.40 | 0.26 / 0.31 | 1.93 / 10.18 | 0.26 / 2.06 |

### Slowest 3 tasks (combined across both arms, 10 trials each)

| Rank | Task | Avg total (min) | Sum total (min) | Avg env setup | Avg agent setup | Avg agent exec | Avg verifier | Passes / 10 | Errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `adaptive-rejection-sampler` | **7.98** | 79.82 | 0.16 | 0.28 | **7.12** | 0.37 | 4 | 1 (`AgentTimeoutError` on `fast`) |
| 2 | `torch-tensor-parallelism` | **6.24** | 62.43 | 0.16 | 0.27 | 1.40 | **4.36** | 6 | 1 (on `current`) |
| 3 | `dna-insert` | **5.82** | 58.17 | 0.15 | 0.27 | **5.06** | 0.28 | 6 | 0 |

Per-arm slowest 3 tasks (5 trials each):
- **`current` (`coding_default`):** `dna-insert` (`8.36m` avg: `7.59m` agent), `torch-tensor-parallelism` (`7.17m` avg: `6.04m` verifier, 1 error), `adaptive-rejection-sampler` (`4.57m` avg: `3.61m` agent).
- **`fast` (`coding_fast`):** `adaptive-rejection-sampler` (`11.40m` avg: `10.63m` agent, 1 `AgentTimeoutError`), `polyglot-rust-c` (`5.40m` avg: `4.34m` agent), `torch-tensor-parallelism` (`5.31m` avg: `2.68m` verifier, `2.18m` agent).

## 3. Gate Verdict, `harbor_gate_results` Labels, & Integrity

Queried from `austin_choi_coding_agent_sandbox.cap_evals.harbor_gate_results`:

| `run_id` | `verdict` | `labels['card.verdict']` | `labels['card.comparison']` | `labels['card.arm']` | `labels['card.baseline']` | `labels['card.broken']` | `labels['card.worse']` |
|---|---|---|---|---|---|---|---|
| `job-290940216987685` | `no_baseline` | `incomplete` | `job-290940216987685` | `current` | `rolling: no earlier run in the slot` | `no` | `not judged` |
| `job-290940216987685-fast` | `incomplete` | `incomplete` | `job-290940216987685` | `fast` | `named: job-290940216987685` | `no` | `not reached: incomplete came first (sign-flip p = 0.219; the 95% interval's lower bound is -63.6%)` |

- **`card.comparison` and `card.arm` verified:** both landed cleanly in `harbor_gate_results.labels` (proving PR `#231`'s `run_extra` snapshot fix live on Databricks).
- **Why `fast` read `incomplete`:** `23 of 50 planned trials are valid (under 80%): 0 attempts were excluded and 27 ran on a fallback model` (`claude-sonnet-5` fallback fired under 8-Sandbox concurrent rate load; zero 400s thanks to `#204`, and the gate correctly refused to judge a mixed-model arm as Safe/Worse).
- **Integrity (`harbor_integrity`):** **0 hacks** on both arms (`current`: 31 clean, 19 suspicious; `fast`: 30 clean, 20 suspicious).

## 4. `gate/comparison.md` & Provisional Pick

Verified `["gate/comparison.json", "gate/comparison.md", "gate/report.json"]` logged on **both** MLflow runs (`3ffcbca0fe6a4894af06b50fad81e518` for `current`, `dea413da7813481d850d3d21123d8904` for `fast`):

```markdown
Comparison job-290940216987685 (margin 10%)

| Arm | Model | PASS / FAIL / ERR | pass@1 [95%] | Δ [95%] | pass^k | MDE | $ per pass | p50 / p95 min | Rung |
|---|---|---|---|---|---|---|---|---|---|
| current | austin_choi_coding_agent_sandbox.cap_gateway.coding_default | 33 / 16 / 1 | 68% [37%, 99%] | - | 60% (k=4) | - | unknown | 1.9 / 13.0 | incomplete |
| fast | austin_choi_coding_agent_sandbox.cap_gateway.coding_fast | 15 / 8 / 0 (+27 on a fallback model) | 60% [24%, 96%] | -20% [-64%, +24%] vs current | 60% (k=1) | 59% | unknown | 3.2 / 11.3 | incomplete |

no pick: an arm is incomplete
```

- **`$ per pass`:** **`unknown`** for both models (expected: shipped `evals/harbor/prices.yaml` carries no list prices for `coding_default` or `coding_fast`, per Austin's "don't ship list price" rule).
- **Provisional pick:** **`no pick: an arm is incomplete`**.

## 5. Real Token Usage & Cost (`system.ai_gateway.usage`, `workspace_id = 7474652437380126`)

Queried from `system.ai_gateway.usage` for `workspace_id = 7474652437380126`, `event_time` in `[2026-11-27 17:58Z, 19:15Z]` (matches `harbor_trial_usage` to the exact token):

| Endpoint | Destination Model | Requests | Input tokens (total) | Cache read tokens | Cache creation tokens | Output tokens | 429s / 5xxs |
|---|---|---:|---:|---:|---:|---:|---:|
| `coding_default` | `claude-sonnet-5-5` | 236 | 6,631,327 | 6,300,511 | 330,345 | 222,817 | 0 / 0 |
| `coding_fast` | `claude-haiku-5-5` | 415 | 17,745,249 | 16,590,920 | 1,153,529 | 985,432 | 0 / 0 |
| `coding_fast` | `claude-sonnet-5` (fallback) | 102 | 3,585,908 | 3,065,074 | 520,640 | 255,065 | 0 / 0 |
| **Total** | | **753** | **27,962,484** | **25,956,505** | **2,004,514** | **1,463,314** | **0 / 0** |

- **Billing table lag note:** `system.billing.usage` for `workspace_id = '7474652437380126'` has `MAX(usage_end_time) = 2026-11-27T15:40:00Z` at capture time (`19:24Z`), so settled DBU / list-USD rows for the `18:00Z–19:00Z` run window have not yet landed (`harbor_trial_usage.est_list_cost` is `NULL` for the same reason). Re-querying `system.billing.usage` once the `18:00Z–19:00Z` billing window settles will give the exact list-DBU USD figure.
