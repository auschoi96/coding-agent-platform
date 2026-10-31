# The workspace's published coding-agent config (singleton, Beta). There is no Databricks provider resource for it (gap 1),
# so magodo/restful manages it over REST as cap-ci. Publishing requires a workspace admin.

data "databricks_group" "admins" {
  display_name = "admins"
}

resource "databricks_group_member" "ci_admin" {
  group_id  = data.databricks_group.admins.id
  member_id = databricks_service_principal.ci.id
}

provider "restful" {
  base_url = var.workspace_host
  security = {
    oauth2 = {
      client_credentials = {
        client_id     = var.ci_client_id
        client_secret = var.ci_client_secret
        token_url     = "${var.workspace_host}/oidc/v1/token"
        scopes        = ["all-apis"]
      }
    }
  }
}

resource "restful_resource" "coding_agent_config" {
  path = "/api/ai-gateway/v2/coding-agent-configs"
  # base() keeps the last segment, so this works whether `name` is "<id>" or "coding-agent-configs/<id>".
  read_path     = "$(path)/$base(body.name)"
  update_method = "PATCH"
  # The API rejects update_mask=* and accepts only these fields. Listing all of them replaces the whole config, so fields
  # the file omits (e.g. skills) are cleared, and the file stays the source of truth. Send the full body, not a merge patch.
  update_query         = { update_mask = ["default_agent,enabled_agents,mcp_servers,skills,smart_defaults"] }
  merge_patch_disabled = true
  body                 = jsondecode(file("${path.module}/../../../config/${var.environment}/coding-agent-config.json"))
  # The API stamps each read with retrieved_time, which would change every plan and break dflook's
  # "apply exactly the approved plan" check. Export only stable attributes.
  output_attrs = ["name", "spec_version"]

  depends_on = [
    databricks_group_member.ci_admin,
    databricks_ai_gateway_mcp_service.deepwiki,
    databricks_grant.model_service_probe,
  ]

  lifecycle {
    # No documented DELETE; roll back with a revert PR instead of a destroy.
    prevent_destroy = true
  }
}
