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
