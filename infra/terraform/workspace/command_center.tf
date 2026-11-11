# The admin command center's data that no Databricks service records by itself (M11 Phase 1): CI runs, drift checks and kit
# service-principal secret expiry, appended by the kit's workflows as cap-ci (it creates and so owns these tables). Readers get them
# through obs_readers' schema-level SELECT on cap_obs. Plus the read-only grants the command center app's own service principal needs to
# list the org model services and read their grants (USE + READ_METADATA: metadata only, no EXECUTE, no MANAGE). The variable
# admin_app_name is in variables.tf.

data "databricks_app" "admin" {
  count = var.admin_app_name == null ? 0 : 1
  name  = var.admin_app_name
}

locals {
  admin_app_sp = var.admin_app_name == null ? null : data.databricks_app.admin[0].app.service_principal_client_id
}

resource "databricks_grant" "admin_app_catalog" {
  count      = local.admin_app_sp == null ? 0 : 1
  catalog    = var.catalog
  principal  = local.admin_app_sp
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "admin_app_gateway" {
  count      = local.admin_app_sp == null ? 0 : 1
  schema     = local.gateway_schema
  principal  = local.admin_app_sp
  privileges = ["USE_SCHEMA", "READ_METADATA"]
}

resource "databricks_sql_table" "ci_runs" {
  catalog_name       = var.catalog
  schema_name        = "cap_obs"
  name               = "ci_runs"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = var.warehouse_id
  comment            = "One row per run of the kit's low-frequency workflow jobs (bundles, terraform-workspace, policy-accept, config-check, sandbox-images), appended by the job's last step as cap-ci: what ran, on which commit, and how it ended. Not the scheduled probes: each write wakes a SQL warehouse, and probe health is already in the usage rows (requester cap-probe). GitHub keeps the logs."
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

  # The provider creates managed Delta tables with CREATE OR REPLACE, so a replacement would swap the history for an empty table.
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.obs_ci]
}

resource "databricks_sql_table" "drift_checks" {
  catalog_name       = var.catalog
  schema_name        = "cap_obs"
  name               = "drift_checks"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = var.warehouse_id
  comment            = "One row per target per scheduled drift check, appended as cap-ci: what a plan of the deployed commit would change. Zero adds, changes and deletes means the workspace matches the repository."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "checked_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name     = "target"
    type     = "string"
    nullable = false
    comment  = "bundles/core, bundles/telemetry, bundles/evals, bundles/admin or infra/terraform/workspace."
  }
  column {
    name = "commit_sha"
    type = "string"
  }
  column {
    name = "plan_add"
    type = "int"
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
    name    = "ok"
    type    = "boolean"
    comment = "False when the plan itself failed; the counts are then null."
  }
  column {
    name = "url"
    type = "string"
  }

  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.obs_ci]
}

resource "databricks_sql_table" "secret_expiry" {
  catalog_name       = var.catalog
  schema_name        = "cap_obs"
  name               = "secret_expiry"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = var.warehouse_id
  comment            = "One row per kit service-principal OAuth secret per scheduled check, appended as cap-ci (a workspace admin, so it can list secret metadata): when each secret expires. Never holds a secret value."
  properties = {
    "delta.appendOnly" = "true"
  }

  column {
    name     = "checked_at"
    type     = "timestamp"
    nullable = false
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
