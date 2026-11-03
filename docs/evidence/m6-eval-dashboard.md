# Evidence: eval dashboard and drift alerts, M6 Phase 1 item 5 (2026-11-03)

## Design (Austin, 2026-11-03)
- **Where the verdict comes from: a UC table the gate writes.**
  - `system.mlflow.runs_latest` does carry the gate's verdict: the `gate.verdict` tag and `aggregated_metrics` were there for the earlier gated runs.
  - It has three costs:
    - it is Public Preview;
    - it lagged: at 19:16Z its newest `update_time` in this workspace was 18:38:11Z, while the MLflow API already had the gate tags written at 18:58Z (the docs say "typically within one hour");
    - reading it needs an account-admin grant, and the docs say anyone with it "can view metadata across all MLflow experiments for all workspaces in the account".
  - Austin also suggested copying `runs_latest` into UC. A copy would still read `system.mlflow`, so it keeps both the lag and the grant. The gate's own row already carries the run summary, so there is no copy.
- **Alerts:** a regression verdict, a missing canary, and the infra-error rate.
- **Stable-task rule:** a stable task now counts as broken only when it fails at least 2 valid trials of the run (1 if the run has only 1). Reasoning:
  - At the canary's per-trial pass rate (91 of 92 valid trials in the canary slots), the old rule had one failure flag a stable task by chance about 4.2% of the time per task: 0.99^15 × (1 − 0.99^5).
  - That is about one night in four across the canary's 6 tasks.
  - With 2 failures, the per-task chance falls to about 0.1%. A task that drops to 60% is still caught 2 times in 3.
- **Placement:** `bundles/evals`, because the eval layer is optional and `bundles/telemetry` must not depend on it. Four pages: Canary overview, Tasks, Reliability, Cost and time.

## What changed
- **`infra/terraform/workspace/eval_results.tf` (#61, applied by CI):** the table `cap_evals.harbor_gate_results`.
  - Append-only, `prevent_destroy`, 33 columns.
  - Grants: `cap-eval` `SELECT`/`MODIFY`, `eval_readers` `SELECT`.
  - Read back after the apply: owner `cap-ci`, `delta.appendOnly=true`, grants as listed.
- **`evals/harbor/gate.py`:**
  - After logging to MLflow, it appends one row to `--results-table`. It refuses keys the table lacks, like `results.append`.
  - It records the Job run's trigger type from `--trigger {{job.trigger.type}}`.
  - The stable-task rule above: `STABLE_FAILS = 2`.
  - Fix: `tokens_per_success` added `cache_tokens` on top of `input_tokens`, but Harbor's input count already includes cached tokens (`harbor/models/agent/context.py@c23909f`, `AgentContext.n_input_tokens`: "The number of input tokens used including cache"). On `job-205109921985884` the MLflow metric went from 146,917 to 78,302.
- **`bundles/evals`:**
  - **Job parameters:** both Jobs' `gate` task passes `--results-table` and `--trigger`.
  - **`resources/dashboards.yml` + `src/evals.lvdash.json`:** 7 datasets, 27 widgets, T0's theme, and global filters on day and slot. A slot is harness · model service · suite · effort.
  - **`resources/alerts.yml`:** three alerts on the `cap-evals` warehouse, once a day at 11:00 UTC (`eval_alert_cron`).
    - That time is after the canary's worst-case finish: 07:00 plus the 90 + 15 + 60 minute task timeouts.
    - It wakes the warehouse (5-minute auto-stop) once a day instead of every hour.
  - **New variables:**
    - `alert_email`;
    - `eval_alert_cron`;
    - `eval_alert_window_hours` (24);
    - `canary_missing_hours` (24);
    - `infra_error_rate_max` (0.1);
    - `infra_error_min_trials` (10).
- **`docs/admin-playbook.md`:**
  - two rows in "Watching health";
  - "When an eval alert fires";
  - the new stable-task rule.

## Checks before merge
- **Gate statistics:** the known-answer checks pass (`~/.cap-dev/tmp/test-gate-stats.py`).
  - New cases: 1 failure of 5 on a stable task gives `no_detectable_change`; 2 failures give `regression`.
  - A 1-attempt run with 1 failure flags the task; a 2-attempt run needs both attempts to fail.
  - `ruff check evals/` is clean.
- **The table write, on Databricks.** Two one-time gate-only runs as `cap-eval`, using this branch's `gate.py` uploaded to `/Workspace/Shared/cap-scratch-item5/` (run IDs `598940026094524`, `271029435691975`). Both succeeded and wrote complete rows:

  | Run | Verdict | MDE | Tokens per success | Est. list cost per success | `trigger` |
  |---|---|---|---|---|---|
  | `job-205109921985884` (Claude Code, regression suite) | `no_detectable_change` | 62.6 pts | 78,302 | $0.042 | `one_time` |
  | `job-923165416531488` (Codex, ablation suite) | `no_detectable_change` | 30.6 pts | 298,761 | $0.075 | `one_time` |

  The verdicts and MDEs match the gate's first runs on 2026-11-03 (`m6-nightly-canary.md`).
- **Trigger values:** `{{job.trigger.type}}` gave `one_time` for `jobs submit`, so the values are lowercase as documented. Whether a scheduled run gives `periodic` is checked at the first canary; the canary-missing alert matches `lower(trigger) = 'periodic'`.
- **Every dataset and alert query ran on the live tables as the developer** (`~/.cap-dev/tmp/evals-dash/check.py`):
  - runs: 41 rows;
  - tasks: 211 rows;
  - tasks below 100%: 2 rows;
  - excluded trials: 19 rows;
  - phase times: 843 rows;
  - gate and latest-per-slot: 2 rows after the test runs.
- **Alerts with the default values on 2026-11-03:**
  - regression: 0;
  - canary missing: 0, because there are no nightly rows yet;
  - infra errors: 1. Codex had 12 of 56 trials excluded in the last 24 hours (21%) and Claude Code 2 of 57, so the alert would fire on today's agent-setup timeouts.
- **Bundle:** `bundle-ci.sh evals validate --strict` passed. The plan as `cap-ci` was 8 to add (3 alerts and the dashboard, each with permissions), 2 to change (the two Jobs), 0 to delete.
- **Dashboard JSON:** it parsed. A throwaway draft was created through the Lakeview API in the developer's home: `01f1d7be512f1bf694c9a2726c1a0deb`.

## Open
- **After merge:** fault-test each alert on the deployed objects, read the dashboard as deployed, check the first scheduled canary's `trigger`, and clean up the scratch draft and `/Workspace/Shared/cap-scratch-item5/`.
- **Warehouse access:** dashboard viewers need `CAN_USE` on the `cap-evals` warehouse. The kit grants it only to `cap-eval`; the dev viewer is a workspace admin (`docs/prerequisites-scratch.md`).
