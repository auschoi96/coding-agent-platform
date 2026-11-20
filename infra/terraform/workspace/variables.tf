variable "databricks_profile" {
  description = "Databricks CLI profile for local runs. Leave null in CI, which authenticates with DATABRICKS_HOST/CLIENT_ID/CLIENT_SECRET."
  type        = string
  default     = null
}

variable "catalog" {
  description = "Catalog that holds the kit's cap_* schemas (created by bundles/core)."
  type        = string
}

variable "environment" {
  description = "Selects config/<environment>/coding-agent-config.json."
  type        = string
}

variable "workspace_id" {
  description = "Workspace ID; the T0 views keep only this workspace's rows of the account-wide system tables."
  type        = string
}

variable "account_id" {
  description = "Account ID of the workspace; names the service principal rule sets."
  type        = string
}

variable "eval_job_deployers" {
  description = "Principals that deploy bundles/evals besides cap-ci, as ACL principal IDs (users/<email>, groups/<name>, servicePrincipals/<application id>). They get servicePrincipal.user on cap-eval."
  type        = list(string)
}

variable "warehouse_id" {
  description = "SQL warehouse that creates the T0 views."
  type        = string
}

variable "obs_readers" {
  description = "Principals that read the T0 views in cap_obs (dashboard viewers, alert owners): account groups, users or SP application IDs."
  type        = list(string)
}

variable "model_service_users" {
  description = "Who may call the org model services through the gateway: your developers' account group, or users. They get USE_SCHEMA on cap_gateway; EXECUTE on each service the kill switch doesn't list, except developer_owned_model_services; USE_SCHEMA and READ_VOLUME on the skills schemas cap_skills_beta and cap_skills_stable; READ_VOLUME on the clients volume; and USE_CATALOG (see catalog_users). The kit's SPs have their own grants; don't list them."
  type        = list(string)
}

variable "extra_model_services" {
  description = "Your own org model services in cap_gateway, beyond the kit's coding_default, coding_fast and coding_codex: short names of services your bundles/core target creates. They get the same EXECUTE grants (cap-probe, cap-eval, cap-provisioning, model_service_users) and the kill switch can list them. Add a name only after the bundle has deployed the service."
  type        = list(string)
  default     = []
}

variable "developer_owned_model_services" {
  description = "Org services owned by a person rather than cap-ci (gap 46: a service's owner can't be changed). cap-ci can't grant on them, and their owner needs no grant, so model_service_users gets no EXECUTE on them. The kit SPs' grants on them are still in this configuration, but cap-ci can't create them: the owner applies those (README, cap-provisioning row). Leave empty in a fresh install, where cap-ci creates and owns every service."
  type        = list(string)
  default     = []
}

variable "eval_readers" {
  description = "Principals that read the eval results in cap_evals (harbor_trials, harbor_trial_usage, harbor_trial_sessions, harbor_gate_results, harbor_integrity and harbor_quality; the eval dashboard's viewers): account groups, users or SP application IDs. They get USE_SCHEMA and SELECT on those six objects only, not the harbor_runs volume."
  type        = list(string)
}

variable "trace_writers" {
  description = "Principals whose Claude Code sessions the MLflow tracing plugin (policies/claude/tracing) writes to the cap-coding-agents trace tables: account groups, users or SP application IDs. They get SELECT and MODIFY on the tables, because the ingest path needs both; without a row filter that lets each writer read every row, prompts and responses included, so a non-empty list requires trace_row_filter_function. They need USE_CATALOG on the kit catalog already, the workspace-access entitlement, and CAN_EDIT on the experiment (bundles/core). cap-probe is always a writer, for the policy-accept check."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.trace_writers) == 0 || var.trace_row_filter_function != null
    error_message = "trace_writers can read every trace row unless a row filter hides them: set trace_row_filter_function (see the README, 'Trace row filter')."
  }
}

variable "trace_row_filter_function" {
  description = "Full name of a Unity Catalog SQL function with no arguments that returns FALSE (create it once: CREATE FUNCTION <catalog>.cap_traces.cap_trace_hide_rows() RETURNS BOOLEAN RETURN FALSE). When set, an ABAC row filter policy on schema cap_traces hides every row of every table in it from cap-probe and trace_writers, except trace_readers: writers can still write, which the ingest needs, but cannot read anyone's prompts. Owners and workspace admins are not exempt, so list who must read in trace_readers. Null means no policy."
  type        = string
  default     = null
}

variable "trace_readers" {
  description = "Principals exempt from the trace row filter (account groups, users or SP application IDs): the people or service that analyse traces. Only used when trace_row_filter_function is set."
  type        = list(string)
  default     = []
}

variable "trace_table" {
  description = "Full name of the workspace's unified trace table, <catalog>.<schema>.<prefix>_otel_spans: the gateway logs every request there, prompts and replies included, once a metastore admin sets it up (AI Gateway > Govern > Traces; docs/quickstart.md step 1). The kit's trace views and the online evals read it. cap-ci needs SELECT on it, because a view runs with its owner's rights."
  type        = string

  validation {
    condition     = length(split(".", var.trace_table)) == 3
    error_message = "trace_table is a full table name, <catalog>.<schema>.<table>."
  }
}

variable "trace_view_days" {
  description = "Days of the unified trace table the trace views read. Each request repeats the whole conversation, so the views parse a lot of text: keep the window short."
  type        = number
  default     = 30
}

