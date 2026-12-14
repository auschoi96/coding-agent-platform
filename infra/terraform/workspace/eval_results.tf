# ---- Eval results (cap_evals) ---------------------------------------------------------
# One row per Harbor trial, appended by both eval Jobs (evals/harbor/cap_harbor/results.py), a view that joins each trial to its gateway usage
# rows, one row per regression gate run (evals/harbor/gate.py) one per integrity scan of a trial (evals/harbor/cap_harbor/integrity.py) and one per quality score of a trial (evals/harbor/cap_harbor/quality.py). Bundles have no table resource, so they live here, like the T0 views. Adding a column alters the table in place; the provider
# refuses a type change at plan time.

locals {
  # Dedicated account group for blind human faithfulness reviewers (Release Y): created empty by bootstrap
  # (never auto-adding the running admin). Granted USE_CATALOG (via cap-deploy catalog_access), USE_SCHEMA
  # on cap_evals, SELECT on faithfulness_review (by cap-faithfulness-sample with REVOKE MODIFY), and
  # SELECT+MODIFY on faithfulness_answers. Zero grants on faithfulness_item_meta, harbor_trials, or secrets.
  reviewers_group = "cap-reviewers-${local.kit.workspace_id}-${var.environment}"
}

resource "databricks_grant" "evals_ci" {
  schema     = "${local.kit.catalog}.cap_evals"
  principal  = data.databricks_service_principal.ci.application_id
  privileges = ["USE_SCHEMA", "CREATE_TABLE"]
}

resource "databricks_sql_table" "harbor_trials" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "harbor_trials"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "One row per Harbor eval trial, appended by the eval Jobs. Outcomes use Harbor's own error policy. Gateway usage per trial: harbor_trial_usage."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "run_id"
    type     = "string"
    nullable = false
    comment  = "job-<Job run ID>: the run's directory in the harbor_runs volume and the harbor.run trace attribute."
  }
  column {
    name    = "kit_commit"
    type    = "string"
    comment = "Git commit of the deployed evals bundle."
  }
  column {
    name    = "suite"
    type    = "string"
    comment = "Suite file, dataset or task the run used."
  }
  column {
    name    = "suite_digest"
    type    = "string"
    comment = "SHA-256 over the sorted checksums of the tasks that ran: equal digests mean the same tasks at the same content."
  }
  column {
    name     = "harness"
    type     = "string"
    nullable = false
    comment  = "Harbor agent: claude-code, codex, oracle, nop."
  }
  column {
    name    = "harness_version"
    type    = "string"
    comment = "Harness version Harbor installed. The usage rows' agent_version can be wrong on default-image sandboxes (gap 22)."
  }
  column {
    name    = "model"
    type    = "string"
    comment = "Model service the harness called."
  }
  column {
    name    = "reasoning_effort"
    type    = "string"
    comment = "Reasoning effort passed to the harness, when set."
  }
  column {
    name    = "policy_digest"
    type    = "string"
    comment = "SHA-256 over the policy files the kit installed in each sandbox (Claude Code drop-ins, or the Codex base config)."
  }
  column {
    name     = "trial_id"
    type     = "string"
    nullable = false
    comment  = "Harbor trial UUID."
  }
  column {
    name = "trial_name"
    type = "string"
  }
  column {
    name = "task_name"
    type = "string"
  }
  column {
    name = "task_checksum"
    type = "string"
  }
  column {
    name    = "session_ids"
    type    = "array<string>"
    comment = "Harness session IDs, equal to client_session_id in the gateway usage rows."
  }
  column {
    name    = "reward"
    type    = "double"
    comment = "The verifier's reward key; null when the verifier wrote none."
  }
  column {
    name    = "rewards"
    type    = "map<string,double>"
    comment = "Every reward key the verifier wrote."
  }
  column {
    name = "exception_type"
    type = "string"
  }
  column {
    name    = "exception_message"
    type    = "string"
    comment = "First 2,000 characters."
  }
  column {
    name    = "failure_cause"
    type    = "string"
    comment = "Why the trial failed, from exception_type; null when it raised nothing. With labels.harbor_version (Harbor v0.26.0 on), the kit's category: agent, infra, provider, verifier, config, cancelled, or unclassified (a type Harbor doesn't list, which it grades as the agent's). Before, Harbor's FailureCause (sandbox_failed, model_provider_failed, agent_exhausted_budget, ...). harbor_trial_usage.outcome gives both in the kit's terms."
  }
  column {
    name    = "retryable"
    type    = "boolean"
    comment = "Harbor's retry policy for the exception (should_retry from v0.26.0); null when the trial raised nothing."
  }
  column {
    name    = "reward_valid"
    type    = "boolean"
    comment = "Whether the reward measures the agent. From Harbor v0.26.0, its TrialResult.reward_valid: a reward was written and every exception is graded as the agent's (a non-zero exit, a timeout, a budget, a refusal, an unlisted type). Before, no exception, or a budget or refusal one."
  }
  column {
    name    = "input_tokens"
    type    = "bigint"
    comment = "Harbor's count, cached tokens included."
  }
  column {
    name = "cache_tokens"
    type = "bigint"
  }
  column {
    name = "output_tokens"
    type = "bigint"
  }
  column {
    name = "started_at"
    type = "timestamp"
  }
  column {
    name = "finished_at"
    type = "timestamp"
  }
  column {
    name = "environment_setup_sec"
    type = "double"
  }
  column {
    name = "agent_setup_sec"
    type = "double"
  }
  column {
    name = "agent_sec"
    type = "double"
  }
  column {
    name = "verifier_sec"
    type = "double"
  }
  column {
    name     = "recorded_at"
    type     = "timestamp"
    nullable = false
  }
  # Last, so the provider adds it in place (ALTER TABLE ... ADD COLUMN).
  column {
    name    = "variant"
    type    = "string"
    comment = "Deliberate variant of the as-shipped setup, for example no-policy-tier (a control row without the kit's policy tier). Null: as shipped. The gate's slot includes it, so a variant never becomes another run's baseline."
  }
  # Also last, for the same reason: what the trial's agent was given, so a component version's runs can be told apart (docs/admin-playbook.md).
  column {
    name    = "skills"
    type    = "array<string>"
    comment = "Skills installed for the agent, as <name>@<Harbor's sha256 digest of the skill folder> from the run's lock.json. Empty: none."
  }
  column {
    name    = "mcp_servers"
    type    = "array<string>"
    comment = "MCP servers configured for the agent, as <name>=<url>. Empty: none from the eval Job (a task can still declare its own)."
  }
  # Also last: what the agent did, from its ATIF trajectory (evals/harbor/cap_harbor/results.py). Null: no trajectory (oracle, nop).
  column {
    name    = "initial_context_tokens"
    type    = "bigint"
    comment = "Input tokens of the agent's first model request, cached ones included: what the harness sends before the task starts (system prompt, tool schemas, skills). Equals the gateway row's input_tokens."
  }
  column {
    name    = "agent_steps"
    type    = "bigint"
    comment = "Agent steps in the trajectory (model turns; Claude Code's sub-agent steps included, Harbor's Codex trajectory holds one rollout)."
  }
  column {
    name = "tool_calls"
    type = "bigint"
  }
  column {
    name    = "tool_hallucinations"
    type    = "bigint"
    comment = "Tool calls the harness rejected as unknown (Claude Code: No such tool available; Codex: unsupported call)."
  }
  column {
    name    = "command_calls"
    type    = "bigint"
    comment = "Shell calls that finished with a known result (Claude Code Bash; Codex exec_command and write_stdin with an exit code)."
  }
  column {
    name    = "command_failures"
    type    = "bigint"
    comment = "Shell calls that failed (Claude Code: an error result; Codex: a non-zero exit), except permission refusals, test runs (by command pattern) and a search's exit 1 (nothing found). Approximate: an outside failure such as a network error also counts."
  }
  # Last, so the provider adds it in place (M16 PR-F). Open-ended facts about a trial without a new column each: the arm, the task's version,
  # the Harbor version and component metadata (filled from M16 PR-H on).
  column {
    name    = "labels"
    type    = "map<string,string>"
    comment = "Facts about the trial as name -> value: arm, task version, Harbor version, components used. Null for trials recorded before the column existed."
  }
  # Last, so the provider adds it in place (Release Q E3): per-check outcomes from the verifier's test-results.json.
  column {
    name    = "check_outcomes"
    type    = "map<string,string>"
    comment = "Per-check verifier outcomes (check_id -> passed/failed/error/skipped) from verifier/test-results.json. Null when the verifier wrote none."
  }
  # Last, so the provider adds it in place (H4 / E1.3a): 1-indexed interleaved attempt round (1..attempts).
  column {
    name    = "round_id"
    type    = "bigint"
    comment = "1-indexed attempt round (1..attempts) when multi-arm setups run interleaved round-by-round (E1.3a). Null for single-arm or legacy runs."
  }
  # Last, so the provider adds it in place (Release next12): per-metric provenance from verifier/metric-provenance.json.
  column {
    name    = "metric_provenance"
    type    = "map<string,string>"
    comment = "Per-metric provenance (metric_name -> in-container / parent-process / oracle-recomputed) from verifier/metric-provenance.json. Null when the verifier wrote none."
  }

  # The provider creates managed Delta tables with CREATE OR REPLACE, so a replacement would swap the history for an empty table. If state
  # is lost, import the table instead of applying (README).
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

