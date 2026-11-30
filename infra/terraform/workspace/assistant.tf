# In-app kit assistant (M17 Phase 2, PR-7a): dedicated admin-only model service grant (cap_gateway.cap_assistant) and
# strictly owner-isolated session storage (<catalog>.cap_assistant.assistant_sessions_v1).
#
# Security & governance invariants:
# - The cap_assistant schema is created by bundles/core (resources/schemas.yml), never via SQL CREATE SCHEMA.
# - Separate from cap_obs (where obs_readers holds schema-wide SELECT) and cap_traces (where trace_row_filter applies).
# - cap_gateway.cap_assistant is never listed in coding-agent-config.json and is granted only to local.approvers_group
#   (dropped immediately when "cap_assistant" appears in config/<environment>/kill-switch.json).
# - cap-admin's own service principal gets zero EXECUTE grants on cap_assistant and zero grants on cap_assistant schema/table.
# - Every databricks_grant on a kit-owned securable with potential principal overlap uses setsubtract (#203).
# - The owner-only row filter is mandatory (always attached before SELECT/MODIFY is granted), with zero governed tags.

locals {
  assistant_schema         = "${local.kit.catalog}.cap_assistant"
  assistant_filter_fn_name = "${local.assistant_schema}.assistant_session_owner_only"
  assistant_sessions_fqn   = "${local.assistant_schema}.assistant_sessions_v1"
}

# ---- Gateway access for the assistant service (approvers only, kill-switch governed) ----

# Approvers need USE_SCHEMA on cap_gateway to call cap_gateway.cap_assistant. If local.approvers_group is already in
# local.kit.model_service_users, databricks_grant.gateway_users (main.tf) already holds its authoritative grant on cap_gateway (#203).
resource "databricks_grant" "gateway_approvers" {
  for_each   = setsubtract(toset([local.approvers_group]), toset(local.kit.model_service_users))
  schema     = local.gateway_schema
  principal  = each.key
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "model_service_assistant" {
  count         = local.assistant_live ? 1 : 0
  model_service = "${local.gateway_schema}.${local.assistant_service}"
  principal     = local.approvers_group
  privileges    = ["EXECUTE"]
}

# ---- Dedicated cap_assistant schema, sessions table, and mandatory owner-only row filter ----

resource "databricks_grant" "assistant_ci" {
  schema     = local.assistant_schema
  principal  = data.databricks_service_principal.ci.application_id
  privileges = ["USE_SCHEMA", "CREATE_TABLE", "CREATE_FUNCTION"]
}

resource "databricks_sql_table" "assistant_sessions" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_assistant"
  name               = "assistant_sessions_v1"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Per-user conversation sessions for the in-app kit assistant (M17 Phase 2). Protected by mandatory owner_user = current_user() row filter and Delta commit-author verification. Expired sessions are hidden; Delete conversation removes the row (Delta keeps history until VACUUM)."
  properties = {
    "delta.enableRowTracking" = "true"
  }

  column {
    name     = "session_id"
    type     = "string"
    nullable = false
  }
  column {
    name     = "owner_user"
    type     = "string"
    nullable = false
    comment  = "Authenticated user email (current_user() at write time); enforced by mandatory row filter and Delta history author check."
  }
  column {
    name     = "title"
    type     = "string"
    nullable = false
  }
  column {
    name     = "created_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name     = "updated_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name     = "expires_at"
    type     = "timestamp"
    nullable = false
  }
  column {
    name     = "messages_json"
    type     = "string"
    nullable = false
  }
  column {
    name     = "total_input_tokens"
    type     = "bigint"
    nullable = false
  }
  column {
    name     = "total_cache_read_tokens"
    type     = "bigint"
    nullable = false
  }
  column {
    name     = "total_output_tokens"
    type     = "bigint"
    nullable = false
  }
  column {
    name     = "deleted"
    type     = "boolean"
    nullable = false
  }

  # Managed Delta table: replacement would run CREATE OR REPLACE and wipe session history.
  lifecycle {
    prevent_destroy = true
  }
  depends_on = [databricks_grant.assistant_ci]
}

# Mandatory row-filter SQL UDF (zero governed tags). Verified via Unity Catalog GET after statement execution so a failed
# SQL statement fails the apply instead of succeeding on an HTTP 200 status=FAILED response.
resource "restful_operation" "assistant_session_owner_filter_fn" {
  path   = "/api/2.0/sql/statements"
  method = "POST"
  body = {
    warehouse_id    = local.kit.warehouse_id
    wait_timeout    = "50s"
    on_wait_timeout = "CONTINUE"
    statement       = "CREATE OR REPLACE FUNCTION ${local.assistant_filter_fn_name}(owner_user STRING) RETURNS BOOLEAN COMMENT 'Mandatory row filter for cap_assistant.assistant_sessions_v1: each user sees only their own rows.' RETURN lower(owner_user) = lower(current_user())"
  }
  poll = {
    url_locator    = "exact./api/2.1/unity-catalog/functions/${lower(local.assistant_filter_fn_name)}"
    status_locator = "body.full_name"
    status = {
      success = lower(local.assistant_filter_fn_name)
    }
  }
  delete_path   = "/api/2.0/sql/statements"
  delete_method = "POST"
  delete_body = {
    warehouse_id    = local.kit.warehouse_id
    wait_timeout    = "50s"
    on_wait_timeout = "CONTINUE"
    statement       = "DROP FUNCTION IF EXISTS ${local.assistant_filter_fn_name}"
  }
  output_attrs = ["status.state"]
  depends_on   = [databricks_grant.assistant_ci]
}

# Attach the mandatory owner-only row filter directly to assistant_sessions_v1 (always on, never optional, no governed tags).
# Verified via Unity Catalog GET /tables/<fqn> checking row_filter.function_name.
resource "restful_operation" "assistant_session_owner_row_filter" {
  path   = "/api/2.0/sql/statements"
  method = "POST"
  body = {
    warehouse_id    = local.kit.warehouse_id
    wait_timeout    = "50s"
    on_wait_timeout = "CONTINUE"
    statement       = "ALTER TABLE ${local.assistant_sessions_fqn} SET ROW FILTER ${local.assistant_filter_fn_name} ON (owner_user)"
  }
  poll = {
    url_locator    = "exact./api/2.1/unity-catalog/tables/${lower(local.assistant_sessions_fqn)}"
    status_locator = "body.row_filter.function_name"
    status = {
      success = lower(local.assistant_filter_fn_name)
    }
  }
  delete_path   = "/api/2.0/sql/statements"
  delete_method = "POST"
  delete_body = {
    warehouse_id    = local.kit.warehouse_id
    wait_timeout    = "50s"
    on_wait_timeout = "CONTINUE"
    statement       = "ALTER TABLE ${local.assistant_sessions_fqn} DROP ROW FILTER"
  }
  output_attrs = ["status.state"]
  depends_on = [
    databricks_sql_table.assistant_sessions,
    restful_operation.assistant_session_owner_filter_fn,
  ]
}

# Approvers read/write their own assistant sessions via OBO SQL (never obs_readers, never cap-admin SP).
# Table SELECT/MODIFY depends on the mandatory row filter being attached first.
resource "databricks_grant" "assistant_approvers_schema" {
  schema     = local.assistant_schema
  principal  = local.approvers_group
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "assistant_sessions_approvers" {
  table      = databricks_sql_table.assistant_sessions.id
  principal  = local.approvers_group
  privileges = ["SELECT", "MODIFY"]
  depends_on = [restful_operation.assistant_session_owner_row_filter]
}
