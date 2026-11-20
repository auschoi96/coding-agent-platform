# M16 PR-G2a: trials export no live traces, and the results writer refuses pre-inserted rows (2026-11-20)

M16 §2 decision 12 (`docs/plan.md`): no live trace export from trials. Every signal comes from Harbor's saved trajectory, and the
MLflow run per Harbor job stays. This is the first half of PR-G. The second half, trials as `cap-trial`, is PR-G2b.

## What changed
- **`harbor_job.py`:**
  - Claude Code trials no longer get the OTel env: `CLAUDE_CODE_ENABLE_TELEMETRY`, the OTLP exporter settings, `OTEL_LOG_USER_PROMPTS`,
    `OTEL_LOG_TOOL_DETAILS`, the `harbor.task`/`harbor.run` resource attributes, and the `CAP_OTEL_TRACES_HEADERS` reference that carried
    `cap-eval`'s token.
  - Codex's config kwarg no longer gets an `otel` table, which held the token as a literal header. Its metrics exporter follows
    `[analytics]`, which `codex/config.toml` turns off.
  - `--spans-table` is gone.
- **`bundles/evals`:** the `rewards` task and `log_rewards.py` are gone. They attached each verifier reward to the trial's trace as MLflow
  feedback, and no task depended on them. Both harbor tasks drop `--spans-table`.
- **`results.append(..., fresh=True)`:** the harbor task's write is the run's first and only one, so the task now raises if the table already
  has any row for that run. Before, the writer skipped trials that were already there, so a row inserted earlier, for example by a trial
  with table access, would stand for that trial. The backfill (`cap-record-trials`) keeps skipping, because it re-records runs already in
  the table.

## Who read what this stops
Every reader of the trial span tables (`cap_traces.cap_evals_otel_*`) and of the reward feedback, read on `origin/main`:

| Reader | Reads | After this PR |
|---|---|---|
| `log_rewards.py` (`rewards` task) | the trial spans, to find each trial's trace | removed |
| The eval dashboard (`bundles/evals/src/evals.lvdash.json`) | `harbor_trials`, `harbor_trial_usage`, `harbor_trial_sessions`, `harbor_gate_results`, `harbor_integrity`, `cap_obs.agent_sessions`, `cap_obs.agent_session_costs`, `cap_traces.agent_turns`, `session_review` | still fed. `harbor_trial_sessions` joins `harbor_trials.session_ids` to `cap_obs.agent_sessions`, and `agent_turns` reads the gateway's unified trace table (`var.trace_table`) |
| The eval alerts (`resources/alerts.yml`) | `harbor_gate_results`, `harbor_trials` | still fed |
| The gate (`gate.py`), `log_run.py` | `harbor_trials`, `harbor_trial_usage` (gateway usage rows); the `harbor.run` hits are MLflow run tags, not traces | still fed |
| `integrity.py`, `quality.py`, `review.py` | the trajectory and verifier files in the `harbor_runs` volume | still fed |
| The command center's queries | the result tables and `cap_obs` views | still fed |

Nothing reads the reward feedback. The trace tables and the `cap-evals` experiment's trace location stay, because they hold earlier
runs' traces. The cleanup after #149 drops `cap-eval`'s grants on them: `SELECT` and `MODIFY` on the four `cap_evals_otel_*` tables,
and `SELECT` on the two `cap_evals_trace_*` views. None of `log_run.py`, `gate.py`, `review.py` or `session_review.py` reads or writes
a trace. `session_review.py` reads `cap_traces.agent_turns`, whose grant is separate (`trace_views.tf`), as is `USE_SCHEMA` on
`cap_traces`. `cap-eval`'s SQL-access entitlement stays until a run shows nothing else needs it.
Its acceptance:
- the plan destroys exactly those 6 grant resources and nothing else, which is expected, unlike the earlier add-only PRs;
- a second plan exits 0;
- the next eval run's `mlflow_run`, `review` and `gate` succeed, and `review` adds its items (its log). The code sets the experiment
  without a trace location (MLflow 3.17.2 then touches no trace table), but the review-queue service can't be checked from source;
- the next daily `cap-session-review` succeeds.

## Checks
- `python -m pytest evals/harbor/tests`: 138 passed. That's 6 new tests in `test_results_append.py`: skip mode, fresh mode into an empty
  run, fresh mode refusing an existing row (even one for a trial this run doesn't have), no rows, and a column the table lacks.
- The AGENTS.md ruff command: clean.

## Acceptance (after the deploy)
*Pending:* the next Claude Code eval run, the dev canary or a change run:
- it has no `rewards` task, and its gate writes a verdict;
- its trials' agent env in `config.json` has no `OTEL_*` or `CLAUDE_CODE_ENABLE_TELEMETRY` names;
- no rows in `cap_traces.cap_evals_otel_spans` with a timestamp after the deploy. Rows were tied to a run only by the `harbor.run`
  attribute this PR removes, and trials were the table's only writer, so any new row means export is still on.