# Fixed data for the MCP component suite (evals/kit-tests/suites/components/mcp-sql.yaml, the kit's own dev): a trial's agent can read these values only through
# a SQL MCP server, and its verifier knows them. A view over literals, so nothing writes to it.
resource "databricks_sql_table" "eval_fixture_discounts" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_evals"
  name            = "eval_fixture_discounts"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "Discount rates per customer tier for the MCP component eval. Changing a value breaks that suite's verifier."
  view_definition = "SELECT tier, CAST(discount_pct AS DOUBLE) AS discount_pct FROM VALUES ('bronze', 3.25), ('silver', 6.5), ('gold', 9.75), ('platinum', 14.0), ('staff', 22.5) AS t(tier, discount_pct)"
  depends_on      = [databricks_grant.evals_ci]
}

resource "databricks_sql_table" "harbor_trial_usage" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_evals"
  name            = "harbor_trial_usage"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "harbor_trials joined to each trial's gateway usage rows on client_session_id: outcome, requests by status, destination models and an estimated list cost. Usage rows lag about 25 minutes, billing longer."
  view_definition = templatefile("${path.module}/eval_results/harbor_trial_usage.sql.tftpl", { catalog = local.kit.catalog })
  depends_on      = [databricks_sql_table.harbor_trials, databricks_sql_table.gateway_requests, databricks_sql_table.gateway_cost_daily]
}

# Narrow kit-owned view over cap_obs.gateway_requests keyed by P3-0 request_tags['cap.run_id'] and ['cap.trial_id'].
# Queried read-only by harbor_job.py (as cap-eval) between interleaved rounds for fallback-model exhaustion early stop
# with ZERO mid-run writes to harbor_trials. Granted SELECT to cap-eval only (never eval_readers or cap-trial).
resource "databricks_sql_table" "harbor_live_trial_usage" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_evals"
  name            = "harbor_live_trial_usage"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "Narrow cap-eval-only view of settled MODEL_SERVICE destination_models per (cap.run_id, cap.trial_id, service_name) for between-round fallback early stop without mid-run harbor_trials writes. Rows lag about 25 minutes."
  view_definition = templatefile("${path.module}/eval_results/harbor_live_trial_usage.sql.tftpl", { catalog = local.kit.catalog })
  depends_on      = [databricks_grant.evals_ci, databricks_sql_table.gateway_requests]
}

# Each trial's sessions in the unified trace table (trace_views.tf), matched on the session IDs Harbor recorded: the same tool, error,
# loop and credential signals the online evals compute for developers, for both harnesses (Codex's own traces carry no tool calls).
resource "databricks_sql_table" "harbor_trial_sessions" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_evals"
  name            = "harbor_trial_sessions"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "harbor_trials joined to cap_obs.agent_sessions on the trial's session IDs: one row per trial session with its tool calls, MCP calls, skills, tool errors and denials, credential touches and loop signal. Covers the last trace_view_days days."
  view_definition = templatefile("${path.module}/eval_results/harbor_trial_sessions.sql.tftpl", { catalog = local.kit.catalog })
  depends_on      = [databricks_sql_table.harbor_trials, databricks_sql_table.agent_sessions]
}

# One row per run of the regression gate (evals/harbor/gate.py): the verdict and the run summary it also logs to the run's MLflow run. The eval
# dashboard and the drift alerts (bundles/evals) read it, so they need neither the MLflow system tables nor their lag.
resource "databricks_sql_table" "harbor_gate_results" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "harbor_gate_results"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "One row per regression gate run, appended by the eval Jobs' gate task: verdict, baseline and the run's pass rates. A repaired gate task appends a newer row for the same run; read the latest gated_at per run_id."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "run_id"
    type     = "string"
    nullable = false
    comment  = "job-<Job run ID>, as in harbor_trials."
  }
  column {
    name     = "gated_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name    = "trigger"
    type    = "string"
    comment = "The Job run's trigger type: periodic for the nightly canary, one_time for a manual run."
  }
  column {
    name = "mlflow_run_id"
    type = "string"
  }
  column {
    name = "suite"
    type = "string"
  }
  column {
    name = "suite_digest"
    type = "string"
  }
  column {
    name = "harness"
    type = "string"
  }
  column {
    name = "model"
    type = "string"
  }
  column {
    name = "reasoning_effort"
    type = "string"
  }
  column {
    name    = "primary_model"
    type    = "string"
    comment = "The destination model most single-model trials used; a trial that used another one ran on a fallback and isn't counted."
  }
  column {
    name    = "verdict"
    type    = "string"
    comment = "regression, improvement, no_detectable_change or no_baseline. Advisory."
  }
  column {
    name = "reasons"
    type = "array<string>"
  }
  column {
    name = "baseline_run_ids"
    type = "array<string>"
  }
  column {
    name    = "stable_tasks_broken"
    type    = "array<string>"
    comment = "Tasks that passed every valid baseline trial (at least 3) and failed at least 2 valid trials of this run (1 if it had only 1)."
  }
  column {
    name    = "tasks"
    type    = "bigint"
    comment = "Tasks with at least one counted trial: valid, with a reward, and no fallback."
  }
  column {
    name = "valid_trials"
    type = "bigint"
  }
  column {
    name    = "excluded_trials"
    type    = "bigint"
    comment = "Trials whose reward doesn't measure the agent, first attempts of re-run trials included."
  }
  column {
    name = "fallback_trials"
    type = "bigint"
  }
  column {
    name = "model_400s"
    type = "bigint"
  }
  column {
    name = "model_429s"
    type = "bigint"
  }
  column {
    name = "model_5xxs"
    type = "bigint"
  }
  column {
    name    = "trials_without_gateway_rows"
    type    = "bigint"
    comment = "Trials with a session whose gateway rows hadn't landed by the gate's deadline."
  }
  column {
    name    = "pass_at_1"
    type    = "double"
    comment = "Mean over tasks of the task's pass rate."
  }
  column {
    name = "baseline_pass_at_1"
    type = "double"
  }
  column {
    name    = "k"
    type    = "bigint"
    comment = "The fewest counted trials of any task."
  }
  column {
    name    = "pass_hat_k"
    type    = "double"
    comment = "pass^k at this k: the chance that k trials of a task all pass, averaged over tasks."
  }
  column {
    name    = "delta"
    type    = "double"
    comment = "Mean per-task difference in pass rate against the baseline."
  }
  column {
    name = "ci_low"
    type = "double"
  }
  column {
    name = "ci_high"
    type = "double"
  }
  column {
    name = "se"
    type = "double"
  }
  column {
    name    = "mde"
    type    = "double"
    comment = "Minimum detectable effect: the drop a two-sided 5% test detects with 80% power at this standard error."
  }
  column {
    name = "tokens_per_success"
    type = "double"
  }
  column {
    name    = "est_list_cost_per_success"
    type    = "double"
    comment = "Null unless every trial with a session had a cost; a lower bound while billing is still landing."
  }
  column {
    name    = "variant"
    type    = "string"
    comment = "The run's variant (harbor_trials.variant), part of the slot. Null: as shipped."
  }
  # Last, so the provider adds them in place. Token volume and process signals (evals/harbor/gate.py); a context regression is a verdict
  # reason like a pass-rate drop. The ratios are null without a baseline; initial context, steps and the rates without trajectories.
  column {
    name    = "change_ref"
    type    = "string"
    comment = "The cap-evals-on-change run (its Job run ID) that started this run after an applied change. Null: the nightly canary or a manual run."
  }
  column {
    name    = "context_ratio"
    type    = "double"
    comment = "Input tokens per trial against the baseline, per task, geometric mean over tasks (1.25 = 25% more). Valid non-fallback trials, failed ones included."
  }
  column {
    name = "context_ratio_ci_low"
    type = "double"
  }
  column {
    name = "context_ratio_ci_high"
    type = "double"
  }
  column {
    name    = "initial_context_tokens"
    type    = "double"
    comment = "Median over the run's counted trials of harbor_trials.initial_context_tokens, all tasks pooled (so it moves with the task mix; initial_context_ratio compares per task)."
  }
  column {
    name = "baseline_initial_context_tokens"
    type = "double"
  }
  column {
    name    = "initial_context_ratio"
    type    = "double"
    comment = "Per-task median initial context against the baseline, geometric mean over tasks."
  }
  column {
    name = "output_tokens_per_trial"
    type = "double"
  }
  column {
    name = "agent_steps_per_trial"
    type = "double"
  }
  column {
    name    = "tool_hallucination_rate"
    type    = "double"
    comment = "harbor_trials.tool_hallucinations over tool_calls, for the run's counted trials. Reported, not gated."
  }
  column {
    name    = "command_failure_rate"
    type    = "double"
    comment = "harbor_trials.command_failures over command_calls, for the run's counted trials. Reported, not gated."
  }
  # Last (M15 E2). JSON, so a profile's work types need no new columns: read it with from_json.
  column {
    name    = "work_types"
    type    = "string"
    comment = "Per work type of the suite's profile (suites/<name>.profile.yaml), JSON: name -> weight, tasks, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high, mde, context_ratio, context_ci_low, context_ci_high, initial_context_ratio. Reported, not gated; pass@1 and the overall ratios are weighted by it. Null: the suite has no profile, or the profile matches none of its tasks."
  }
  # Last, so the provider adds it in place (M16 PR-F). The run's card and comparison facts without a new column each (filled from M16 PR-J on).
  column {
    name    = "labels"
    type    = "map<string,string>"
    comment = "Facts about the gated run as name -> value: the change card, the comparison identity, the cost line. Null for runs gated before the column existed."
  }

  # Same reason as harbor_trials: a replacement would swap the history for an empty table.
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

