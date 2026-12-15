# Copy this directory to infra/terraform/workspace/modules/client-files/tests in a disposable checkout.
# From the client-files module, terraform init -backend=false and terraform test need no providers.
# The original files use the md5s from 80907a9. The catalog digest reflects the GPT-6.2 Sol primary.
# Keep the remaining drop-ins byte-identical when changing the Codex model.

variables {
  environment = "dev"
  repo        = "../../../../.."
}

run "dev_renders_byte_for_byte" {
  command = plan
  assert {
    condition = { for p, t in output.files : p => md5(t) if p != "policies/codex/dev/requirements.toml" } == {
      "policies/claude/dev/managed-settings.d/50-cap-gateway.json"                    = "8859d692c5f3f365034cf2e977771c4e"
      "policies/claude/dev/managed-settings.d/55-cap-mcp.json"                        = "295783fef09ead3385f7ed8170b80edf"
      "policies/claude/tracing/dev/managed-settings.d/66-cap-mlflow-tracing-dev.json" = "78c1d9c684936a05d66557b10e6048eb"
      "policies/codex/dev/managed_config.toml"                                        = "5e7d63e41ce8cd6c073e350cfc660f0c"
      "policies/codex/dev/model-catalog.json"                                         = "ea698f6fbe22b8880b75cf76fcebb2ac"
    }
    error_message = "Dev client files must match the reviewed digests."
  }
  assert {
    condition = (
      contains(keys(output.files), "policies/codex/dev/requirements.toml")
      && strcontains(output.files["policies/codex/dev/requirements.toml"], "[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = \"ug\"")
      && strcontains(output.files["policies/codex/dev/requirements.toml"], "allow_remote_control = false")
      && strcontains(output.files["policies/codex/dev/requirements.toml"], "allowed_sandbox_modes = [\"read-only\", \"workspace-write\"]")
    )
    error_message = "Dev's rendered requirements.toml includes system-ai-genie_one_mcp and security invariants."
  }
  assert {
    condition     = length(output.codex_uncovered) == 0
    error_message = "Dev's Codex service has a catalog entry."
  }
}

run "codex_sol_catalog_matches_primary_and_fallback" {
  command = plan
  assert {
    condition = (
      jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].display_name == "Coding (GPT-6.2 Sol)"
      && strcontains(jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].description, "GPT-6.2 Sol")
      && jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].availability_nux == null
      && [for level in jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].supported_reasoning_levels : level.effort] == ["low", "medium", "high", "xhigh", "max"]
      && jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].default_reasoning_level == "low"
      && jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].context_window == 272000
    )
    error_message = "The Codex service must show the 6.2 Sol primary and keep the compatible Sol reasoning levels and context window."
  }
}

run "a_missing_label_is_the_service_name" {
  command = plan
  variables {
    kit_file = "tests/fixtures/kit-no-labels.yaml"
  }
  assert {
    condition = [for o in jsondecode(output.files["policies/claude/dev/managed-settings.d/50-cap-gateway.json"]).modelPicker.options : o.label] == [
    "Coding default", "Coding fast", "Coding opus"] && jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].display_name == "Coding codex"
    error_message = "Without model_labels, each service is labelled by its name."
  }
  assert {
    condition     = jsondecode(output.files["policies/claude/tracing/dev/managed-settings.d/66-cap-mlflow-tracing-dev.json"]).env.MLFLOW_EXPERIMENT_NAME == "/Users/someone/kit/cap-coding-agents"
    error_message = "The tracing drop-in's experiment is under kit_folder, without /Workspace."
  }
}

run "labels_come_from_kit_yaml_and_are_escaped" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-labels.yaml"
    config_file = "tests/fixtures/config-two-mcp.json"
  }
  assert {
    condition     = [for o in jsondecode(output.files["policies/claude/dev/managed-settings.d/50-cap-gateway.json"]).modelPicker.options : o.label] == ["Everyday \"Sonnet\"", "Coding fast"]
    error_message = "A label from kit.yaml is used, and quotes in it stay valid JSON."
  }
}

