# What developer machines install, published for the installer: the installer itself (clients/install.sh), this environment's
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
  catalog_name = local.kit.catalog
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

# The change manifest: one file under changes/ named after a digest of what the eval trials get from this repository, so the evals run again
# after a change to it: the coding-agent config (its MCP servers and skills go to every trial), the client pins (the harness versions the
# evals bundle installs), the model services (bundles/core) and the Claude Code policy tier and developer drop-ins the trials install
# (from this volume, below). A change makes a new file, which the file arrival trigger of the evals bundle's Job
# cap-evals-on-change watches for; a file overwritten in place doesn't fire such a trigger (Databricks docs, "Trigger jobs when new files
# arrive", Limitations). Terraform removes the previous manifest. Written after the config and the published files, so a failed apply
# leaves the old manifest and its retry still fires. The evals bundle deploys separately, so cap-evals-on-change first waits until the
# wheel each eval Job installs holds these files, and each eval Job checks its copy once more (evals/harbor/wait_for_deploy.py).
locals {
  trial_inputs = setunion(
    ["config/${var.environment}/coding-agent-config.json", "config/${var.environment}/client.json"],
    fileset(local.repo, "bundles/core/resources/model_services*.yml"),
  )
  # What the trials read from this volume at run time (the eval Job's --developer-settings and --policy-tier): the Claude Code standard tier
  # and the environment's developer drop-ins (with the key from the Sandbox's own token, evals/harbor/harbor_job.py trial_settings). Keyed
  # clients:<path> with the md5 of the published content (the repository file today; a rendered template's own md5 if they become
  # templates), so wait_for_deploy.py compares them with this volume, not the wheel.
  trial_published = setunion(
    fileset(local.repo, "policies/claude/standard/managed-settings.d/*.json"),
    fileset(local.repo, "policies/claude/${var.environment}/managed-settings.d/*.json"),
  )
  change_manifest = jsonencode(merge(
    { for f in local.trial_inputs : f => filemd5("${local.repo}/${f}") },
    { for f in local.trial_published : "clients:${f}" => filemd5("${local.repo}/${f}") },
  ))
}

resource "databricks_file" "change_manifest" {
  content_base64 = base64encode(local.change_manifest)
  path           = "${databricks_volume.clients.volume_path}/changes/${substr(sha256(local.change_manifest), 0, 16)}.json"
  depends_on     = [restful_resource.coding_agent_config, databricks_file.clients]
}

# cap-eval runs the eval Jobs, whose first task reads the newest manifest (wait_for_deploy.py).
resource "databricks_grant" "clients_eval" {
  volume     = databricks_volume.clients.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME"]
}

resource "databricks_grant" "clients_users" {
  for_each   = toset(local.kit.model_service_users)
  volume     = databricks_volume.clients.id
  principal  = each.key
  privileges = ["READ_VOLUME"]
}

resource "databricks_grant" "clients_probe" {
  volume     = databricks_volume.clients.id
  principal  = data.databricks_service_principal.probe.application_id
  privileges = ["READ_VOLUME"]
}
