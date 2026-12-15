# The environment's own client files, rendered from config/<environment>/coding-agent-config.json and config/<environment>/kit.yaml
# with this module's templates (M17 PR-1b). They used to be per-environment copies under policies/*/<environment>/, which a
# workspace-mode change set can't touch; now an environment's drop-ins follow its config.
#
# No providers and no data sources, so CI renders the same files with `terraform init` and `terraform console` and nothing to
# download (.github/actions/render-client-files). The workspace module (clients.tf) publishes `files` to the clients volume under
# the same paths as before, so installers, MDM and the eval Jobs read them unchanged. kit.yaml's checks are the workspace module's
# (kit.tf, outputs.tf); this module reads only the keys it renders and leaves the rest to them.

variable "environment" {
  description = "The environment: config/<environment>/ is read, and the files are named for it."
  type        = string
}

variable "repo" {
  description = "The repository's root."
  type        = string
}

variable "kit_file" {
  description = "Tests only: read this kit.yaml instead of config/<environment>/kit.yaml."
  type        = string
  default     = null
}

variable "config_file" {
  description = "Tests only: read this coding-agent config instead of config/<environment>/coding-agent-config.json."
  type        = string
  default     = null
}

locals {
  kit        = try(yamldecode(trimprefix(file(coalesce(var.kit_file, "${var.repo}/config/${var.environment}/kit.yaml")), "﻿")), {})
  config     = try(jsondecode(file(coalesce(var.config_file, "${var.repo}/config/${var.environment}/coding-agent-config.json"))), {})
  host       = try(tostring(local.kit.workspace_host), "")
  catalog    = try(tostring(local.kit.catalog), "")
  kit_folder = trimprefix(try(tostring(local.kit.kit_folder), ""), "/Workspace")
  labels     = try({ for k, v in local.kit.model_labels : k => tostring(v) }, {})

  agents = { for a in try(local.config.enabled_agents, []) : try(a.agent, "") => try(a.config, {}) }
  claude = lookup(local.agents, "CODING_AGENT_CLAUDE_CODE", null)
  codex  = lookup(local.agents, "CODING_AGENT_CODEX", null)

  claude_models             = try(local.claude.models.model_services, [])
  claude_defaults           = try(local.claude.default_models, {})
  claude_native_settings    = try(local.claude.agent_native_config.claude_code.managed_settings, {})
  codex_models              = try(local.codex.models.model_services, [])
  codex_native_config       = try(local.codex.agent_native_config.codex.config, {})
  codex_native_requirements = try(local.codex.agent_native_config.codex.requirements, {})
  mcp_servers               = try(local.config.mcp_servers.names, [])

  # A service's picker label: model_labels by its short name, else the name itself ("coding_default" becomes "Coding default").
  short = { for m in distinct(concat(local.claude_models, local.codex_models)) : m => reverse(split(".", m))[0] }
  label = { for m, s in local.short : m => lookup(local.labels, s, "${upper(substr(s, 0, 1))}${replace(substr(s, 1, -1), "_", " ")}") }

  # The target that deploys this environment (same rule as modules/bundle-vars/main.tf): an environment-named target in any bundle
  # if present (e.g. dev), otherwise the generic target `kit`.
  bundle_names = ["core", "admin", "telemetry", "evals"]
  bundles      = { for b in local.bundle_names : b => try(yamldecode(file("${var.repo}/bundles/${b}/databricks.yml")), {}) }
  target       = anytrue([for b, c in local.bundles : contains(keys(try(c.targets, {})), var.environment)]) ? var.environment : "kit"

  # The model each org service routes to first, from bundles/core's definitions (the shared ones and this environment's deploying
  # target only), which picks the Codex catalog entry: Codex's own metadata for that model, kept here per model (templates/codex-models/).
  service_files = fileset("${var.repo}/bundles/core/resources", "model_services*.yml")
  service_defs = merge([for f in local.service_files : merge(
    try(yamldecode(file("${var.repo}/bundles/core/resources/${f}")).resources.model_services, {}),
    try(yamldecode(file("${var.repo}/bundles/core/resources/${f}")).targets[local.target].resources.model_services, {}),
  )]...)
  # A backing model's name becomes a template's file name, so only plain names count (anything else is uncovered).
  backing = { for name, s in local.service_defs : try(s.model_service_id, name) => trimprefix(
    try(s.config.routing.destinations[0].pay_per_token_config.model, ""), "models/system.ai.")
    if can(regex("^[a-z0-9-]+$", trimprefix(try(s.config.routing.destinations[0].pay_per_token_config.model, ""), "models/system.ai.")))
  }
  codex_entries = [for m in local.codex_models : {
    vars    = { slug = m, label = local.label[m], service = local.short[m] }
    service = local.short[m]
    backing = lookup(local.backing, local.short[m], "")
  }]
  # A Codex service whose backing model has no catalog entry here can't be rendered: listed for the workspace module's check.
  codex_uncovered = [for e in local.codex_entries : "${e.service} (backed by ${e.backing == "" ? "an unknown model" : e.backing})"
  if !fileexists("${path.module}/templates/codex-models/${e.backing}.json.tftpl")]

  # MCP server names go into Codex's TOML as bare table keys, with dots turned into dashes (as ug names them), so each must be a
  # Unity Catalog name (letters, digits, underscores, hyphens and dots) and the dashed forms must differ.
  mcp_dashed = [for n in local.mcp_servers : replace(n, ".", "-")]
  mcp_problems = concat(
    [for n in local.mcp_servers : "${n} (only letters, digits, _, - and . can be a Codex table key)" if !can(regex("^[A-Za-z0-9_.-]+$", n))],
    [for n in local.mcp_servers : "${n} (exceeds 255 characters)" if length(n) > 255],
    [for d in distinct(local.mcp_dashed) : "${d} (two servers share it once dots become dashes)" if length([for x in local.mcp_dashed : x if x == d]) > 1],
  )

  # The pure-HCL Codex TOML renderer supports table nesting up to depth 3; deeper tables must fail rendering rather than silently drop.
  codex_native_problems = concat(
    flatten([
      for k1 in try(keys(local.codex_native_config), []) : [
        for k2 in try(keys(local.codex_native_config[k1]), []) : [
          for k3 in try(keys(local.codex_native_config[k1][k2]), []) : [
            for k4 in try(keys(local.codex_native_config[k1][k2][k3]), []) :
            "codex.config.${k1}.${k2}.${k3}.${k4} (exceeds maximum Codex TOML table nesting depth of 3)"
            if can(keys(local.codex_native_config[k1][k2][k3][k4]))
          ]
        ]
      ]
    ]),
    flatten([
      for k1 in try(keys(local.codex_native_requirements), []) : [
        for k2 in try(keys(local.codex_native_requirements[k1]), []) : [
          for k3 in try(keys(local.codex_native_requirements[k1][k2]), []) : [
            for k4 in try(keys(local.codex_native_requirements[k1][k2][k3]), []) :
            "codex.requirements.${k1}.${k2}.${k3}.${k4} (exceeds maximum Codex TOML table nesting depth of 3)"
            if can(keys(local.codex_native_requirements[k1][k2][k3][k4]))
          ]
        ]
      ]
    ]),
  )

  default_env = [for k in ["opus", "sonnet", "haiku"] : {
    key   = "ANTHROPIC_DEFAULT_${upper(k)}_MODEL"
    value = local.claude_defaults["default_${k}_model"]
  } if lookup(local.claude_defaults, "default_${k}_model", null) != null]

  claude_files = local.claude == null ? {} : merge(
    {
      "policies/claude/${var.environment}/managed-settings.d/50-cap-gateway.json" = templatefile("${path.module}/templates/50-cap-gateway.json.tftpl", {
        host        = local.host
        model       = lookup(local.claude_defaults, "default_model", try(local.claude_models[0], ""))
        default_env = local.default_env
        models      = local.claude_models
        labels      = local.label
      })
      "policies/claude/${var.environment}/managed-settings.d/55-cap-mcp.json" = templatefile("${path.module}/templates/55-cap-mcp.json.tftpl", {
        servers = [for n in local.mcp_servers : replace(n, ".", "-")]
      })
      "policies/claude/tracing/${var.environment}/managed-settings.d/66-cap-mlflow-tracing-${var.environment}.json" = templatefile(
        "${path.module}/templates/66-cap-mlflow-tracing.json.tftpl", { kit_folder = local.kit_folder, catalog = local.catalog }
      )
    },
    can(keys(local.claude_native_settings)) && length(keys(local.claude_native_settings)) > 0 ? {
      "policies/claude/${var.environment}/managed-settings.d/52-cap-agent-native.json" = "${jsonencode(local.claude_native_settings)}\n"
    } : {},
  )
  files = merge(local.claude_files, local.codex_files)
  codex_files = local.codex == null || length(local.codex_uncovered) > 0 || length(local.mcp_problems) > 0 ? {} : merge(
    {
      "policies/codex/${var.environment}/managed_config.toml" = templatefile("${path.module}/templates/managed_config.toml.tftpl", {
        environment = var.environment
        host        = local.host
        servers     = [for n in local.mcp_servers : { name = replace(n, ".", "-"), uc_name = n }]
      })
      "policies/codex/${var.environment}/model-catalog.json" = templatefile("${path.module}/templates/model-catalog.json.tftpl", {
        # Codex 0.166 has no 6.2 preset. Share the tested 6.1 profile without duplicating the bundled instructions.
        entries = [for e in local.codex_entries : templatefile("${path.module}/templates/codex-models/${e.backing}.json.tftpl",
          merge(e.vars, {
            sol_profile = e.backing == "databricks-gpt-6-2-sol" ? templatefile(
              "${path.module}/templates/codex-models/databricks-gpt-6-1-sol.json.tftpl", e.vars
            ) : null
          })
        )]
      })
      "policies/codex/${var.environment}/requirements.toml" = templatefile("${path.module}/templates/codex-requirements.toml.tftpl", {
        environment = var.environment
        servers     = sort(local.mcp_dashed)
        admin_top = can(keys(local.codex_native_requirements)) && length(keys(local.codex_native_requirements)) > 0 ? templatefile(
          "${path.module}/templates/codex-toml-top.tftpl", { doc = local.codex_native_requirements }
        ) : ""
        admin_tables = can(keys(local.codex_native_requirements)) && length(keys(local.codex_native_requirements)) > 0 ? templatefile(
          "${path.module}/templates/codex-toml-tables.tftpl", { doc = local.codex_native_requirements }
        ) : ""
      })
    },
    can(keys(local.codex_native_config)) && length(keys(local.codex_native_config)) > 0 ? {
      "policies/codex/${var.environment}/config.toml" = templatefile("${path.module}/templates/codex-config.toml.tftpl", {
        environment  = var.environment
        admin_top    = templatefile("${path.module}/templates/codex-toml-top.tftpl", { doc = local.codex_native_config })
        admin_tables = templatefile("${path.module}/templates/codex-toml-tables.tftpl", { doc = local.codex_native_config })
      })
    } : {},
  )
}

output "files" {
  description = "The rendered files, by their path in the repository's layout (and on the clients volume)."
  value       = local.files
}

output "mcp_problems" {
  description = "MCP server names the Codex managed config can't hold; the workspace module fails the plan on any."
  value       = local.mcp_problems
}

output "codex_uncovered" {
  description = "Codex services whose backing model has no catalog entry template; the workspace module fails the plan on any."
  value       = local.codex_uncovered
}

output "codex_native_problems" {
  description = "Codex agent_native_config entries the pure-HCL TOML renderer cannot safely serialize (such as depth > 3 tables); the workspace module fails the plan on any."
  value       = local.codex_native_problems
}
