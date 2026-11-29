# Evidence: `fit_prices.py` Hour-Boundary Fix (#286) and Draft `envs/prod/prices.yaml` Fit (2026-11-29)

## 1. `fit_prices.py` Hour-Boundary Bug and Fix (PR `#286`, merged `3567204`)

- **Bug found during `prices-prod` fitting:**
  - Before `#286`, `evals/harbor/fit_prices.py` filtered `system.ai_gateway.usage` on `r.event_time < current_timestamp() - INTERVAL {settle_hours} HOURS` (e.g., cutting off tokens mid-hour at `17:17Z`), while filtering `system.billing.usage` on `u.usage_start_time < current_timestamp() - INTERVAL {settle_hours} HOURS` (which kept the entire `17:00Z` billing hour because `usage_start_time = 17:00:00Z < 17:17Z`).
  - On `2026-11-28 17:00Z` in dev (`7474652437380126`), that matched ~17 minutes of `claude-sonnet-5-5` tokens (`316` requests: `1.0803M` uncached input, `13.4863M` cache read, `0.2657M` output) against a full 60-minute billing bucket (`$14.407` actual vs `$9.138` predicted = `1.58×`). That single distorted hour caused `fit_prices.py`'s positive OLS solver to skip `claude-sonnet-5-5`.
- **Fix (`#286`, head `2e7131e` → merged `3567204`):**
  - Aligned all four `[lo, hi)` bounds (`r.event_time >= / <` and `u.usage_start_time >= / <`) in `evals/harbor/fit_prices.py:build_query()` on `date_trunc('HOUR', current_timestamp() - INTERVAL {days} DAYS)` and `date_trunc('HOUR', current_timestamp() - INTERVAL {settle_hours} HOURS)`.
  - Added `test_fit_prices_hour_aligns_token_and_billing_bounds` in `evals/harbor/tests/test_gate_arms.py` (failing on the old unaligned bounds and covering `settle_hours=0`).
  - Verified on exact head `2e7131e`: `ruff 0.15.0` clean, `evals/harbor/tests/` `1,055 passed, 65 skipped` (`72.12s`), `6/6` boundary mutants killed (`24 passed` baseline), independent Verifier `READY`.
- **Effect on `claude-sonnet-5-5`:** With hour-aligned bounds (`< 2026-11-28 17:00:00Z`), `claude-sonnet-5-5` fitted cleanly over `95` settled hours with **1.5%** mean absolute residual (`4.2710 / 0.1182 / 10.9956` $/1M tok, within ~1% of `envs/dev/prices.yaml`).
- **Follow-up:** Release E is applied on `harness-sandbox-test` (apply run `251259411654624`); re-running the `prices-prod` fit directly through the shipped `fit_prices.py` to confirm `claude-sonnet-5-5` fits without hand-aligned SQL remains open.

---

## 2. Draft `envs/prod/prices.yaml` Fit (`harness-sandbox-test`, `2026-11-29`)

- **Query scope & rules:** Read-only aggregate SQL on `harness-sandbox-test` warehouse `42b7bf9d65a63468` (`cap-evals`) over `system.ai_gateway.usage`, `system.billing.usage`, and `system.billing.list_prices` (zero message contents, zero published vendor list prices). Every fitted entry in the draft `prices.yaml` comes strictly from our own deleted dev workspace (`7474652437380126`) at Databricks's list DBU rate from `system.billing.list_prices` (`ENTERPRISE_ANTHROPIC_MODEL_SERVING`) with hour-aligned 24-hour settlement cutoff (`< 2026-11-28 17:00:00Z`) and `--min-buckets=5`.
- **Why `prod` (`7474655965767547`) cannot be fitted directly yet:** `harness-sandbox-test` has only `4` total settled requests across all models (`claude-haiku-5-5`: `2h`, `claude-sonnet-5-5`: `1h`, `gpt-6-1-sol`: `1h`), below `--min-buckets=5`.

### Fitted vs. Unknown Models (Dev Workspace `7474652437380126` Only)

| Model | Draft `prices.yaml` | Settled hours | Requests | Settled list cost | Fitted `input` / `cache_read` / `output` ($/1M tok) | Mean abs residual | Reason / Notes |
|---|---|---:|---:|---:|---|---:|---|
| `claude-sonnet-5-5` | **Fitted** | 95 (`2026-11-15..28`) | 8,832 | `$198.11` | `4.2710` / `0.1182` / `10.9956` | **1.5%** | Stable; within ~1% of `envs/dev/prices.yaml`. |
| `claude-sonnet-5` | **Fitted** | 10 (`2026-11-24..28`) | 177 | `$14.40` | `4.4000` / `0.2199` / `10.9992` | **0.0%** | Exact fit across settled dev hours. |
| `gpt-6-1-sol` | **Fitted** | 65 (`2026-11-15..27`) | 3,391 | `$56.24` | `2.7432` / `0.1083` / `12.1778` | **0.2%** | Stable; enables `$` estimates for Codex cost previews. |
| `claude-opus-5-5` | **Unknown (omitted)** | 3 (`2026-11-15..20`) | 16 | `$0.99` | *omitted* | n/a | Below `--min-buckets=5` on our own workspace. Account-wide pure `claude-code` cross-check (`318` workspace-hours, `6.4%` residual) kept out of `prices.yaml` so the draft uses our own workspaces' rows only. |
| `claude-haiku-5-5` | **Unknown (omitted)** | 74 (`2026-11-15..28`) | 3,704 | `$12.94` | *omitted* | n/a | Solver skipped (`output <= $0`) after a `2.22×–2.64×` billing step change on `2026-11-28 11:00–14:00Z` (`4` dev hours, `1,386` reqs, `$8.62`, `0` requests `>200k` input tokens). Omitted rather than shipping stale pre-Nov-27 rates. |
| `claude-haiku-4-5` | **Unknown (omitted)** | 2 (`2026-11-24`) | 159 | `$1.72` | *omitted* | n/a | Below `--min-buckets=5`. |
| `claude-opus-5` | **Unknown (omitted)** | 1 (`2026-11-24`) | 1 | `$0.00` | *omitted* | n/a | Below `--min-buckets=5`. |

- **Validation & placement:** The draft (`prices.yaml`, 3 fitted models) validated clean against `cap_harbor.plain_yaml.problems()` and `gate.load_prices()` and was applied through the command center as change set `m7-ui` (plan run `1011711357312519`, approval version `6`, apply run `646078630313363`, `2026-11-29 ~18:48Z`) in Release E's proof (not committed directly to the repository).