run "every_mcp_server_is_allowed_and_configured" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-two-mcp.json"
  }
  assert {
    condition = [for s in jsondecode(output.files["policies/claude/dev/managed-settings.d/55-cap-mcp.json"]).allowedMcpServers : s.serverName] == [
    "system-ai-genie_one_mcp", "cat-cap_gateway-my_sql", "web_search"]
    error_message = "Claude Code's allowlist names every config MCP server, then web_search."
  }
  assert {
    condition = length(regexall("(?m)^\\[mcp_servers\\.", output.files["policies/codex/dev/managed_config.toml"])) == 2 && strcontains(
    output.files["policies/codex/dev/managed_config.toml"], "\"https://example.cloud.databricks.com/ai-gateway/mcp-services/cat.cap_gateway.my_sql\"")
    error_message = "Codex's managed config has one server block per config MCP server, at the environment's host."
  }
  assert {
    condition = (
      length(regexall("(?m)^\\[mcp_servers\\.", output.files["policies/codex/dev/requirements.toml"])) == 2
      && strcontains(output.files["policies/codex/dev/requirements.toml"], "[mcp_servers.cat-cap_gateway-my_sql.identity]\ncommand = \"ug\"")
      && strcontains(output.files["policies/codex/dev/requirements.toml"], "[mcp_servers.system-ai-genie_one_mcp.identity]\ncommand = \"ug\"")
    )
    error_message = "Codex's requirements.toml has one identity block per config MCP server."
  }
  assert {
    condition     = jsondecode(output.files["policies/claude/dev/managed-settings.d/50-cap-gateway.json"]).env.ANTHROPIC_DEFAULT_HAIKU_MODEL == "cat.cap_gateway.coding_fast" && !can(jsondecode(output.files["policies/claude/dev/managed-settings.d/50-cap-gateway.json"]).env.ANTHROPIC_DEFAULT_OPUS_MODEL)
    error_message = "Only the default models the config sets appear in the drop-in's env."
  }
}

run "no_codex_agent_no_codex_files" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-claude-only.json"
  }
  assert {
    condition     = sort(keys(output.files)) == sort(["policies/claude/dev/managed-settings.d/50-cap-gateway.json", "policies/claude/dev/managed-settings.d/55-cap-mcp.json", "policies/claude/tracing/dev/managed-settings.d/66-cap-mlflow-tracing-dev.json"])
    error_message = "An environment without Codex gets no Codex files."
  }
}

# A Codex service whose backing model has no catalog entry template: listed, so the workspace module fails the plan, and not rendered.
run "a_codex_service_without_a_catalog_entry_is_listed" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-codex-uncovered.json"
  }
  assert {
    condition     = output.codex_uncovered == ["coding_other (backed by an unknown model)"] && !contains(keys(output.files), "policies/codex/dev/model-catalog.json")
    error_message = "An uncovered Codex service is reported and gets no catalog."
  }
}

# MCP server names become bare TOML table keys in Codex's managed config (dots as dashes), so an unusable or colliding name is listed.
run "an_mcp_name_toml_cannot_hold_is_listed" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-mcp-bad-name.json"
  }
  assert {
    condition     = length(output.mcp_problems) == 1 && strcontains(output.mcp_problems[0], "cat.cap_gateway.my sql") && !contains(keys(output.files), "policies/codex/dev/managed_config.toml")
    error_message = "A name with a space is reported and no Codex config is rendered."
  }
}

run "mcp_names_that_collide_as_dashes_are_listed" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-mcp-collision.json"
  }
  assert {
    condition     = output.mcp_problems == ["cat-x-y (two servers share it once dots become dashes)"]
    error_message = "cat.x.y and cat.x-y are the same table once dots become dashes."
  }
}

# Only the environment's own bundle target counts: dev's coding_opus (targets.dev in model_services_dev.yml) is invisible to prod.
run "service_routes_come_from_the_environments_own_target" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-codex-on-opus.json"
  }
  assert {
    condition     = output.codex_uncovered == ["coding_opus (backed by databricks-claude-opus-5-5)"]
    error_message = "For dev, coding_opus routes to dev's Opus model, which has no Codex catalog entry."
  }
}

run "another_environment_does_not_see_devs_target" {
  command = plan
  variables {
    environment = "prod"
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-codex-on-opus.json"
  }
  assert {
    condition     = output.codex_uncovered == ["coding_opus (backed by an unknown model)"]
    error_message = "prod has no coding_opus: dev's target isn't read for it."
  }
}

# One service in both harnesses' lists (allowed by the config) renders for both.
run "a_service_both_harnesses_list" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-shared-service.json"
  }
  assert {
    condition     = jsondecode(output.files["policies/codex/dev/model-catalog.json"]).models[0].slug == "cat.cap_gateway.coding_codex" && jsondecode(output.files["policies/claude/dev/managed-settings.d/50-cap-gateway.json"]).model == "cat.cap_gateway.coding_codex"
    error_message = "A service listed by both harnesses appears in both files."
  }
}

run "no_mcp_servers_renders_empty_requirements_allowlist" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-no-mcp.json"
  }
  assert {
    condition = (
      contains(keys(output.files), "policies/codex/dev/requirements.toml")
      && length(regexall("(?m)^\\[mcp_servers\\.", output.files["policies/codex/dev/requirements.toml"])) == 0
      && strcontains(output.files["policies/codex/dev/requirements.toml"], "allow_remote_control = false")
      && strcontains(output.files["policies/codex/dev/requirements.toml"], "[feedback]\nenabled = false")
    )
    error_message = "Removing all MCP servers emits zero [mcp_servers.*.identity] blocks while keeping all security invariants."
  }
}

