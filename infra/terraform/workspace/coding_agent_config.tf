# The workspace's published coding-agent config (singleton, Beta). There is no Databricks provider resource for it (gap 1),
# so magodo/restful manages it over REST as cap-ci. Publishing requires a workspace admin.

data "databricks_group" "admins" {
  display_name = "admins"
}

resource "databricks_group_member" "ci_admin" {
  group_id  = data.databricks_group.admins.id
  member_id = data.databricks_service_principal.ci.id
}

# As cap-ci, either way: with a bearer token where cap-deploy runs (its Job's own runtime token, so no cap-ci secret exists there), and
# with cap-ci's OAuth secret everywhere else (CI, the admin's machine). The variables' validation makes exactly one of them set.
provider "restful" {
  base_url = local.kit.workspace_host
  security = {
    http = var.ci_token == null ? null : {
      token = {
        token = var.ci_token
      }
    }
    oauth2 = var.ci_token != null ? null : {
      client_credentials = {
        client_id     = local.kit.ci_client_id
        client_secret = var.ci_client_secret
        token_url     = "${local.kit.workspace_host}/oidc/v1/token"
        scopes        = ["all-apis"]
      }
    }
  }
}

locals {
  coding_agent_config_file = coalesce(var.coding_agent_config_file, "${path.module}/../../../config/${var.environment}/coding-agent-config.json")
  coding_agent_config      = jsondecode(file(local.coding_agent_config_file))
  # Every model service reference in coding-agent-config.json: enabled_agents[*].config.models.model_services,
  # enabled_agents[*].config.default_models.*, and smart_defaults.tiers[*].recommended_model. Strip an optional "[1m]" suffix.
  coding_agent_config_models = distinct([
    for m in flatten([
      [
        for a in try(local.coding_agent_config.enabled_agents, []) : concat(
          try([for x in a.config.models.model_services : x], []),
          try(values(a.config.default_models), []),
        )
      ],
      try([for t in local.coding_agent_config.smart_defaults.tiers : try(t.recommended_model, null)], []),
    ]) : trimsuffix(trimspace(tostring(m)), "[1m]")
    if m != null && can(tostring(m))
  ])
  coding_agent_config_gateway_services = toset([
    for m in local.coding_agent_config_models : split(".cap_gateway.", m)[1]
    if length(split(".cap_gateway.", m)) == 2
  ])
  piloted_in_coding_agent_config = sort(tolist(setintersection(
    keys(local.kit.pilot_model_service_users),
    local.coding_agent_config_gateway_services,
  )))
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
  body                 = local.coding_agent_config
  # The API stamps each read with retrieved_time, which would change every plan and break dflook's
  # "apply exactly the approved plan" check. Export only stable attributes.
  output_attrs = ["name", "spec_version"]

  depends_on = [
    databricks_group_member.ci_admin,
    databricks_grant.model_service_probe,
  ]

  lifecycle {
    # No documented DELETE; roll back with a revert PR instead of a destroy.
    prevent_destroy = true
  }
}
