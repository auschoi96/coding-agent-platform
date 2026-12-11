# ---- T0 views (cap_obs) -------------------------------------------------------------
# Workspace-filtered views over the account-wide system tables. Bundles have no view resource, so they live here; the T0
# dashboard and alerts in bundles/telemetry read them. A view runs with its owner's rights, so readers need SELECT on the
# view, not on the system tables.

locals {
  t0_vars = { catalog = local.kit.catalog, workspace_id = local.kit.workspace_id }
}

resource "databricks_sql_table" "gateway_requests" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_obs"
  name            = "gateway_requests"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "One row per Unity Gateway request in this workspace (system.ai_gateway.usage). Rows lag about 25 minutes."
  view_definition = templatefile("${path.module}/t0/gateway_requests.sql.tftpl", local.t0_vars)
  depends_on      = [databricks_grant.obs_ci]
}

resource "databricks_sql_table" "gateway_daily" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_obs"
  name            = "gateway_daily"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "Daily gateway requests, outcomes, tokens and latency per service, requester and coding agent. Latency counts 2xx only."
  view_definition = templatefile("${path.module}/t0/gateway_daily.sql.tftpl", local.t0_vars)
  depends_on      = [databricks_grant.obs_ci, databricks_sql_table.gateway_requests]
}

resource "databricks_sql_table" "gateway_cost_daily" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_obs"
  name            = "gateway_cost_daily"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "Daily DBUs and list cost of gateway traffic in this workspace (system.billing.usage x list_prices), per service."
  view_definition = templatefile("${path.module}/t0/gateway_cost_daily.sql.tftpl", local.t0_vars)
  depends_on      = [databricks_grant.obs_ci]
}

# Precomputed 7-day usage rollups in cap_obs, refreshed atomically (INSERT OVERWRITE TABLE) by bundles/telemetry's
# [cap] Usage rollup Job so hot command-center queries read managed Delta instead of recompiling deltasharing system
# views on every load. Rebuildable from gateway_daily + gateway_cost_daily (no prevent_destroy); obs_readers already
# holds schema-wide SELECT on cap_obs (zero extra grants; admin_app_sp remains at 0 grants).

resource "databricks_sql_table" "service_usage_7d_rollup" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_obs"
  name               = "service_usage_7d_rollup"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Precomputed 7-day (incl. today UTC) per-service model usage and list cost, refreshed by [cap] Usage rollup from gateway_daily and gateway_cost_daily."

  column {
    name     = "service_name"
    type     = "string"
    nullable = false
  }
  column {
    name = "requests"
    type = "bigint"
  }
  column {
    name = "succeeded"
    type = "bigint"
  }
  column {
    name = "throttled"
    type = "bigint"
  }
  column {
    name = "denied"
    type = "bigint"
  }
  column {
    name = "server_errors"
    type = "bigint"
  }
  column {
    name = "worst_daily_p95_ms"
    type = "bigint"
  }
  column {
    name = "output_tokens"
    type = "bigint"
  }
  column {
    name = "requesters"
    type = "bigint"
  }
  column {
    name = "list_cost"
    type = "double"
  }
  column {
    name = "currency_code"
    type = "string"
  }
  column {
    name     = "refreshed_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when [cap] Usage rollup last populated this snapshot."
  }

  depends_on = [databricks_grant.obs_ci]
}

resource "databricks_sql_table" "service_usage_daily_7d_rollup" {
  catalog_name       = local.kit.catalog
  schema_name        = "cap_obs"
  name               = "service_usage_daily_7d_rollup"
  table_type         = "MANAGED"
  data_source_format = "DELTA"
  warehouse_id       = local.kit.warehouse_id
  comment            = "Precomputed daily per-service model usage, errors, list cost, and unpriced row count over the last 7 completed UTC days, refreshed by [cap] Usage rollup."

  column {
    name     = "event_date"
    type     = "date"
    nullable = false
  }
  column {
    name     = "service_name"
    type     = "string"
    nullable = false
  }
  column {
    name = "requests"
    type = "bigint"
  }
  column {
    name = "throttled"
    type = "bigint"
  }
  column {
    name = "denied"
    type = "bigint"
  }
  column {
    name = "server_errors"
    type = "bigint"
  }
  column {
    name = "list_cost"
    type = "double"
  }
  column {
    name = "unpriced_rows"
    type = "bigint"
  }
  column {
    name = "currency_code"
    type = "string"
  }
  column {
    name     = "refreshed_at"
    type     = "timestamp"
    nullable = false
    comment  = "UTC timestamp when [cap] Usage rollup last populated this snapshot."
  }

  depends_on = [databricks_grant.obs_ci]
}