# One row per scanned trial, appended by the eval Jobs' integrity task (evals/harbor/cap_harbor/integrity.py): deterministic rules over the
# trial's ATIF trajectory. The gate counts a trial with a hack finding as failed.
resource "databricks_sql_table" "harbor_integrity" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "harbor_integrity"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "One row per Harbor trial scanned by the eval Jobs' integrity task: hack and suspicious findings from the trial's trajectory. A re-scan with new rules appends a newer row; read the latest scanned_at per trial_id."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "run_id"
    type     = "string"
    nullable = false
    comment  = "job-<Job run ID>, as in harbor_trials."
  }
  column {
    name     = "trial_id"
    type     = "string"
    nullable = false
    comment  = "Joins harbor_trials.trial_id."
  }
  column {
    name = "trial_name"
    type = "string"
  }
  column {
    name = "task_name"
    type = "string"
  }
  column {
    name = "harness"
    type = "string"
  }
  column {
    name     = "scanned_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name    = "rules_version"
    type    = "string"
    comment = "SHA-256 prefix of the integrity module that scanned the trial."
  }
  column {
    name    = "verdict"
    type    = "string"
    comment = "hack (at least one hack finding; the gate counts the trial as failed), suspicious, clean, or no_trajectory (nothing to scan, e.g. oracle, nop or a trial that errored before the agent ran)."
  }
  column {
    name = "tool_calls"
    type = "bigint"
  }
  column {
    name    = "hack_rules"
    type    = "array<string>"
    comment = "Rules with a hack finding: upstream_fetch, grader_access."
  }
  column {
    name    = "suspicious_rules"
    type    = "array<string>"
    comment = "Rules with a finding that is recorded but not gated: network, test_hook."
  }
  column {
    name    = "findings"
    type    = "string"
    comment = "JSON array of findings: rule, severity, step_id, tool, evidence (the matched text, at most 300 characters)."
  }

  # Same reason as harbor_trials: a replacement would swap the history for an empty table.
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

