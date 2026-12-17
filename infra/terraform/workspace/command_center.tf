# The admin command center's data that no Databricks service records by itself (M11 Phase 1): CI runs, appended by the kit's workflows
# as cap-ci (it creates and so owns these tables), and kit service-principal secret expiry, recorded by the admins who mint secrets
# (local.kit.secret_recorders). Readers get them through obs_readers' schema-level SELECT on cap_obs. Plus the read-only grants the command
# center app's own service principal needs to list the org model services and read their grants (USE + READ_METADATA: metadata only,
# no EXECUTE, no MANAGE). The variable admin_app_name is in variables.tf.

data "databricks_app" "admin" {
  count = local.kit.admin_app_name == null ? 0 : 1
  name  = local.kit.admin_app_name
}

locals {
  admin_app_sp = local.kit.admin_app_name == null ? null : data.databricks_app.admin[0].app.service_principal_client_id
}

resource "databricks_grant" "admin_app_catalog" {
  count      = local.admin_app_sp == null ? 0 : 1
  catalog    = local.kit.catalog
  principal  = local.admin_app_sp
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "admin_app_gateway" {
  count      = local.admin_app_sp == null ? 0 : 1
  schema     = local.gateway_schema
  principal  = local.admin_app_sp
  privileges = ["USE_SCHEMA", "READ_METADATA"]
}

# Registry discovery uses only metadata. The trial principal still pulls the
# image, and only the existing publisher can add new versions.
resource "databricks_grant" "admin_app_images" {
  count      = local.admin_app_sp == null ? 0 : 1
  schema     = "${local.kit.catalog}.cap_images"
  principal  = local.admin_app_sp
  privileges = ["USE_SCHEMA", "READ_METADATA"]
}

resource "databricks_grant" "admin_app_skills_beta" {
  count      = local.admin_app_sp == null ? 0 : 1
  schema     = "${local.kit.catalog}.cap_skills_beta"
  principal  = local.admin_app_sp
  privileges = ["USE_SCHEMA", "READ_METADATA"]
}

resource "databricks_grant" "admin_app_skills_stable" {
  count      = local.admin_app_sp == null ? 0 : 1
  schema     = "${local.kit.catalog}.cap_skills_stable"
  principal  = local.admin_app_sp
  privileges = ["USE_SCHEMA", "READ_METADATA"]
}

data "databricks_service_principal" "admin_app" {
  count          = local.admin_app_sp == null ? 0 : 1
  application_id = local.admin_app_sp
}

# Holds cap-admin's SP only (empty when admin_app_name is null). bundles/evals grants this group CAN_MANAGE_RUN on
# cap-benchmark-intake, cap-benchmark-generate, cap-draft-change, cap-known-answer, cap-harbor-regression and
# cap-harbor-codex. Studio gates the last three with launch enablement, audit and spend controls.
resource "databricks_group" "benchmark_runners" {
  display_name = "cap-benchmark-runners-${var.environment}"
}

resource "databricks_group_member" "admin_app_benchmark_runner" {
  count     = local.admin_app_sp == null ? 0 : 1
  group_id  = databricks_group.benchmark_runners.id
  member_id = data.databricks_service_principal.admin_app[0].id
}

resource "databricks_sql_table" "ci_runs" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_obs"
  name               = "ci_runs"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "One row per target per run of the kit workflows that hold cap-ci's credentials (bundles, terraform-workspace), appended by the job's last steps as cap-ci: what ran, on which commit, the plan's counts and how it ended. Not the scheduled probes: each write wakes a SQL warehouse, and probe health is already in the usage rows (requester cap-probe). GitHub keeps the logs."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "recorded_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name     = "workflow"
    type     = "string"
    nullable = false
    comment  = "Workflow name, e.g. bundles, terraform-workspace, policy-accept."
  }
  column {
    name    = "job"
    type    = "string"
    comment = "Job id within the workflow."
  }
  column {
    name    = "run_id"
    type    = "string"
    comment = "The CI system's run ID."
  }
  column {
    name = "run_attempt"
    type = "int"
  }
  column {
    name    = "event"
    type    = "string"
    comment = "What started it: push, pull_request, schedule or workflow_dispatch."
  }
  column {
    name = "ref"
    type = "string"
  }
  column {
    name = "commit_sha"
    type = "string"
  }
  column {
    name    = "conclusion"
    type    = "string"
    comment = "success, failure or cancelled, as the job saw it at its last step."
  }
  column {
    name    = "plan_add"
    type    = "int"
    comment = "For plan and deploy jobs: resources a plan would add (null otherwise)."
  }
  column {
    name = "plan_change"
    type = "int"
  }
  column {
    name = "plan_delete"
    type = "int"
  }
  column {
    name = "url"
    type = "string"
  }
  # Last, so the provider adds it in place (ALTER TABLE ... ADD COLUMN ... AFTER url), never with a change to another column in the same
  # plan, which the provider refuses.
  column {
    name    = "change_id"
    type    = "string"
    comment = "cap-deploy's apply rows: the change set the run applied (change_approvals_v1.change_id). Null for CI, bootstrap and drift-check rows."
  }

  # The provider creates managed Delta tables with CREATE OR REPLACE, so a replacement would swap the history for an empty table.
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.obs_ci]
}

