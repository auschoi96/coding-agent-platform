provider "databricks" {
  profile = var.databricks_profile
}

locals {
  gateway_schema = "${var.catalog}.cap_gateway"
  model_services = ["coding_default", "coding_fast"]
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

# Pushes -sandbox images to Artifact Registry (evals/harbor/sandbox-image). Created by hand during the image spike.
import {
  to = databricks_service_principal.image_publisher
  id = "76543068115285"
}

resource "databricks_service_principal" "image_publisher" {
  display_name = "cap-image-publisher"
}

# ---- Catalog and schema access ----------------------------------------------------

# CI applies this configuration, which reads and changes grants across the kit catalog (including catalog-level grants).
resource "databricks_grant" "catalog_ci" {
  catalog    = var.catalog
  principal  = databricks_service_principal.ci.application_id
  privileges = ["USE_CATALOG", "USE_SCHEMA", "MANAGE"]
}

resource "databricks_grant" "catalog_probe" {
  catalog    = var.catalog
  principal  = databricks_service_principal.probe.application_id
  privileges = ["USE_CATALOG"]
}

import {
  to = databricks_grant.catalog_image_publisher
  id = "catalog/${var.catalog}/355ef0a0-4070-460f-8757-99bb9117a275"
}

resource "databricks_grant" "catalog_image_publisher" {
  catalog    = var.catalog
  principal  = databricks_service_principal.image_publisher.application_id
  privileges = ["USE_CATALOG"]
}

import {
  to = databricks_grant.images_image_publisher
  id = "schema/${var.catalog}.cap_images/355ef0a0-4070-460f-8757-99bb9117a275"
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

# ---- Gateway services ---------------------------------------------------------------

resource "databricks_grant" "model_service_probe" {
  for_each      = toset(local.model_services)
  model_service = "${local.gateway_schema}.${each.key}"
  principal     = databricks_service_principal.probe.application_id
  privileges    = ["EXECUTE"]
}

# DeepWiki: public, unauthenticated MCP server for repository docs. Shows the customer pattern
# (schema-level UC connection -> MCP service -> EXECUTE grant) without a credential.
resource "databricks_connection" "deepwiki" {
  name            = "deepwiki"
  parent          = "schemas/${local.gateway_schema}"
  connection_type = "HTTP"
  comment         = "Coding-agent platform kit - DeepWiki MCP server (public, no auth)."
  # An HTTP connection with no auth option attempts OAuth dynamic client registration, which DeepWiki doesn't serve.
  # DeepWiki ignores the Authorization header, so a placeholder bearer token selects static auth. It is not a secret.
  options = {
    host         = "https://mcp.deepwiki.com"
    port         = "443"
    base_path    = "/mcp"
    auth_scheme  = "bearer"
    bearer_token = "unused"
  }
}

resource "databricks_ai_gateway_mcp_service" "deepwiki" {
  parent         = "schemas/${local.gateway_schema}"
  mcp_service_id = "deepwiki"
  comment        = "Coding-agent platform kit - DeepWiki repository docs Q&A."
  config = {
    source_connection = {
      name = "connections/${databricks_connection.deepwiki.full_name}"
    }
  }
}

resource "databricks_grant" "mcp_deepwiki_probe" {
  mcp_service = "${local.gateway_schema}.${databricks_ai_gateway_mcp_service.deepwiki.mcp_service_id}"
  principal   = databricks_service_principal.probe.application_id
  privileges  = ["EXECUTE"]
}