run "hostile_mcp_injection_is_refused" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-mcp-injection.json"
  }
  assert {
    condition = (
      length(output.mcp_problems) == 1
      && !contains(keys(output.files), "policies/codex/dev/requirements.toml")
      && !contains(keys(output.files), "policies/codex/dev/managed_config.toml")
    )
    error_message = "TOML key injection in an MCP server name is refused by mcp_problems and no Codex config/requirements are rendered."
  }
}

run "mcp_server_name_255_chars_accepted_and_256_chars_refused" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-mcp-255.json"
  }
  assert {
    condition = (
      length(output.mcp_problems) == 0
      && contains(keys(output.files), "policies/codex/dev/requirements.toml")
      && contains(keys(output.files), "policies/codex/dev/managed_config.toml")
    )
    error_message = "A 255-character MCP server name is accepted."
  }
}

run "mcp_server_name_256_chars_is_refused" {
  command = plan
  variables {
    kit_file    = "tests/fixtures/kit-no-labels.yaml"
    config_file = "tests/fixtures/config-mcp-256.json"
  }
  assert {
    condition = (
      length(output.mcp_problems) == 1
      && strcontains(output.mcp_problems[0], "exceeds 255 characters")
      && !contains(keys(output.files), "policies/codex/dev/requirements.toml")
      && !contains(keys(output.files), "policies/codex/dev/managed_config.toml")
    )
    error_message = "A 256-character MCP server name is refused by mcp_problems and no Codex config/requirements are rendered."
  }
}

# Regression for prod/non-dev environments deployed via the generic `kit` target (matching modules/bundle-vars/main.tf):
# an overlay service under targets.kit.resources.model_services in model_services_prod.yml must be resolved and covered.
run "kit_target_prod_overlay_codex_service_is_covered" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-prod-kit-codex"
  }
  assert {
    condition     = length(output.codex_uncovered) == 0
    error_message = "A kit-target prod overlay Codex service (targets.kit.resources.model_services) must resolve and be covered."
  }
  assert {
    condition = (
      contains(keys(output.files), "policies/codex/prod/model-catalog.json")
      && [for m in jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models : m.slug] == [
        "cat.cap_gateway.coding_codex",
        "cat.cap_gateway.coding_astra",
      ]
      && [for m in jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models : m.display_name] == [
        "Coding codex",
        "GPT-6.3 Astra",
      ]
    )
    error_message = "Rendered prod model-catalog.json must include both the base service and the kit-target prod overlay service."
  }
}

# Template shape rationale for databricks-gpt-6-3-astra.json.tftpl:
# Copy the kit's proven databricks-gpt-6-1-sol.json.tftpl shape (shell_type = unified_exec, reasoning efforts low..max,
# context_window = 272000, max_context_window = 872000, effective_context_window_percent = 95, with availability_nux = null
# so GPT-6.1 Sol's NUX banner is not shown for Astra), changing only slug, display_name, and description.
# Do NOT copy Codex's bundled `gpt-6-astra` preset (shell_command, ultra effort, context_window = 872000): `gpt-6-astra` is a
# different slug from `gpt-6-3-astra`, and the live system.ai.gpt-6-3-astra service exposes no context or effort metadata, so
# bundled `gpt-6-astra` values are not evidence for databricks-gpt-6-3-astra.
run "gpt_6_3_astra_catalog_entry_matches_proven_sol_shape" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-prod-kit-codex"
  }
  assert {
    condition = (
      jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].slug == "cat.cap_gateway.coding_astra"
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].display_name == "GPT-6.3 Astra"
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].description == "Org model service cap_gateway.coding_astra on the Databricks AI Gateway (GPT-6.3 Astra, no fallback)."
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].shell_type == "unified_exec"
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].default_reasoning_level == "low"
      && [for l in jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].supported_reasoning_levels : l.effort] == ["low", "medium", "high", "xhigh", "max"]
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].context_window == 272000
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].max_context_window == 872000
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].effective_context_window_percent == 95
      && jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1].availability_nux == null
    )
    error_message = "databricks-gpt-6-3-astra must preserve the proven Sol shape (unified_exec, low..max, 272k/872k/95%) with Astra identity and null availability_nux."
  }
  assert {
    condition = (
      { for k, v in jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[1] : k => v if !contains(["slug", "display_name", "description", "availability_nux"], k) }
      ==
      { for k, v in jsondecode(output.files["policies/codex/prod/model-catalog.json"]).models[0] : k => v if !contains(["slug", "display_name", "description", "availability_nux"], k) }
    )
    error_message = "Every field of databricks-gpt-6-3-astra other than slug, display_name, description, and availability_nux must match databricks-gpt-6-1-sol identically."
  }
}
