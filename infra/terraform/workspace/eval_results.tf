# ---- Eval results (cap_evals) ---------------------------------------------------------
# One row per Harbor trial, appended by both eval Jobs (evals/harbor/cap_harbor/results.py), and a view that joins each trial to its gateway
# usage rows. Bundles have no table resource, so both live here, like the T0 views. Adding a column alters the table in place; the provider
# refuses a type change at plan time.

resource "databricks_grant" "evals_ci" {
  schema     = "${var.catalog}.cap_evals"
  principal  = databricks_service_principal.ci.application_id
  privileges = ["USE_SCHEMA", "CREATE_TABLE"]
}

resource "databricks_sql_table" "harbor_trials" {
  catalog_name       = var.catalog
  schema_name        = "cap_evals"
  name               = "harbor_trials"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = var.warehouse_id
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
    comment = "Harbor's FailureCause for exception_type (sandbox_failed, model_provider_failed, agent_exhausted_budget, ...); null when the trial raised nothing."
  }
  column {
    name    = "retryable"
    type    = "boolean"
    comment = "Harbor's retry policy for the exception; null when the trial raised nothing."
  }
  column {
    name    = "reward_valid"
    type    = "boolean"
    comment = "Whether the reward measures the agent: no exception, or one Harbor attributes to the agent (budget, refusal)."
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

  # The provider creates managed Delta tables with CREATE OR REPLACE, so a replacement would swap the history for an empty table. If state
  # is lost, import the table instead of applying (README).
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.evals_ci]
}

resource "databricks_sql_table" "harbor_trial_usage" {
  catalog_name    = var.catalog
  schema_name     = "cap_evals"
  name            = "harbor_trial_usage"
  table_type      = "VIEW"
  warehouse_id    = var.warehouse_id
  comment         = "harbor_trials joined to each trial's gateway usage rows on client_session_id: outcome, requests by status, destination models and an estimated list cost. Usage rows lag about 25 minutes, billing longer."
  view_definition = templatefile("${path.module}/eval_results/harbor_trial_usage.sql.tftpl", { catalog = var.catalog })
  depends_on      = [databricks_sql_table.harbor_trials, databricks_sql_table.gateway_requests, databricks_sql_table.gateway_cost_daily]
}

resource "databricks_grant" "harbor_trials_eval" {
  table      = databricks_sql_table.harbor_trials.id
  principal  = databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

# The regression gate (evals/harbor/cap_harbor/gate.py) runs as cap-eval and reads each trial's gateway rows.
resource "databricks_grant" "harbor_trial_usage_eval" {
  table      = databricks_sql_table.harbor_trial_usage.id
  principal  = databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "evals_readers" {
  for_each   = toset(var.eval_readers)
  schema     = "${var.catalog}.cap_evals"
  principal  = each.key
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "harbor_trials_readers" {
  for_each   = toset(var.eval_readers)
  table      = databricks_sql_table.harbor_trials.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "harbor_trial_usage_readers" {
  for_each   = toset(var.eval_readers)
  table      = databricks_sql_table.harbor_trial_usage.id
  principal  = each.key
  privileges = ["SELECT"]
}
