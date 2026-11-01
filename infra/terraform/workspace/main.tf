provider "databricks" {
  profile = var.databricks_profile
}

locals {
  gateway_schema = "${var.catalog}.cap_gateway"
  model_services = ["coding_default", "coding_fast", "coding_codex"]
  # Kill switch: every EXECUTE grant below is dropped for the services listed in config/<environment>/kill-switch.json.
  # UC DENY policies can't deny EXECUTE (only MANAGE ACCESS CONTROL), so revoking is the server-side kill.
  killed_model_services = jsondecode(file("${path.module}/../../../config/${var.environment}/kill-switch.json")).killed_model_services
  live_model_services   = setsubtract(local.model_services, local.killed_model_services)
  # Trace location of MLflow experiment cap-evals (bundles/core), table prefix "cap_evals".
  eval_trace_tables = ["cap_evals_otel_spans", "cap_evals_otel_logs", "cap_evals_otel_metrics", "cap_evals_otel_annotations"]
  eval_trace_views  = ["cap_evals_trace_unified", "cap_evals_trace_metadata"]
}

# ---- Service principals ----------------------------------------------------------

resource "databricks_service_principal" "ci" {
  display_name = "cap-ci"
}

# Calls the gateway like a developer would: consumer entitlement plus EXECUTE on the org services.
resource "databricks_service_principal" "probe" {
  display_name      = "cap-probe"
  workspace_consume = true
}

# Pushes -sandbox images to Artifact Registry (evals/harbor/sandbox-image).
resource "databricks_service_principal" "image_publisher" {
  display_name = "cap-image-publisher"
}

# Runs the Harbor regression eval Job (bundles/evals): creates the trial sandboxes, calls the gateway, writes traces and results.
# SQL access: MLflow reads and annotates UC-stored traces through a SQL warehouse, and the warehouse APIs need it.
resource "databricks_service_principal" "eval" {
  display_name          = "cap-eval"
  workspace_access      = true
  databricks_sql_access = true
}

# Deploying a Job with run_as cap-eval needs the servicePrincipal.user role on it; workspace admin isn't enough. This rule
# set is authoritative, so it also keeps cap-ci (which creates the SP) as its manager.
resource "databricks_access_control_rule_set" "eval" {
  name = "accounts/${var.account_id}/servicePrincipals/${databricks_service_principal.eval.application_id}/ruleSets/default"
  grant_rules {
    principals = [databricks_service_principal.ci.acl_principal_id]
    role       = "roles/servicePrincipal.manager"
  }
  grant_rules {
    principals = concat([databricks_service_principal.ci.acl_principal_id], var.eval_job_deployers)
    role       = "roles/servicePrincipal.user"
  }
}

# ---- Catalog and schema access ----------------------------------------------------

# CI applies this configuration, which reads and changes grants across the kit catalog (including catalog-level grants).
resource "databricks_grant" "catalog_ci" {
  catalog    = var.catalog
  principal  = databricks_service_principal.ci.application_id
  privileges = ["USE_CATALOG", "USE_SCHEMA", "MANAGE"]
}

# CI creates and owns the T0 views (t0_views.tf); catalog MANAGE doesn't include CREATE TABLE.
resource "databricks_grant" "obs_ci" {
  schema     = "${var.catalog}.cap_obs"
  principal  = databricks_service_principal.ci.application_id
  privileges = ["USE_SCHEMA", "CREATE_TABLE"]
}

# CI deploys the org model services (bundles/core). Catalog MANAGE doesn't include CREATE SERVICE; until coding_codex, every service
# had been created by the developer and bound into CI's bundle state.
resource "databricks_grant" "gateway_ci" {
  schema     = local.gateway_schema
  principal  = databricks_service_principal.ci.application_id
  privileges = ["CREATE_SERVICE"]
}

# The T0 dashboard queries with each viewer's rights and an alert with its owner's; owning the catalog doesn't grant reads.
resource "databricks_grant" "obs_readers" {
  for_each   = toset(var.obs_readers)
  schema     = "${var.catalog}.cap_obs"
  principal  = each.key
  privileges = ["USE_SCHEMA", "SELECT"]
}

resource "databricks_grant" "catalog_probe" {
  catalog    = var.catalog
  principal  = databricks_service_principal.probe.application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "catalog_image_publisher" {
  catalog    = var.catalog
  principal  = databricks_service_principal.image_publisher.application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "images_image_publisher" {
  schema     = "${var.catalog}.cap_images"
  principal  = databricks_service_principal.image_publisher.application_id
  privileges = ["USE_SCHEMA", "CREATE_VOLUME", "WRITE_VOLUME", "READ_VOLUME"]
}

resource "databricks_grant" "gateway_probe" {
  schema     = local.gateway_schema
  principal  = databricks_service_principal.probe.application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "catalog_eval" {
  catalog    = var.catalog
  principal  = databricks_service_principal.eval.application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "gateway_eval" {
  schema     = local.gateway_schema
  principal  = databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA"]
}

# Trials start from the -sandbox task images.
resource "databricks_grant" "images_eval" {
  schema     = "${var.catalog}.cap_images"
  principal  = databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA", "READ_VOLUME"]
}

resource "databricks_grant" "evals_eval" {
  schema     = "${var.catalog}.cap_evals"
  principal  = databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "harbor_runs_eval" {
  volume     = "${var.catalog}.cap_evals.harbor_runs"
  principal  = databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

resource "databricks_grant" "traces_eval" {
  schema     = "${var.catalog}.cap_traces"
  principal  = databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA"]
}

# Only the eval experiment's trace location: OTel spans in, reward feedback into the annotations table.
resource "databricks_grant" "eval_traces_eval" {
  for_each   = toset(local.eval_trace_tables)
  table      = "${var.catalog}.cap_traces.${each.key}"
  principal  = databricks_service_principal.eval.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "eval_trace_views_eval" {
  for_each   = toset(local.eval_trace_views)
  table      = "${var.catalog}.cap_traces.${each.key}"
  principal  = databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

# ---- Gateway services ---------------------------------------------------------------

resource "databricks_grant" "model_service_probe" {
  for_each      = local.live_model_services
  model_service = "${local.gateway_schema}.${each.key}"
  principal     = databricks_service_principal.probe.application_id
  privileges    = ["EXECUTE"]
}

resource "databricks_grant" "model_service_eval" {
  for_each      = local.live_model_services
  model_service = "${local.gateway_schema}.${each.key}"
  principal     = databricks_service_principal.eval.application_id
  privileges    = ["EXECUTE"]
}