variable "sensitive_tool_pattern" {
  description = "Java regular expression (Spark RLIKE) over a tool call's arguments that marks it as touching credentials: cap_obs.agent_sessions counts these as sensitive_calls, and the online review queues every such session. No single quotes or backslashes (it goes into a SQL string literal); use [.] for a literal dot."
  type        = string
  default     = "(?i)[.]databrickscfg|(~|HOME[}]?|/Users/[^/ ]+|/home/[^/ ]+|/root)/[.]databricks/|databricks +auth +token|ug +auth-token|[.]aws/credentials|[.]netrc|[.]git-credentials|id_rsa|id_ed25519"

  validation {
    condition     = !strcontains(var.sensitive_tool_pattern, "'") && !strcontains(var.sensitive_tool_pattern, "\\")
    error_message = "sensitive_tool_pattern can't contain a single quote or a backslash; use a character class such as [.] instead."
  }
}

variable "transcript_readers" {
  description = "Principals that read cap_traces.agent_turns, every coding-agent request's prompt, tool calls, tool results and reply (account groups, users or SP application IDs). Empty by default; the online review's reviewers see the same text in the review queue. cap-eval reads it for the review Job."
  type        = list(string)
  default     = []
}

variable "grant_policies" {
  description = "ABAC GRANT policies that give EXECUTE on AI assets by governed tag (docs: Govern models and MCPs with GRANT policies). Off by default; nothing is created while the map is empty. The key is the policy name. schema is where the policy is defined (for example system.ai, which needs MANAGE on that schema, or <catalog>.cap_gateway); for_securable_type is MODEL, MODEL_SERVICE, MODEL_PROVIDER_SERVICE or MCP_SERVICE; to_principals are account groups, users or SP application IDs (account users is every account user). The governed tag in when_condition must already exist: the account has a hard limit on tag policies, so this module never creates one. Read docs/admin-playbook.md section 3 before pointing a policy at system.ai."
  type = map(object({
    schema             = string
    for_securable_type = string
    to_principals      = list(string)
    when_condition     = string
    comment            = optional(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for p in values(var.grant_policies) : contains(["MODEL", "MODEL_SERVICE", "MODEL_PROVIDER_SERVICE", "MCP_SERVICE"], p.for_securable_type)])
    error_message = "for_securable_type must be MODEL, MODEL_SERVICE, MODEL_PROVIDER_SERVICE or MCP_SERVICE."
  }
}

variable "workspace_host" {
  description = "Workspace URL, used by the restful provider for the coding-agent config."
  type        = string
}

variable "ci_client_id" {
  description = "Application ID of cap-ci, the deployer service principal the admin creates before the first deploy (README, Bootstrap). Terraform looks it up and grants it access; it also publishes the coding-agent config."
  type        = string
}

variable "probe_client_id" {
  description = "Application ID of cap-probe, which calls the gateway like a developer (probes, policy checks). Created by the admin before the first deploy."
  type        = string
}

variable "eval_client_id" {
  description = "Application ID of cap-eval, which runs the Harbor eval Jobs. Created by the admin before the first deploy."
  type        = string
}

variable "trial_client_id" {
  description = "Application ID of cap-trial, the identity eval trials and their Sandboxes run as: it can call the org model services and nothing else, so an agent under test can't reach the kit's data or the eval tables (gap 76). Created by the admin before the first deploy."
  type        = string
}

variable "image_publisher_client_id" {
  description = "Application ID of cap-image-publisher, which pushes -sandbox task images to Artifact Registry. Optional: null skips its grants (eval tasks then use default-image sandboxes only)."
  type        = string
  default     = null
}

variable "provisioning_client_id" {
  description = "Application ID of cap-provisioning, the service principal an MDM policy uses to run `ug configure --global` on developer machines (docs/quickstart.md step 8, with MDM). Its secret is in every device's MDM policy, so it gets only the workspace-access entitlement and what ug configure reads: USE_CATALOG, USE_SCHEMA on cap_gateway and EXECUTE on the org services (without EXECUTE, ug finds no models and configures no agent). Mint its secret with only the ai-gateway:read and unity-catalog:read scopes. Optional: null skips it."
  type        = string
  default     = null
}

variable "ci_client_secret" {
  description = "OAuth secret of cap-ci: GitHub secret DATABRICKS_CLIENT_SECRET in CI; for a run from the admin's machine, wherever docs/quickstart.md step 1 keeps it (the kit's own workspace uses UC secret cap_secrets.cap_ci_oauth). Ephemeral: Terraform never writes it to a saved plan or to state, so applying a saved plan needs it set again (TF_VAR_ci_client_secret in the same shell)."
  type        = string
  sensitive   = true
  ephemeral   = true
}

variable "admin_app_name" {
  description = "Name of the command center app (bundles/admin), whose service principal gets USE_CATALOG on the catalog and USE_SCHEMA plus READ_METADATA on cap_gateway, so it can list the org model services and read their grants. null (the default) skips the lookup and the grants, so a plan never depends on the app existing; set it after the app's first deploy. A recreated app gets a new service principal, granted at the next apply."
  type        = string
  default     = null
}

variable "secret_recorders" {
  description = "Admins who mint the kit service principals' OAuth secrets (they hold the SP manager role) and record each secret's expiry in cap_obs.secret_expiry for the command center (docs/quickstart.md section 9). They get MODIFY on that table, so keep the list to those admins: anyone with MODIFY can append a row. Opt-in (default empty); every entry must also be in obs_readers, for USE_SCHEMA on cap_obs."
  type        = list(string)
  default     = []
  validation {
    condition     = length(setsubtract(var.secret_recorders, var.obs_readers)) == 0
    error_message = "Every secret_recorders entry must also be in obs_readers (USE_SCHEMA on cap_obs)."
  }
}