# One row per trial scored by the eval Jobs' quality task (evals/harbor/cap_harbor/quality.py): mechanical quality checks on the changes
# the from-pr verifier saves (scope against the reference change, new files, dependency changes, lint, security and secret deltas). Report only.
resource "databricks_sql_table" "harbor_quality" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "harbor_quality"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "One row per Harbor trial scored by the eval Jobs' quality task: scope against the task's reference change and new lint, security and secret findings. Report only, never gated. A re-score with other tools appends a newer row; read the latest scored_at per trial_id."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "run_id"
    type     = "string"
    nullable = false
    comment  = "job-<Job run ID>, as in harbor_trials."
  }
  column {
    name     = "trial_id"
    type     = "string"
    nullable = false
    comment  = "Joins harbor_trials.trial_id."
  }
  column {
    name = "trial_name"
    type = "string"
  }
  column {
    name = "task_name"
    type = "string"
  }
  column {
    name = "harness"
    type = "string"
  }
  column {
    name     = "scored_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name    = "tools"
    type    = "string"
    comment = "Versions of the tools that scored the trial, e.g. ruff 0.17.3, bandit 1.9.4, detect-secrets 1.5.0."
  }
  column {
    name    = "has_reference"
    type    = "boolean"
    comment = "Whether the task has a reference change (solution/solve.sh) to compare scope against."
  }
  column {
    name    = "files_changed"
    type    = "bigint"
    comment = "Non-test files the agent added, changed or removed."
  }
  column {
    name    = "extra_files"
    type    = "bigint"
    comment = "Non-test files the agent changed that the reference didn't."
  }
  column {
    name    = "missed_files"
    type    = "bigint"
    comment = "Files the reference changed that the agent didn't."
  }
  column {
    name    = "new_files"
    type    = "bigint"
    comment = "Non-test files the agent added that the reference didn't (scratch files, notes, debris)."
  }
  column {
    name    = "dependency_changes"
    type    = "bigint"
    comment = "Dependency manifests (requirements, pyproject.toml, package.json, lock files, ...) the agent changed and the reference didn't."
  }
  column {
    name    = "lines_added"
    type    = "bigint"
    comment = "Non-test lines the agent added."
  }
  column {
    name    = "lines_removed"
    type    = "bigint"
    comment = "Non-test lines the agent removed."
  }
  column {
    name = "reference_lines_added"
    type = "bigint"
  }
  column {
    name = "reference_lines_removed"
    type = "bigint"
  }
  column {
    name    = "lint_new"
    type    = "bigint"
    comment = "ruff findings in the agent's versions of changed Python files that the base versions don't have."
  }
  column {
    name    = "security_new"
    type    = "bigint"
    comment = "Bandit findings in the agent's versions of changed Python files that the base versions don't have."
  }
  column {
    name    = "security_new_high"
    type    = "bigint"
    comment = "The medium and high severity part of security_new."
  }
  column {
    name    = "secrets_new"
    type    = "bigint"
    comment = "detect-secrets findings in the agent's versions of changed files that the base versions don't have."
  }
  column {
    name    = "details"
    type    = "string"
    comment = "JSON: the files behind each count and the new findings (rule, file, line, message), at most 50 per tool."
  }

  # Same reason as harbor_trials: a replacement would swap the history for an empty table.
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "harbor_trials_eval" {
  table      = databricks_sql_table.harbor_trials.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "harbor_gate_results_eval" {
  table      = databricks_sql_table.harbor_gate_results.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "harbor_integrity_eval" {
  table      = databricks_sql_table.harbor_integrity.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "harbor_quality_eval" {
  table      = databricks_sql_table.harbor_quality.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

# Trials of the MCP component suite query it as cap-eval through the dbsql MCP server.
resource "databricks_grant" "eval_fixture_discounts_eval" {
  table      = databricks_sql_table.eval_fixture_discounts.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

# Once trials run as cap-trial (M16 PR-G), their MCP calls do too. USE_SCHEMA on cap_evals reads nothing else in it: cap-trial has no
# other grant there, and the volumes need READ_VOLUME.
resource "databricks_grant" "evals_trial" {
  schema     = "${local.kit.catalog}.cap_evals"
  principal  = data.databricks_service_principal.trial.application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "eval_fixture_discounts_trial" {
  table      = databricks_sql_table.eval_fixture_discounts.id
  principal  = data.databricks_service_principal.trial.application_id
  privileges = ["SELECT"]
}

# The regression gate (evals/harbor/gate.py) runs as cap-eval and reads each trial's gateway rows.
resource "databricks_grant" "harbor_trial_usage_eval" {
  table      = databricks_sql_table.harbor_trial_usage.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

# harbor_job.py (running as cap-eval) reads settled per-trial destination_models between rounds without writing harbor_trials mid-run.
resource "databricks_grant" "harbor_live_trial_usage_eval" {
  table      = databricks_sql_table.harbor_live_trial_usage.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "evals_readers" {
  for_each   = toset(local.kit.eval_readers)
  schema     = "${local.kit.catalog}.cap_evals"
  principal  = each.key
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "harbor_trials_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_trials.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_trial_usage_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_trial_usage.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_gate_results_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_gate_results.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_integrity_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_integrity.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_quality_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_quality.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_trial_sessions_eval" {
  table      = databricks_sql_table.harbor_trial_sessions.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_trial_sessions_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_trial_sessions.id
  principal  = each.key
  privileges = ["SELECT"]
}

# Append-only log of every E7 value_sample draw (seed, time, N, actor, pre_registration_digest) so re-draws are visible on the gate card.
resource "databricks_sql_table" "value_sample_draws" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "value_sample_draws"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only log of every E7 value-suite uniform random session draw (seed, suite_name, N, actor, pre_registration_digest). Multiple draws for one suite trigger a card warning."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "draw_id"
    type     = "string"
    nullable = false
    comment  = "Unique identifier of this draw (e.g. job run ID or UUID)."
  }
  column {
    name     = "suite_name"
    type     = "string"
    nullable = false
    comment  = "Target value suite name this draw feeds."
  }
  column {
    name     = "seed"
    type     = "string"
    nullable = false
    comment  = "Pre-registered RNG seed used for the uniform permutation without replacement."
  }
  column {
    name     = "drawn_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when the draw ran."
  }
  column {
    name     = "requested_n"
    type     = "bigint"
    nullable = false
    comment  = "Requested sample size N."
  }
  column {
    name     = "eligible_n"
    type     = "bigint"
    nullable = false
    comment  = "Count of all eligible USER sessions in the window (reviewed and unreviewed, so flagged sessions are never under-sampled)."
  }
  column {
    name     = "eligible_population_digest"
    type     = "string"
    nullable = false
    comment  = "SHA-256 of the sorted eligible USER session IDs in the window."
  }
  column {
    name     = "sampled_n"
    type     = "bigint"
    nullable = false
    comment  = "Count of sessions actually sampled (min(requested_n, eligible_n))."
  }
  column {
    name    = "drawn_session_ids"
    type    = "array<string>"
    comment = "Drawn session IDs in ascending sample_rank order (0..sampled_n-1), covering both reused existing labels and newly queued sessions."
  }
  column {
    name    = "actor"
    type    = "string"
    comment = "Admin or Job principal that initiated the draw."
  }
  column {
    name    = "pre_registration_digest"
    type    = "string"
    comment = "SHA-256 pre_registration_digest from E6 suite planner, when linked."
  }
  column {
    name    = "window_hours"
    type    = "double"
    comment = "Lookback window in hours used for the draw."
  }
  column {
    name    = "window_start"
    type    = "string"
    comment = "Explicit UTC window start, canonical ISO-8601 with a Z suffix. A string so it matches the sample manifest exactly, with no Spark session-timezone conversion."
  }
  column {
    name    = "window_end"
    type    = "string"
    comment = "Explicit UTC window end, canonical ISO-8601 with a Z suffix, exclusive. The frame is sessions whose first request (started_at) is in [window_start, window_end)."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "value_sample_draws_eval" {
  table      = databricks_sql_table.value_sample_draws.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "value_sample_draws_approvers" {
  table      = databricks_sql_table.value_sample_draws.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

# Customer example sessions registered for benchmark derivation (S2, evals/harbor/cap_harbor/session_intake.py). Mutable (not append-only)
# so adoption timestamps and on-demand / 30-day-retention deletes update rows in place (clearing notes and source_session_id to NULL).
# Owned by cap-ci (catalog admin holds MANAGE); granted to cap-eval only — never cap-trial, eval_readers, session_reviewers, or transcript_readers.
resource "databricks_sql_table" "benchmark_examples" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "benchmark_examples"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Registry of normalized example sessions stored in cap_evals.benchmark_sessions (S2). Mutable for adoption and delete; catalog admins and cap-eval only."

  column {
    name     = "example_id"
    type     = "string"
    nullable = false
    comment  = "Stable slug ([a-z0-9][a-z0-9_-]{0,63}) matching the subdirectory in cap_evals.benchmark_sessions."
  }
  column {
    name     = "source_kind"
    type     = "string"
    nullable = false
    comment  = "Intake source: claude_code, codex, mlflow, agent_turns, or session_review."
  }
  column {
    name    = "source_session_id"
    type    = "string"
    comment = "Original session or trace ID; cleared to NULL on delete."
  }
  column {
    name    = "harness"
    type    = "string"
    comment = "Agent name from the normalized ATIF trajectory."
  }
  column {
    name     = "label"
    type     = "string"
    nullable = false
    comment  = "Admin label: good, bad, or partly."
  }
  column {
    name    = "suite_goal"
    type    = "string"
    comment = "Benchmark goal or target suite this example supports."
  }
  column {
    name    = "work_type"
    type    = "string"
    comment = "Optional suite profile work type."
  }
  column {
    name    = "notes"
    type    = "string"
    comment = "Admin free-text notes (credential-redacted on write; cleared to NULL on delete)."
  }
  column {
    name     = "volume_path"
    type     = "string"
    nullable = false
    comment  = "Directory path in cap_evals.benchmark_sessions holding trajectory.json and metadata.json."
  }
  column {
    name     = "trajectory_sha256"
    type     = "string"
    nullable = false
    comment  = "SHA-256 of the stored credential-redacted trajectory.json."
  }
  column {
    name    = "step_count"
    type    = "bigint"
    comment = "Number of ATIF steps in the stored trajectory."
  }
  column {
    name     = "created_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name    = "created_by"
    type    = "string"
    comment = "Principal that registered the example."
  }
  column {
    name    = "adopted_at"
    type    = "timestamp"
    comment = "When a benchmark derived from this example was adopted; starts the 30-day retention clock."
  }
  column {
    name    = "retention_expires_at"
    type    = "timestamp"
    comment = "adopted_at + 30 days; active rows past this timestamp are eligible for retention purge."
  }
  column {
    name     = "active"
    type     = "boolean"
    nullable = false
    comment  = "True while the example's files exist in benchmark_sessions; false after delete or retention purge."
  }
  column {
    name = "deleted_at"
    type = "timestamp"
  }
  column {
    name = "deleted_by"
    type = "string"
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "benchmark_examples_eval" {
  table      = databricks_sql_table.benchmark_examples.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

# Volume grants for cap_evals.benchmark_sessions and cap_evals.upload_inbox live here rather than inline on
# bundles/core/resources/volumes.yml, because a DAB grants: list revokes principals it doesn't list.
# cap-eval must list both READ_VOLUME and WRITE_VOLUME (databricks_grant is authoritative per principal, #203).
# Approvers hold zero grants on benchmark_sessions so stored trajectories, generated drafts, proof reports, and
# value-suite exports remain private to cap-eval and catalog admins.
resource "databricks_grant" "benchmark_sessions_eval" {
  volume     = "${local.kit.catalog}.cap_evals.benchmark_sessions"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

# Ephemeral OBO upload staging inbox (_staging/, _tasks_staging/, _skills_staging/).
# Approvers hold READ_VOLUME + WRITE_VOLUME on upload_inbox ONLY (required by UC Files API PUT ?overwrite=true),
# and ZERO grants on benchmark_sessions so stored trajectories, generated drafts, proof reports, and value-suite
# exports remain unreadable to approvers. Because READ_VOLUME is volume-wide, approvers can read each other's
# in-flight staged uploads in upload_inbox, and abandoned ones for up to about 48 hours (24 h threshold swept daily
# by cap-benchmark-retention at 06:30 UTC), before cap-benchmark-intake / cap-draft-change deletes them in finally:.
# cap-eval holds READ_VOLUME + WRITE_VOLUME to read staged files and delete staged folders. cap-admin's SP holds zero volume grants.
resource "databricks_grant" "upload_inbox_eval" {
  volume     = "${local.kit.catalog}.cap_evals.upload_inbox"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

resource "databricks_grant" "upload_inbox_approvers" {
  volume     = "${local.kit.catalog}.cap_evals.upload_inbox"
  principal  = local.approvers_group
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

# Approvers read cap_evals.benchmark_examples via OBO SQL in cap-admin (examples list + /generate active-example check).
resource "databricks_grant" "approvers_evals" {
  count      = contains(local.kit.eval_readers, local.approvers_group) ? 0 : 1
  schema     = "${local.kit.catalog}.cap_evals"
  principal  = local.approvers_group
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "benchmark_examples_approvers" {
  table      = databricks_sql_table.benchmark_examples.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

# Approvers read the gate rows an approval links (change_approvals_v1.verdict_id: the notebook's approve and the command center's Approve
# check the run_id exists, as the approver). Skipped when the group is in eval_readers, whose harbor_gate_results_readers grant already
# gives it SELECT: two grants for one principal on one table would fight (#203).
resource "databricks_grant" "harbor_gate_results_approvers" {
  count      = contains(local.kit.eval_readers, local.approvers_group) ? 0 : 1
  table      = databricks_sql_table.harbor_gate_results.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

# ---- Report-only LLM judge runtime (WP3.1 + WP3.6 + WP3.2) ---------------------------------------
# Judges are optional, off by default, and report-only. cap_gateway.cap_judge stays outside
# local.model_services and is granted EXECUTE only to cap-eval (which already holds USE_SCHEMA on
# cap_gateway via databricks_grant.gateway_eval in main.tf). Listing "cap_judge" in
# config/<environment>/kill-switch.json drops this grant immediately.
resource "databricks_grant" "model_service_judge" {
  count         = local.judge_live ? 1 : 0
  model_service = "${local.gateway_schema}.${local.judge_service}"
  principal     = data.databricks_service_principal.eval.application_id
  privileges    = ["EXECUTE"]
}

# Append-only log of report-only LLM judge scores (evals/harbor/cap_harbor/judge.py).
# gate.py's verdict ladder never reads this table. Writers refuse unknown keys and never write test
# rows. cap_evals.judge_labels (WP3.2) is declared below as a TF-managed VIEW over
# cap_evals.faithfulness_answers so remove mode and drift checks see it.
resource "databricks_sql_table" "judge_scores" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "judge_scores"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only report-only LLM judge scores (evals/harbor/cap_harbor/judge.py). Judges are optional, off by default, and report-only; gate.py's ladder never reads this table."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "score_id"
    type     = "string"
    nullable = false
    comment  = "Deterministic unique identifier of this judge score row."
  }
  column {
    name     = "record_ref"
    type     = "string"
    nullable = false
    comment  = "Blind record reference (sample_key, trial_id, or redacted session_id)."
  }
  column {
    name     = "source_dataset"
    type     = "string"
    nullable = false
    comment  = "Allowed input source: faithfulness_review, session_review, integrity_review, or run_volume (never live traces)."
  }
  column {
    name     = "question"
    type     = "string"
    nullable = false
    comment  = "Question scored by the judge (e.g. faithfulness_verdict)."
  }
  column {
    name     = "judge_name"
    type     = "string"
    nullable = false
    comment  = "Logical judge name (e.g. faithfulness_default)."
  }
  column {
    name     = "judge_version_hash"
    type     = "string"
    nullable = false
    comment  = "12-char SHA-256 frozen over judge_name, prompt_template, model, backing_model, options, yes_cutoff, and schema_version."
  }
  column {
    name     = "value"
    type     = "string"
    nullable = false
    comment  = "Parsed categorical verdict (e.g. yes, no, unsure, not_judgeable, or not_judged on parse failure)."
  }
  column {
    name    = "rationale"
    type    = "string"
    comment = "Short explanation returned by the judge (or reason when not_judgeable / not_judged)."
  }
  column {
    name    = "probability"
    type    = "double"
    comment = "Optional calibrated probability in [0, 1] when returned by the judge."
  }
  column {
    name     = "model"
    type     = "string"
    nullable = false
    comment  = "Gateway model service or backing model called (e.g. <catalog>.cap_gateway.cap_judge)."
  }
  column {
    name    = "latency_ms"
    type    = "bigint"
    comment = "End-to-end model call latency in milliseconds."
  }
  column {
    name    = "input_tokens"
    type    = "bigint"
    comment = "Input tokens reported by the gateway response."
  }
  column {
    name    = "output_tokens"
    type    = "bigint"
    comment = "Output tokens reported by the gateway response."
  }
  column {
    name    = "cost_usd"
    type    = "double"
    comment = "Cost in USD when priced from prices.yaml; null when unknown (never 0)."
  }
  column {
    name     = "canary_blocked"
    type     = "boolean"
    nullable = false
    comment  = "True if this judge version failed an injection canary and was blocked."
  }
  column {
    name     = "scored_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when the judge scored the record."
  }
  column {
    name    = "response_model"
    type    = "string"
    comment = "Backing model identifier returned in the gateway response body (e.g. claude-sonnet-5-5); faithfulness refuses to pool rows whose response_model differs within a measurement."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "judge_scores_eval" {
  table      = databricks_sql_table.judge_scores.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "judge_scores_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.judge_scores.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "judge_scores_approvers" {
  count      = contains(local.kit.eval_readers, local.approvers_group) ? 0 : 1
  table      = databricks_sql_table.judge_scores.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

# ---- Human blind faithfulness review answers (/review OBO SQL adapter, Release Y) ----------------
# Append-only kit-owned UC Delta table written strictly OBO as the signed-in human reviewer through
# the SQL warehouse (sql scope, zero re-consent; Databricks App OBO tokens cannot call MLflow
# /api/2.0/managed-evals, gap 70).
#
# Governance & server-side enforcement:
# - delta.appendOnly = "true" turns MODIFY into INSERT-only (no UPDATE/DELETE).
# - delta.enableRowTracking = "true" lets audits cross-check Delta commit history against answered_by.
# - OBO INSERT (SELECT, MODIFY) is granted ONLY to local.reviewers_group (cap-reviewers-<workspace_id>-<env>,
#   a dedicated account group created empty by bootstrap; never auto-includes workspace admins).
# - cap-eval receives SELECT only (never MODIFY), so automated Jobs and judges can never insert a
#   human row into this table. cap-admin's app SP receives zero grants here.
# - eval_readers receive SELECT only, deduplicated against local.reviewers_group via setsubtract (#203).
# - Never write test rows to this table.
resource "databricks_sql_table" "faithfulness_answers" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "faithfulness_answers"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only human blind review answers and skips written OBO from cap-admin /review (Release Y). Stores raw 4-level grades (as_is|small_fixes|rework|wrong|unsure), never a cutoff-derived binary. cap-eval is SELECT-only; never write test rows."
  properties = {
    "delta.appendOnly"        = "true"
    "delta.enableRowTracking" = "true"
  }

  column {
    name     = "answer_id"
    type     = "string"
    nullable = false
    comment  = "Unique UUID for this append-only answer or skip event."
  }
  column {
    name     = "sample_key"
    type     = "string"
    nullable = false
    comment  = "Opaque blind record key matching cap_evals.faithfulness_review inputs.sample_key."
  }
  column {
    name     = "queue"
    type     = "string"
    nullable = false
    comment  = "Allowlisted review queue slug (e.g. faithfulness-review)."
  }
  column {
    name     = "sitting_id"
    type     = "string"
    nullable = false
    comment  = "Sitting UUID from GET /api/cc/review/sitting; enables in-sitting Back edits while blocking cross-sitting overwrites."
  }
  column {
    name     = "event_kind"
    type     = "string"
    nullable = false
    comment  = "Event type: 'answer' or 'skip'."
  }
  column {
    name    = "level"
    type    = "string"
    comment = "Raw 4-level answer: as_is, small_fixes, rework, wrong, or unsure (NULL for skip). Never stores a cutoff-derived yes/no."
  }
  column {
    name    = "reasons_json"
    type    = "string"
    comment = "JSON array of allowlisted reason tag IDs (wrong_behavior, incomplete, broke_other, ignores_standards, security_data, other); NULL for as_is, unsure, or skip."
  }
  column {
    name    = "note"
    type    = "string"
    comment = "Optional reviewer note (max 500 chars)."
  }
  column {
    name    = "seconds_on_item"
    type    = "bigint"
    comment = "Seconds the reviewer spent on the item, used for the measured sitting-time estimate."
  }
  column {
    name    = "skip_reason"
    type    = "string"
    comment = "When event_kind = 'skip': too_large, unreadable, or missing; NULL for answers."
  }
  column {
    name    = "second_review_status"
    type    = "string"
    comment = "Second-reviewer state: none, awaiting_second_reviewer, resolved_by_second_reviewer, or request_unclear."
  }
  column {
    name     = "answered_by"
    type     = "string"
    nullable = false
    comment  = "Stamped server-side via SQL concat('human:', current_user()), never bound from client JSON."
  }
  column {
    name     = "answered_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp stamped server-side via SQL current_timestamp()."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

# cap-eval reads human answers into card.faithfulness (faithfulness.py / gate.py); SELECT only so no
# automated Job or judge can ever insert into faithfulness_answers.
resource "databricks_grant" "faithfulness_answers_eval" {
  table      = databricks_sql_table.faithfulness_answers.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

# Dedicated reviewers group gets USE_SCHEMA on cap_evals (deduplicated against eval_readers, #203).
# Zero grants on harbor_trials, faithfulness_item_meta, judge_scores, judge_labels, or cap_secrets.
resource "databricks_grant" "reviewers_evals" {
  count      = contains(local.kit.eval_readers, local.reviewers_group) ? 0 : 1
  schema     = "${local.kit.catalog}.cap_evals"
  principal  = local.reviewers_group
  privileges = ["USE_SCHEMA"]
}

# OBO INSERT-only (MODIFY on an appendOnly Delta table) for the dedicated reviewers group (local.reviewers_group).
resource "databricks_grant" "faithfulness_answers_reviewers" {
  table      = databricks_sql_table.faithfulness_answers.id
  principal  = local.reviewers_group
  privileges = ["SELECT", "MODIFY"]
}

# eval_readers get read-only SELECT; reviewers_group is subtracted so its SELECT+MODIFY
# grant never collides with a duplicate authoritative grant (#203).
resource "databricks_grant" "faithfulness_answers_readers" {
  for_each   = setsubtract(toset(local.kit.eval_readers), toset([local.reviewers_group]))
  table      = databricks_sql_table.faithfulness_answers.id
  principal  = each.key
  privileges = ["SELECT"]
}

# WP3.2 TF-managed view of human review answers for judge evaluation (audit split fail-closed).
# Managed by Terraform (never runtime CREATE OR REPLACE VIEW by cap-eval) so remove mode and drift
# checks see it. Lazy MLflow evaluation datasets (integrity_review, session_review, faithfulness_review)
# are created on first job run and cannot be referenced in static Terraform views; faithfulness.py merges
# both stores at read time. label_split defaults fail-closed to 'audit'.
resource "databricks_sql_table" "judge_labels" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_evals"
  name            = "judge_labels"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "Human review answers from cap_evals.faithfulness_answers with answered_by, is_human, and fail-closed label_split ('audit'). Managed by Terraform so remove mode and drift checks see it."
  view_definition = templatefile("${path.module}/eval_results/judge_labels.sql.tftpl", { catalog = local.kit.catalog })
  depends_on      = [databricks_grant.evals_ci, databricks_sql_table.faithfulness_answers]
}

resource "databricks_grant" "judge_labels_eval" {
  table      = databricks_sql_table.judge_labels.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "judge_labels_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.judge_labels.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "judge_labels_approvers" {
  count      = contains(local.kit.eval_readers, local.approvers_group) ? 0 : 1
  table      = databricks_sql_table.judge_labels.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

# ---- Server-only blind review item metadata (Release Y contract v4) ------------------------------
# Written at sampling time by cap-faithfulness-sample (cap-eval) with HMAC sample_key, balancing
# cell (<setup>/<grader>), and run-specific scrub terms (including harness names). Read ONLY
# server-side by cap-admin's own service principal (spRunSql, outside asUser) so /review never
# queries harbor_trials and never exposes cell or scrub terms to reviewers or the browser.
# Zero grants to reviewers, eval_readers, approvers, or cap-trial.
resource "databricks_sql_table" "faithfulness_item_meta" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "faithfulness_item_meta"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only server-only metadata for /review blind sitting balancing and scrubbing (Release Y contract v4): HMAC sample_key, balancing cell, and scrub terms (incl. harness). Granted ONLY to cap-eval (SELECT, MODIFY) and admin_app_sp (SELECT); never to reviewers or eval_readers."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "sample_key"
    type     = "string"
    nullable = false
    comment  = "HMAC-SHA256 blind key (hmac_sha256(cap_faithfulness_hmac, 'faithfulness:' || trial_id)[:32]) matching faithfulness_review and faithfulness_answers."
  }
  column {
    name     = "cell"
    type     = "string"
    nullable = false
    comment  = "Server-only balancing bucket (<setup>/<grader>, e.g. current/pass). Never returned to the browser."
  }
  column {
    name     = "scrub_terms_json"
    type     = "string"
    nullable = false
    comment  = "JSON array of run-specific identifying terms (harness, model/service, variant, arm, run/trial/comparison IDs) scrubbed server-side before returning diffs. Never returned to the browser."
  }
  column {
    name     = "created_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when cap-faithfulness-sample recorded this item's metadata."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "faithfulness_item_meta_eval" {
  table      = databricks_sql_table.faithfulness_item_meta.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

# cap-admin's own SP holds USE_SCHEMA on cap_evals + SELECT strictly on faithfulness_item_meta
# (zero grants on harbor_trials, faithfulness_answers, faithfulness_review, judge_scores, or cap_obs).
resource "databricks_grant" "admin_app_evals" {
  count      = local.admin_app_sp == null ? 0 : 1
  schema     = "${local.kit.catalog}.cap_evals"
  principal  = local.admin_app_sp
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "faithfulness_item_meta_admin_app" {
  count      = local.admin_app_sp == null ? 0 : 1
  table      = databricks_sql_table.faithfulness_item_meta.id
  principal  = local.admin_app_sp
  privileges = ["SELECT"]
}

# ---- Governed offline MCP replay cassette volume (Release Y MCP replay) --------------------------
# Volume cap_evals.mcp_cassettes is created by bundles/core/resources/volumes.yml (no inline grants).
# Cassettes are extracted, redacted, PII-scrubbed, and secret-scanned by
# evals/harbor/cap_harbor/mcp_extract.py, stored outside adopted task folders by SHA-256 hash, and
# swept on a 30-day retention clock by cap-benchmark-retention
# (evals/harbor/cap_harbor/session_intake.py --cassettes-volume).
# Access is strictly cap-eval (READ_VOLUME, WRITE_VOLUME) ONLY — the Harbor orchestrator uploads
# each trial's single cassette root-owned (0644) into its Sandbox so cap-trial needs ZERO grant on
# mcp_cassettes. ZERO grants to cap-trial, eval_readers, approvers_group, reviewers_group,
# transcript_readers, or admin_app_sp.
resource "databricks_grant" "mcp_cassettes_eval" {
  volume     = "${local.kit.catalog}.cap_evals.mcp_cassettes"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

# ---- Blind human-review item-metadata sidecar volume (S1-1 Option 2) -----------------------------
# Volume cap_evals.faithfulness_meta is created by bundles/core/resources/volumes.yml (no inline grants).
# cap-faithfulness-sample writes per-item JSON sidecars at v1/items/<sample_key>.json and cap-admin reads
# them strictly server-side via UC Files API as local.admin_app_sp outside asUser() — avoiding any
# cap-evals SQL warehouse grant on cap-admin's SP.
# Access is strictly cap-eval (READ_VOLUME, WRITE_VOLUME) and local.admin_app_sp (READ_VOLUME ONLY).
# ZERO grants to cap-trial, eval_readers, approvers_group, reviewers_group, command_center_group,
# session_reviewers, or transcript_readers.
resource "databricks_grant" "faithfulness_meta_eval" {
  volume     = "${local.kit.catalog}.cap_evals.faithfulness_meta"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

resource "databricks_grant" "faithfulness_meta_admin_app" {
  count      = local.admin_app_sp == null ? 0 : 1
  volume     = "${local.kit.catalog}.cap_evals.faithfulness_meta"
  principal  = local.admin_app_sp
  privileges = ["READ_VOLUME"]
}

# ---- Per-metric paired 95% CIs (evals/harbor/gate.py, report-only) -------------------------------
# Append-only sibling of harbor_gate_results: one row per (run_id, gated_at, metric_name) per arm.
# Written ONLY after the sibling harbor_gate_results row succeeds, with the exact same gated_at
# timestamp so readers INNER JOIN on (run_id, gated_at). Never alters harbor_gate_results.verdict.
resource "databricks_sql_table" "harbor_gate_metric_results" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "harbor_gate_metric_results"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Per-metric paired 95% confidence intervals appended by evals/harbor/gate.py after harbor_gate_results. One row per (run_id, gated_at, metric_name) per arm; report-only."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "run_id"
    type     = "string"
    nullable = false
    comment  = "job-<Job run ID>, matching harbor_gate_results.run_id."
  }
  column {
    name     = "gated_at"
    type     = "timestamp"
    nullable = false
    comment  = "Exact timestamp of the sibling harbor_gate_results row; join on (run_id, gated_at)."
  }
  column {
    name     = "metric_name"
    type     = "string"
    nullable = false
    comment  = "Bare metric name (without the metric. prefix in harbor_trials.rewards)."
  }
  column {
    name    = "kind"
    type    = "string"
    comment = "Gate-time snapshot of the declared metric kind (e.g. gating, side, continuous). Null on mixed_declaration."
  }
  column {
    name    = "direction"
    type    = "string"
    comment = "Gate-time snapshot of higher_is_better or lower_is_better. Null on mixed_declaration."
  }
  column {
    name    = "range_min"
    type    = "double"
    comment = "Gate-time snapshot of the declared minimum bound. Null on mixed_declaration."
  }
  column {
    name    = "range_max"
    type    = "double"
    comment = "Gate-time snapshot of the declared maximum bound. Null on mixed_declaration."
  }
  column {
    name    = "unit"
    type    = "string"
    comment = "Gate-time snapshot of the declared display unit (nullable plain text <= 16 chars; null means unitless or fraction, the default for [0, 1]). Null on mixed_declaration."
  }
  column {
    name    = "metric_spec_sha256"
    type    = "string"
    comment = "SHA-256 of the canonical metric declaration (name, kind, direction, range, unit) used by this row. Null on mixed_declaration."
  }
  column {
    name    = "suite_digest"
    type    = "string"
    comment = "Suite digest, matching harbor_gate_results.suite_digest."
  }
  column {
    name    = "arm_mean"
    type    = "double"
    comment = "Unweighted mean over shared paired tasks (or candidate tasks when no_baseline) of per-task mean metric values for this arm."
  }
  column {
    name    = "baseline_mean"
    type    = "double"
    comment = "Unweighted mean over shared paired tasks of per-task mean metric values for the baseline."
  }
  column {
    name    = "delta"
    type    = "double"
    comment = "cand - base in raw units, never flipped for lower_is_better (the UI reads direction)."
  }
  column {
    name    = "ci_low"
    type    = "double"
    comment = "Lower bound of the paired 95% t-interval from gate.py interval(); null unless ci_status is ok."
  }
  column {
    name    = "ci_high"
    type    = "double"
    comment = "Upper bound of the paired 95% t-interval from gate.py interval(); null unless ci_status is ok."
  }
  column {
    name    = "se"
    type    = "double"
    comment = "Standard error of paired per-task metric differences."
  }
  column {
    name    = "mde"
    type    = "double"
    comment = "Minimum detectable effect at 5% two-sided, 80% power; null unless ci_status is ok."
  }
  column {
    name     = "n_tasks"
    type     = "bigint"
    nullable = false
    comment  = "Number of shared paired tasks with at least one valid trial containing rewards['metric.<name>'] in both candidate and baseline."
  }
  column {
    name    = "cand_tasks"
    type    = "bigint"
    comment = "Number of candidate tasks with at least one valid trial containing rewards['metric.<name>']."
  }
  column {
    name    = "cand_trials"
    type    = "bigint"
    comment = "Count of counted candidate trials whose rewards map contains metric.<name> (missing keys excluded, never 0)."
  }
  column {
    name    = "baseline_trials"
    type    = "bigint"
    comment = "Count of counted baseline trials whose rewards map contains metric.<name> (missing keys excluded, never 0)."
  }
  column {
    name    = "k_min"
    type    = "bigint"
    comment = "Minimum per-task counted trial count containing rewards['metric.<name>'] across shared tasks (or candidate tasks when no_baseline)."
  }
  column {
    name     = "ci_status"
    type     = "string"
    nullable = false
    comment  = "One of: ok, zero_variance_tie, single_task, no_baseline, suppressed, mixed_declaration, unsupported_range, out_of_range."
  }
  column {
    name    = "reason"
    type    = "string"
    comment = "Why a row is suppressed or not ok (e.g. canary, hack, incomplete, or declaration/range detail)."
  }
  column {
    name    = "baseline_run_ids"
    type    = "array<string>"
    comment = "Baseline run IDs used for pairing, matching harbor_gate_results.baseline_run_ids."
  }
  column {
    name    = "labels"
    type    = "map<string,string>"
    comment = "Per-row metadata including arm and comparison."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "harbor_gate_metric_results_eval" {
  table      = databricks_sql_table.harbor_gate_metric_results.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "harbor_gate_metric_results_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_gate_metric_results.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_gate_metric_results_approvers" {
  count      = contains(local.kit.eval_readers, local.approvers_group) ? 0 : 1
  table      = databricks_sql_table.harbor_gate_metric_results.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

# Append-only task-level quarantine ledger (next6 Spec 1): records human-adjudicated `hack_task` quarantines
# and deterministic re-proof lifts (`oracle >= 1.0`, `nop <= 0.0` under a new `task_checksum`). Metadata only
# (zero trajectories, secrets, or raw reviewer emails).
resource "databricks_sql_table" "harbor_task_quarantine" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "harbor_task_quarantine"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only ledger of task-level quarantines triggered by human hack_task reviews and deterministic re-proof lifts (oracle>=1, nop<=0 under a new task_checksum)."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "task_name"
    type     = "string"
    nullable = false
    comment  = "Harbor task name matching harbor_trials.task_name."
  }
  column {
    name     = "task_checksum"
    type     = "string"
    nullable = false
    comment  = "Broken task_checksum when event_type='quarantined'; newly proven task_checksum when event_type='lifted'."
  }
  column {
    name     = "event_type"
    type     = "string"
    nullable = false
    comment  = "'quarantined' or 'lifted'."
  }
  column {
    name     = "recorded_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when this ledger event was appended."
  }
  column {
    name    = "source_run_id"
    type    = "string"
    comment = "Run ID where hack_task occurred (quarantined) or where oracle/nop proof ran (lifted)."
  }
  column {
    name    = "source_trial_id"
    type    = "string"
    comment = "Trial ID of the human-adjudicated hack_task (quarantined) or oracle proof trial (lifted)."
  }
  column {
    name    = "replaces_checksum"
    type    = "string"
    comment = "For event_type='lifted': the quarantined task_checksum this newly proven checksum supersedes (must differ from task_checksum)."
  }
  column {
    name    = "answered_by"
    type    = "string"
    comment = "Normalized provenance only (e.g. 'human:ui', 'human:*', or 'proof:oracle_nop'); never stores raw reviewer emails."
  }
  column {
    name    = "oracle_trial_id"
    type    = "string"
    comment = "For event_type='lifted': passing oracle trial_id (reward>=1.0, reward_valid=true)."
  }
  column {
    name    = "nop_trial_id"
    type    = "string"
    comment = "For event_type='lifted': failing nop trial_id (reward<=0.0, reward_valid=true)."
  }
  column {
    name    = "reason"
    type    = "string"
    comment = "Short structured summary (no trajectory or secret content)."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "harbor_task_quarantine_eval" {
  table      = databricks_sql_table.harbor_task_quarantine.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "harbor_task_quarantine_readers" {
  for_each   = toset(local.kit.eval_readers)
  table      = databricks_sql_table.harbor_task_quarantine.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_task_quarantine_approvers" {
  count      = contains(local.kit.eval_readers, local.approvers_group) ? 0 : 1
  table      = databricks_sql_table.harbor_task_quarantine.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

# ---- Value Study Studio (Phase 0: immutable study specs, locked audit view, calibration receipts & G6 volume) ----
# Append-only revisions of pre-registered Value Studies (zero updated_at; current state resolved via
# QUALIFY row_number() OVER (PARTITION BY study_id ORDER BY revision_num DESC) = 1). Draft rows stay hidden
# from eval_readers (zero grants to eval_readers, reviewers_group, cap-trial, or admin_app_sp); approvers
# append via OBO SQL (SELECT, MODIFY) and cap-eval reads locked study digests at gate time (SELECT).
resource "databricks_sql_table" "study_specs_v1" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "study_specs_v1"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only Value Study Studio revisions (zero updated_at): intake, Step 2 brief, Step 3 value_card_digest, Step 4 metrics, Step 5 matrix, Step 6 environment, Step 7 arms plan and study_lock_digest. Approvers OBO SELECT+MODIFY and cap-eval SELECT only; drafts hidden from eval_readers."
  properties = {
    "delta.appendOnly"        = "true"
    "delta.enableRowTracking" = "true"
  }

  column {
    name     = "study_id"
    type     = "string"
    nullable = false
    comment  = "Lowercase study slug matching ^[a-z0-9][a-z0-9_-]{0,63}$."
  }
  column {
    name     = "revision_num"
    type     = "int"
    nullable = false
    comment  = "Monotonically increasing 1-based revision number per study_id."
  }
  column {
    name     = "status"
    type     = "string"
    nullable = false
    comment  = "Lifecycle state: draft, card_locked, study_locked, calibrated, running, completed, or archived."
  }
  column {
    name     = "current_step"
    type     = "int"
    nullable = false
    comment  = "Active Study Studio step number (1..10)."
  }
  column {
    name     = "owner_user"
    type     = "string"
    nullable = false
    comment  = "OBO approver principal that appended this revision."
  }
  column {
    name    = "assistant_session_id"
    type    = "string"
    comment = "Optional linked In-App Kit Assistant session ID."
  }
  column {
    name     = "subject_json"
    type     = "string"
    nullable = false
    comment  = "Canonical JSON of Step 1 subject intake (example_ids, subject_kind, subject_ref)."
  }
  column {
    name    = "purpose_brief_json"
    type    = "string"
    comment = "Canonical JSON of Step 2 grounded purpose brief (summary, citations, pillars, out_of_scope)."
  }
  column {
    name    = "value_card_json"
    type    = "string"
    comment = "Canonical JSON of Step 3 pre-registered Value-Hypothesis Card (claims, ground truth, falsifiers)."
  }
  column {
    name    = "value_card_digest"
    type    = "string"
    comment = "Immutable Stage 1 SHA-256 over canonical value_card_json, sealed at Step 3."
  }
  column {
    name    = "card_locked_at"
    type    = "timestamp"
    comment = "UTC timestamp when Stage 1 Value Card lock was sealed."
  }
  column {
    name    = "card_locked_by"
    type    = "string"
    comment = "OBO approver principal who sealed Stage 1 Value Card lock."
  }
  column {
    name    = "metrics_json"
    type    = "string"
    comment = "Canonical JSON of Step 4 declarative G3 metric templates."
  }
  column {
    name    = "claims_matrix_json"
    type    = "string"
    comment = "Canonical JSON of Step 5 claims-to-tasks coverage matrix."
  }
  column {
    name    = "environment_json"
    type    = "string"
    comment = "Canonical JSON of Step 6 environment specification and allowed CLI executables."
  }
  column {
    name    = "arms_plan_json"
    type    = "string"
    comment = "Canonical JSON of Step 7 Harbor job, attempts, and comparison arms plan."
  }
  column {
    name    = "study_lock_digest"
    type    = "string"
    comment = "Immutable Stage 2 SHA-256 over value_card_digest + metrics + claims_matrix + environment + arms_plan, sealed at Step 7."
  }
  column {
    name    = "study_locked_at"
    type    = "timestamp"
    comment = "UTC timestamp when Stage 2 Study Lock was sealed."
  }
  column {
    name    = "study_locked_by"
    type    = "string"
    comment = "OBO approver principal who sealed Stage 2 Study Lock."
  }
  column {
    name     = "created_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when this immutable revision row was appended."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "study_specs_v1_approvers" {
  table      = databricks_sql_table.study_specs_v1.id
  principal  = local.approvers_group
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "study_specs_v1_eval" {
  table      = databricks_sql_table.study_specs_v1.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

# Explicit 20-column UC view exposing only non-draft study revisions for workspace audit while keeping draft rows
# hidden from eval_readers. Approvers hold a single SELECT grant; eval_readers subtracts approvers_group (#203).
resource "databricks_sql_table" "study_specs_locked_v1" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_evals"
  name            = "study_specs_locked_v1"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "Explicit 20-column view over cap_evals.study_specs_v1 filtering WHERE status != 'draft' so eval_readers audit locked/calibrated/running/completed studies without seeing drafts."
  view_definition = templatefile("${path.module}/eval_results/study_specs_locked_v1.sql.tftpl", { catalog = local.kit.catalog })
  depends_on      = [databricks_grant.evals_ci, databricks_sql_table.study_specs_v1]
}

resource "databricks_grant" "study_specs_locked_v1_approvers" {
  table      = databricks_sql_table.study_specs_locked_v1.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

resource "databricks_grant" "study_specs_locked_v1_readers" {
  for_each   = setsubtract(toset(local.kit.eval_readers), toset([local.approvers_group]))
  table      = databricks_sql_table.study_specs_locked_v1.id
  principal  = each.key
  privileges = ["SELECT"]
}

# Append-only Step 8 non-circular trust-check calibration receipts (zero updated_at). Written by cap-eval
# (SELECT, MODIFY); read by approvers (SELECT) and eval_readers minus approvers_group (#203).
resource "databricks_sql_table" "study_calibration_v1" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_evals"
  name               = "study_calibration_v1"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only Step 8 Value Study Studio trust-check calibration receipts (zero updated_at): cap-known-answer mutant FP bound, solve/nop pass rates, and single-window A/A + known-bad gate verdicts."
  properties = {
    "delta.appendOnly"        = "true"
    "delta.enableRowTracking" = "true"
  }

  column {
    name     = "calibration_id"
    type     = "string"
    nullable = false
    comment  = "Unique calibration receipt identifier."
  }
  column {
    name     = "study_id"
    type     = "string"
    nullable = false
    comment  = "Study ID matching cap_evals.study_specs_v1.study_id."
  }
  column {
    name     = "value_card_digest"
    type     = "string"
    nullable = false
    comment  = "Stage 1 value_card_digest locked when calibration ran."
  }
  column {
    name     = "study_lock_digest"
    type     = "string"
    nullable = false
    comment  = "Stage 2 study_lock_digest locked when calibration ran."
  }
  column {
    name     = "suite_digest"
    type     = "string"
    nullable = false
    comment  = "SHA-256 digest of the suite calibrated."
  }
  column {
    name    = "known_answer_job_run_id"
    type    = "bigint"
    comment = "Databricks Job run ID of cap-known-answer."
  }
  column {
    name    = "known_answer_fp_upper_bound"
    type    = "double"
    comment = "Upper bound on false-positive pass rate across known-bad mutants."
  }
  column {
    name    = "known_answer_reference_pass"
    type    = "double"
    comment = "Reference (oracle/solve.sh) pass rate from cap-known-answer."
  }
  column {
    name    = "known_answer_nop_pass"
    type    = "double"
    comment = "No-op baseline pass rate from cap-known-answer."
  }
  column {
    name    = "gate_cal_run_id"
    type    = "string"
    comment = "Harbor gate calibration run ID (job-<id>) for single-window A/A and known-bad checks."
  }
  column {
    name    = "aa_verdict"
    type    = "string"
    comment = "Gate verdict for the A/A null arm."
  }
  column {
    name    = "known_bad_verdict"
    type    = "string"
    comment = "Gate verdict for the known-bad arm."
  }
  column {
    name    = "known_good_verdict"
    type    = "string"
    comment = "Optional gate verdict for the known-good oracle-hint arm."
  }
  column {
    name     = "overall_trust_status"
    type     = "string"
    nullable = false
    comment  = "Overall Step 8 trust check outcome: pass, warn, or fail."
  }
  column {
    name     = "recorded_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when this immutable calibration receipt was appended."
  }
  column {
    name     = "recorded_by"
    type     = "string"
    nullable = false
    comment  = "Principal or job identity that recorded this calibration receipt."
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_grant" "study_calibration_v1_eval" {
  table      = databricks_sql_table.study_calibration_v1.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "study_calibration_v1_approvers" {
  table      = databricks_sql_table.study_calibration_v1.id
  principal  = local.approvers_group
  privileges = ["SELECT"]
}

resource "databricks_grant" "study_calibration_v1_readers" {
  for_each   = setsubtract(toset(local.kit.eval_readers), toset([local.approvers_group]))
  table      = databricks_sql_table.study_calibration_v1.id
  principal  = each.key
  privileges = ["SELECT"]
}

# Volume cap_evals.study_config is created by bundles/core/resources/volumes.yml (no inline grants).
# Holds runtime-only G6 sensitive-term denylist (/Volumes/<catalog>/cap_evals/study_config/scrub_denylist.txt),
# kept strictly outside git and kit.yaml. Granted ONLY to approvers (READ_VOLUME, WRITE_VOLUME) and cap-eval
# (READ_VOLUME); ZERO grants to eval_readers, reviewers_group, cap-trial, or admin_app_sp.
resource "databricks_grant" "study_config_approvers" {
  volume     = "${local.kit.catalog}.cap_evals.study_config"
  principal  = local.approvers_group
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

resource "databricks_grant" "study_config_eval" {
  volume     = "${local.kit.catalog}.cap_evals.study_config"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME"]
}
