# Only what changes per run lives here. Everything about an environment is in config/<environment>/kit.yaml (kit.tf).

variable "environment" {
  description = "The environment to deploy: selects config/<environment>/ (kit.yaml, coding-agent-config.json, kill-switch.json, client.json)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.environment))
    error_message = "environment is a lowercase name such as dev or prod (letters, digits and hyphens); it builds file paths."
  }
}

variable "databricks_profile" {
  description = "Databricks CLI profile for local runs. Leave null in CI and in cap-deploy, which authenticate through the environment."
  type        = string
  default     = null
}

variable "ci_client_secret" {
  description = "OAuth secret of cap-ci: GitHub secret DATABRICKS_CLIENT_SECRET in CI; for a run from the admin's machine, wherever docs/quickstart.md step 1 keeps it (the kit's own workspace uses UC secret cap_secrets.cap_ci_oauth). Ephemeral: Terraform never writes it to a saved plan or to state, so applying a saved plan needs it set again (TF_VAR_ci_client_secret in the same shell). Leave it unset where ci_token is set."
  type        = string
  sensitive   = true
  ephemeral   = true
  default     = null
}

variable "ci_token" {
  description = "A bearer token of cap-ci's, used instead of ci_client_secret: cap-deploy (M17) passes its Job's own runtime token, so no cap-ci secret is needed where it runs. Ephemeral, like the secret. Set exactly one of the two."
  type        = string
  sensitive   = true
  ephemeral   = true
  default     = null
  validation {
    condition     = (var.ci_token == null) != (var.ci_client_secret == null)
    error_message = "Set exactly one of ci_client_secret (CI and the admin's machine: cap-ci's OAuth secret) and ci_token (cap-deploy: its Job's runtime token)."
  }
}

variable "kit_file" {
  description = "Tests only (tests/*.tftest.hcl): read this file instead of config/<environment>/kit.yaml. Leave null."
  type        = string
  default     = null

  validation {
    condition     = var.kit_file == null || (startswith(coalesce(var.kit_file, "-"), "tests/fixtures/") && !strcontains(coalesce(var.kit_file, "-"), ".."))
    error_message = "kit_file is for this module's tests only (a file under tests/fixtures/); an environment's values are config/<environment>/kit.yaml."
  }
}

variable "kill_switch_file" {
  description = "Tests only (tests/*.tftest.hcl): read this file instead of config/<environment>/kill-switch.json. Leave null."
  type        = string
  default     = null

  validation {
    condition     = var.kill_switch_file == null || (startswith(coalesce(var.kill_switch_file, "-"), "tests/fixtures/") && !strcontains(coalesce(var.kill_switch_file, "-"), ".."))
    error_message = "kill_switch_file is for this module's tests only (a file under tests/fixtures/); an environment's kill switch is config/<environment>/kill-switch.json."
  }
}

variable "coding_agent_config_file" {
  description = "Tests only (tests/*.tftest.hcl): read this file instead of config/<environment>/coding-agent-config.json. Leave null."
  type        = string
  default     = null

  validation {
    condition     = var.coding_agent_config_file == null || (startswith(coalesce(var.coding_agent_config_file, "-"), "tests/fixtures/") && !strcontains(coalesce(var.coding_agent_config_file, "-"), ".."))
    error_message = "coding_agent_config_file is for this module's tests only (a file under tests/fixtures/); an environment's coding-agent config is config/<environment>/coding-agent-config.json."
  }
}