resource "databricks_sql_table" "secret_expiry" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_obs"
  name               = "secret_expiry"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "One row per kit service-principal OAuth secret, appended by the admin who mints it (the SP's manager), from the mint response: when it expires. Never holds a secret value. cap-ci can't list secrets: that needs the SP manager role, which only the admin holds."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "checked_at"
    type     = "timestamp"
    nullable = false
    comment  = "When the admin recorded the row (after a mint or rotation)."
  }
  column {
    name     = "principal_name"
    type     = "string"
    nullable = false
  }
  column {
    name = "application_id"
    type = "string"
  }
  column {
    name    = "secret_id"
    type    = "string"
    comment = "The secret's ID (an identifier, not the secret)."
  }
  column {
    name = "expire_time"
    type = "timestamp"
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.obs_ci]
}

# The admins who mint the kit SPs' secrets record their expiry here (docs/quickstart.md section 9, the kit-admin skill's rotation step).
resource "databricks_grant" "secret_expiry_recorders" {
  for_each   = toset(local.kit.secret_recorders)
  table      = "${local.kit.catalog}.cap_obs.secret_expiry"
  principal  = each.key
  privileges = ["MODIFY"]
  depends_on = [databricks_sql_table.secret_expiry]
}

# Append-only audit log of one-click App Actions. Approvers who use the command center must be workspace admins, or admin_user:
# the app's ACL names admin_user, and the cap-evals warehouse grants only admins (CAN_MANAGE, inherited). Approve's insert runs
# as the signed-in approver (OBO, who holds USE_SCHEMA on cap_obs via approvers_obs and SELECT/MODIFY below); cap-admin's SP
# stays 100% read-only on Unity Catalog. obs_readers automatically see who clicked what through their schema-level SELECT on cap_obs.
resource "databricks_sql_table" "app_actions" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_obs"
  name               = "app_actions_v1"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Append-only audit log of one-click App Actions, inserted by the signed-in human approver (OBO). obs_readers automatically see who clicked what via schema-level SELECT on cap_obs. Append-only; never edit or delete."
  properties = {
    "delta.appendOnly"               = "true"
    "delta.enableRowTracking"        = "true"
    "delta.autoOptimize.autoCompact" = "false"
    "delta.logRetentionDuration"     = "interval 3650 days"
  }

  column {
    name     = "action_id"
    type     = "string"
    nullable = false
  }
  column {
    name     = "clicked_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name     = "clicked_by"
    type     = "string"
    nullable = false
  }
  column {
    name     = "action_name"
    type     = "string"
    nullable = false
  }
  column {
    name     = "target_resource"
    type     = "string"
    nullable = false
  }
  column {
    name     = "params_sha256"
    type     = "string"
    nullable = false
  }
  column {
    name     = "params_summary"
    type     = "string"
    nullable = false
  }
  column {
    name     = "confirm_token_id"
    type     = "string"
    nullable = false
  }
  column {
    name    = "estimated_cost_usd"
    type    = "double"
    comment = "Estimated cost in USD; NULL when unpriced (never 0.0)."
  }
  column {
    name     = "status"
    type     = "string"
    nullable = false
  }
  column {
    name = "result_run_id"
    type = "string"
  }
  column {
    name = "result_ref"
    type = "string"
  }
  column {
    name = "error_code"
    type = "string"
  }

  # The provider creates managed Delta tables with CREATE OR REPLACE, so a replacement would swap the history for an empty table.
  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
  depends_on = [databricks_grant.obs_ci]
}

# MODIFY is INSERT here (appendOnly refuses UPDATE and DELETE).
resource "databricks_grant" "app_actions" {
  table      = databricks_sql_table.app_actions.id
  principal  = local.approvers_group
  privileges = ["SELECT", "MODIFY"]
}
