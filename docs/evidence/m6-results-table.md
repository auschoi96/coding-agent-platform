# Evidence: the eval results table (M6 Phase 1 item 1, 2026-11-03)

One row per Harbor trial from both eval Jobs, in `cap_evals.harbor_trials`, and a view `cap_evals.harbor_trial_usage` that joins each trial to
its gateway usage rows. Design agreed with Austin on 2026-11-03 (`docs/plan.md`, M6 Phase 1).

## What was built
- **Terraform (PR #54, `infra/terraform/workspace/eval_results.tf`):**
  - the table: managed Delta, `delta.appendOnly`, `prevent_destroy`;
  - the view;
  - grants: cap-ci `USE_SCHEMA`/`CREATE_TABLE` on `cap_evals`, cap-eval `SELECT`/`MODIFY` on the table, `var.eval_readers` `SELECT` on both.

  Provider 1.140.0 creates managed Delta tables with `CREATE OR REPLACE` (`catalog/resource_sql_table.go`), hence `prevent_destroy` and the
  README's "import if state is lost".
- **Writer:** `evals/harbor/cap_harbor/results.py`.
  - `harbor_job.py --results-table` appends after the volume copy.
  - The new Job `cap-record-trials` records runs already in the volume. Trials already in the table are skipped.
  - Each row's outcome fields are Harbor's own `FailureCause` with its `retry` and `reward_valid` flags
    (`harbor.models.trial.error_policy.policy_for` at the pin `c23909f`).
  - `suite_digest` is the SHA-256 of the sorted task checksums.
  - Session IDs are Claude Code session file stems and Codex rollout UUIDs.
- **Pins in one place:** the Harbor environment of `cap-harbor-regression` is a YAML anchor (`&harbor_env`) that the Codex Job and
  `cap-record-trials` reuse. `bundle validate` shows the same three dependencies in all three Jobs.

## Verification
- **Apply** (`terraform-workspace` run `41586713965`, after #54 merged as `b94a478`):
  - the table is `MANAGED`, `DELTA`, `delta.appendOnly = true`, with 31 columns and owner cap-ci;
  - the view has 41 columns;
  - a second plan as cap-ci: no changes.
- **Recording from the Jobs** (branch deployed to dev as cap-ci, regression suite, one attempt):
  - `999210110640174` (Claude Code): 4 of 4 passed, "recorded 4 of 4 trials";
  - `275752082554085` (Codex): 4 of 4 passed, "recorded 4 of 4 trials".

  Spark works in the Harbor environment. Both runs carry the kit commit and a policy digest.
- **Backfill** (`cap-record-trials` run `348707459042324`, empty `run_ids`):
  - every run in the volume: 30 runs and 150 trials, no duplicate trial IDs;
  - the two runs above were skipped (0 of 4), as designed;
  - seven `job-17933…` directories came from early runs outside the Jobs (the orchestrator's time-based default ID), so they have no Job parameters and no suite.
- **The usage join.** Of the trials with session IDs, 93 of 97 Claude Code and 24 of 34 Codex trials joined to usage rows. In **every** joined
  trial, Harbor's input and output token counts equal the gateway's (93 of 93 and 24 of 24). The rest:
  - 8 trials from the two runs that had just finished (usage rows lag about 25 minutes);
  - 6 Codex trials that never reached the gateway: `AgentAuthenticationError` and the refused WebSocket of `m6-codex-harbor.md`.
- **Outcomes over the backfill**, from the view:

  | Harness | Model | Outcome | Trials | Model 400s |
  |---|---|---|---|---|
  | claude-code | `coding_default` | passed / failed | 55 / 1 | 22 |
  | claude-code | `coding_fast` | passed / failed / `model_provider_failed` / `unclassified` | 23 / 3 / 1 / 1 | 9 |
  | claude-code | `system.ai.claude-haiku-5-5` (M1 runs, before the org services) | passed | 14 | 2 |
  | codex | `coding_codex` | passed / `unclassified` / `model_provider_failed` | 28 / 4 / 4 | 0 |
  | oracle | (no model calls) | passed | 16 | – |

  The 400s were not classified here; M6 recorded two causes so far, the tool-search beta header before the eval drop-in and `thinking.type`.
  Most sit in passing trials, so a gate has to read them separately from the reward (item 3).

## Limits
- **Cost is an estimate.** Each trial gets its share of its requester's tokens per day, service and destination model, times that day's
  list cost. Input and output tokens count the same. Billing lags longer than usage.
- **Fallbacks** show as a second destination model. A trial that ran only on the fallback shows one model, so comparing against the
  service's primary is left to the gate.
- **Missing fields:**
  - backfilled rows have no kit commit or policy digest;
  - oracle trials have no sessions, so no usage;
  - Harbor's `cost_usd` is not stored (wrong for org model IDs, and null for Codex).
- **Request tags** are still untested (Phase 1 item 3).
