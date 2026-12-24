output "catalog_users" {
  description = "The people and groups the kit grants something in the catalog, who need USE_CATALOG on it (cap-deploy adds it, add-only)."
  value       = sort(tolist(local.catalog_users))
}

output "service_principals" {
  description = "Application IDs of the kit service principals."
  value = {
    ci              = data.databricks_service_principal.ci.application_id
    probe           = data.databricks_service_principal.probe.application_id
    image_publisher = try(data.databricks_service_principal.image_publisher[0].application_id, null)
    eval            = data.databricks_service_principal.eval.application_id
    provisioning    = try(data.databricks_service_principal.provisioning[0].application_id, null)
  }
}

# The kill switch's check, and every check of kit.yaml (kit.tf). They hang off this existing output so a plan with nothing to change
# stays empty. A failed precondition fails the plan.
output "killed_model_services" {
  description = "Org model services the kill switch has cut off (config/<environment>/kill-switch.json)."
  value       = local.killed_model_services

  precondition {
    condition     = length(setsubtract(local.killed_model_services, concat(local.model_services, [local.assistant_service, local.judge_service]))) == 0
    error_message = "kill-switch.json names a model service this module doesn't grant on: a typo would leave the service live."
  }

  # The environment's client files (modules/client-files).
  precondition {
    condition     = length(module.client_files.mcp_problems) == 0
    error_message = "config/${var.environment}/coding-agent-config.json names MCP servers the Codex managed config can't hold: ${join(", ", module.client_files.mcp_problems)}."
  }
  precondition {
    condition     = length(module.client_files.codex_uncovered) == 0
    error_message = "config/${var.environment}/coding-agent-config.json gives Codex a model service whose backing model has no Codex catalog entry here (infra/terraform/workspace/modules/client-files/templates/codex-models/<model>.json.tftpl): ${join(", ", module.client_files.codex_uncovered)}."
  }
  precondition {
    condition     = length(module.client_files.codex_native_problems) == 0
    error_message = "config/${var.environment}/coding-agent-config.json has Codex agent_native_config that cannot be rendered as TOML: ${join(", ", module.client_files.codex_native_problems)}."
  }

  # kit.yaml's shape.
  precondition {
    condition     = fileexists(local.kit_path)
    error_message = "${local.kit_path} doesn't exist: each environment's values go there (docs/quickstart.md step 2)."
  }
  precondition {
    condition     = !fileexists(local.kit_path) || can(keys(local.kit_raw))
    error_message = "${local.kit_path} doesn't parse as a YAML mapping."
  }
  precondition {
    condition     = length(local.kit_flow) == 0
    error_message = "${local.kit_path}: write each mapping as indented key: value lines, not on one line in braces, so repeated keys can be checked: ${join(", ", local.kit_flow)}."
  }
  precondition {
    condition     = length(local.kit_duplicate) == 0
    error_message = "${local.kit_path} sets these keys twice in one mapping, and YAML keeps only the last: ${join(", ", local.kit_duplicate)}."
  }
  precondition {
    condition     = !can(keys(local.kit_raw)) || length(local.kit_missing) == 0
    error_message = "${local.kit_path} is missing: ${join(", ", local.kit_missing)}."
  }
  precondition {
    condition     = length(local.kit_unknown) == 0
    error_message = "${local.kit_path} has keys this module doesn't know (a typo?): ${join(", ", local.kit_unknown)}."
  }
  precondition {
    condition     = length(local.kit_not_string) == 0
    error_message = "${local.kit_path}: quote these values (YAML reads an unquoted yes/no as a boolean and 0x1f or 1e5 as a number): ${join(", ", local.kit_not_string)}."
  }
  precondition {
    condition     = length(local.kit_not_mapping) == 0
    error_message = "${local.kit_path}: these must be mappings (indented key: value lines), not a list or a value: ${join(", ", local.kit_not_mapping)}."
  }
  precondition {
    condition     = length(local.kit_not_list) == 0
    error_message = "${local.kit_path}: these must be lists, such as [\"a@example.com\"]: ${join(", ", local.kit_not_list)}."
  }
  precondition {
    condition     = length(local.kit_blank) == 0
    error_message = "${local.kit_path}: these can't be empty or blank: ${join(", ", local.kit_blank)}."
  }
  precondition {
    condition     = local.kit_trace_view_days_ok
    error_message = "${local.kit_path}: terraform.trace_view_days must be a whole number of days, from 1 to 365."
  }
  precondition {
    condition     = length(local.kit_policy_problems) == 0
    error_message = "${local.kit_path}: ${join("; ", local.kit_policy_problems)}."
  }

  # The rules the variables' validation blocks held before kit.yaml.
  precondition {
    condition     = length(local.kit.trace_writers) == 0 || local.kit.trace_row_filter_function != null
    error_message = "${local.kit_path}: terraform.trace_writers can read every trace row unless a row filter hides them: set terraform.trace_row_filter_function (see the README, 'Trace row filter')."
  }
  precondition {
    condition     = length(local.kit_sql_problems) == 0
    error_message = "${local.kit_path}: ${join("; ", local.kit_sql_problems)}. These go into the views' SQL, so only plain names and numbers can."
  }
  precondition {
    condition     = !strcontains(local.kit.sensitive_tool_pattern, "'") && !strcontains(local.kit.sensitive_tool_pattern, "\\")
    error_message = "${local.kit_path}: terraform.sensitive_tool_pattern can't contain a single quote or a backslash, because it goes into a SQL string literal; use a character class such as [.] instead."
  }
  precondition {
    condition     = alltrue([for p in values(local.kit.grant_policies) : contains(["MODEL", "MODEL_SERVICE", "MODEL_PROVIDER_SERVICE", "MCP_SERVICE"], p.for_securable_type)])
    error_message = "${local.kit_path}: terraform.grant_policies.*.for_securable_type must be MODEL, MODEL_SERVICE, MODEL_PROVIDER_SERVICE or MCP_SERVICE."
  }
  precondition {
    condition     = length(setsubtract(local.kit.secret_recorders, local.kit.obs_readers)) == 0
    error_message = "${local.kit_path}: every terraform.secret_recorders entry must also be in terraform.obs_readers (USE_SCHEMA on cap_obs)."
  }
  precondition {
    condition     = length(setsubtract(keys(local.kit.pilot_model_service_users), local.model_services)) == 0
    error_message = "${local.kit_path}: terraform.pilot_model_service_users names a model service this module doesn't grant on: ${join(", ", setsubtract(keys(local.kit.pilot_model_service_users), local.model_services))}."
  }
  precondition {
    condition     = length(setintersection(keys(local.kit.pilot_model_service_users), local.kit.developer_owned_model_services)) == 0
    error_message = "${local.kit_path}: terraform.pilot_model_service_users cannot name a developer-owned model service (Terraform cannot grant on it): ${join(", ", setintersection(keys(local.kit.pilot_model_service_users), local.kit.developer_owned_model_services))}."
  }
  precondition {
    condition     = length(local.piloted_in_coding_agent_config) == 0
    error_message = "${local.kit_path}: terraform.pilot_model_service_users cannot name a model service listed in ${local.coding_agent_config_file} (every non-pilot developer would get 403; remove it from coding-agent-config.json and let pilot users select it by name): ${join(", ", local.piloted_in_coding_agent_config)}."
  }
  precondition {
    condition     = length(local.study_reader_model_groups) == length(local.kit.study_reader_model_services)
    error_message = "${local.kit_path}: terraform.study_reader_model_services accepts only distinct, installed, kit-owned coding_astra or coding_default services. Remove any pilot or developer-owned service from this list."
  }
  precondition {
    condition     = length(local.study_reader_role_conflicts) == 0
    error_message = "${local.kit_path}: dedicated cap-study-model groups cannot hold other kit roles. Remove them from principal lists and use terraform.study_reader_model_services for single-service EXECUTE."
  }
  precondition {
    condition     = local.admin_app_sp == null || !contains(setunion(local.beta_skill_readers, local.kit.model_service_users, local.pilot_principals, local.kit.eval_readers), local.admin_app_sp)
    error_message = "${local.kit_path}: the command center app service principal (${coalesce(local.admin_app_sp, "<unset>")}) cannot also be listed in model_service_users, pilot_model_service_users, beta_skill_users, or eval_readers (it holds scoped metadata/item-meta grants only, and duplicate databricks_grant resources conflict)."
  }
}
