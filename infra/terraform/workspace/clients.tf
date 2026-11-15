# What developer machines install, published for the installer (M14): the installer itself (clients/install.sh), this environment's
# client.json (the pinned ug, harness and CLI versions) and its policy files, in the volume cap_gateway.clients under their repository paths. The developers in model_service_users
# and cap-probe read it with their own sign-in (databricks fs cat dbfs:/Volumes/...); only cap-ci, which owns it, writes it. The volume is
# here rather than in bundles/core because the files and grants below need it in the same apply.
locals {
  repo = "${path.module}/../../.."
  client_files = setunion(
    ["config/${var.environment}/client.json", "clients/install.sh"],
    fileset(local.repo, "policies/claude/${var.environment}/managed-settings.d/*.json"),
    fileset(local.repo, "policies/claude/standard/managed-settings.d/*.json"),
    fileset(local.repo, "policies/claude/strict/managed-settings.d/*.json"),
    fileset(local.repo, "policies/claude/tracing/managed-settings.d/*.json"),
    fileset(local.repo, "policies/claude/tracing/${var.environment}/managed-settings.d/*.json"),
    fileset(local.repo, "policies/codex/${var.environment}/*"),
    fileset(local.repo, "policies/codex/standard/*"),
  )
}

resource "databricks_volume" "clients" {
  catalog_name = var.catalog
  schema_name  = "cap_gateway"
  name         = "clients"
  volume_type  = "MANAGED"
  comment      = "What developer machines install: client.json and the policy files, published by Terraform (infra/terraform/workspace/clients.tf). Developers read it; only cap-ci writes it."
}

resource "databricks_file" "clients" {
  for_each = local.client_files
  source   = "${local.repo}/${each.key}"
  md5      = filemd5("${local.repo}/${each.key}")
  path     = "${databricks_volume.clients.volume_path}/${each.key}"
}

resource "databricks_grant" "clients_users" {
  for_each   = toset(var.model_service_users)
  volume     = databricks_volume.clients.id
  principal  = each.key
  privileges = ["READ_VOLUME"]
}

resource "databricks_grant" "clients_probe" {
  volume     = databricks_volume.clients.id
  principal  = data.databricks_service_principal.probe.application_id
  privileges = ["READ_VOLUME"]
}
