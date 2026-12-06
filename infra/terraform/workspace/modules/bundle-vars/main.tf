# Each bundle's variable values for an environment, from config/<environment>/kit.yaml (M17 PR-1c). The bundles used to need a target
# per environment with the values typed in it, which a workspace-mode change set (config/<env>/** only) can't add; now every bundle
# variable an environment sets comes from its kit.yaml, and the bundles keep two targets: dev (the kit's own) and kit (any other).
#
# No providers and no data sources, so CI reads it with `terraform console` and nothing to download (.github/actions/bundle-vars), as
# cap-deploy will. It reads each bundle's own databricks.yml for the variables it declares, so a variable a bundle adds without a value
# here is in `problems` before any bundle command runs, and bundles/core's model services, so a configured service no deploy of this
# environment would create is too. kit.yaml's other checks are the workspace module's (kit.tf).

variable "environment" {
  description = "The environment: config/<environment>/kit.yaml is read."
  type        = string
}

variable "repo" {
  description = "The repository's root."
  type        = string
}

variable "kit_commit" {
  description = <<-EOT
    The commit a release was made from, which bundles/evals records with each trial. cap-deploy passes it: a release has no .git, so
    the bundle's default ($${bundle.git.commit}) would be empty. A checkout's bundles use their own commit and need nothing here.
  EOT
  type        = string
  default     = null
}

variable "kit_file" {
  description = "Tests only: read this kit.yaml instead of config/<environment>/kit.yaml."
  type        = string
  default     = null
}

variable "kill_switch_file" {
  description = "Tests only: read this kill switch instead of config/<environment>/kill-switch.json."
  type        = string
  default     = null
}

variable "config_file" {
  description = "Tests only: read this coding-agent config instead of config/<environment>/coding-agent-config.json."
  type        = string
  default     = null
}

locals {
  bundle_names = ["core", "admin", "telemetry", "evals"]
  kit_file     = coalesce(var.kit_file, "${var.repo}/config/${var.environment}/kit.yaml")
  # try(merge(x), {}): x if it is a mapping, else {} (kit.tf's pattern; it reports a file or section that isn't one).
  kit = try(merge(yamldecode(trimprefix(file(local.kit_file), "\uFEFF"))), {})
  own = try(merge(local.kit.bundles), {})
  # The workspace a deploy of this environment must run against: target kit has no host of its own (DABs can't interpolate
  # workspace.host), so .github/actions/bundle-vars compares it with the deploying identity's.
  workspace_host = try(tostring(local.kit.workspace_host), "")

  bundles = { for b in local.bundle_names : b => yamldecode(file("${var.repo}/bundles/${b}/databricks.yml")) }
  # Each bundle's variables, with the names of the attributes each declares (default, lookup, description, ...).
  declared = { for b, c in local.bundles : b => { for k, v in try(c.variables, {}) : k => try(keys(v), []) } }

  # kit.yaml's shared keys, under the bundles' variable names. A variable with a lookup (the cap-evals warehouse, which bundles/core
  # creates) resolves by name at deploy time and takes no value from here.
  shared_keys = {
    catalog              = "catalog"
    workspace_id         = "workspace_id"
    kit_folder           = "kit_folder"
    warehouse_id         = "warehouse_id"
    ci_application_id    = "ci_client_id"
    probe_application_id = "probe_client_id"
    eval_application_id  = "eval_client_id"
    trial_application_id = "trial_client_id"
    # Who may use the command center and its cap-evals warehouse (CAN_USE on both; bundles/admin and bundles/core). Not reserved: a
    # change set may move it. Default (no key): the bundles' own "admins", which grants nothing new.
    command_center_group = "command_center_group"
  }
  shared = merge({ for v, k in local.shared_keys : v => lookup(local.kit, k, null) }, {
    environment = var.environment
    kit_commit  = var.kit_commit
    # The UC secret the bootstrap writes cap-trial's OAuth secret to.
    trial_secret = try("${tostring(local.kit.catalog)}.cap_secrets.cap_trial_oauth", null)
    # Dedicated account group for blind human faithfulness reviewers (Release Y).
    reviewers_group = try("cap-reviewers-${tostring(local.kit.workspace_id)}-${var.environment}", null)
  })
  # Values that go into SQL text an alert runs as its owner, cap-ci (bundles/telemetry and bundles/evals resources/alerts.yml
  # query_text): the catalog as an unquoted identifier, these thresholds as bare numbers. Anything else could change the alert's SQL,
  # and its mail sends the query's rows. ops/tests keeps sql_numbers equal to the variables query_text uses, and sql_catalog equal to
  # Terraform's kit_sql_patterns.catalog (kit.tf). A bundle's own default is the kit's and isn't checked here.
  sql_catalog = "^[A-Za-z0-9_]+$"
  sql_numbers = ["canary_missing_hours", "eval_alert_window_hours", "fast_burn_factor", "infra_error_min_trials", "infra_error_rate_max",
    "min_requests_fast", "min_requests_slow", "runaway_requests_per_hour", "session_alert_loop_rate_max", "slow_burn_factor",
  "success_slo", "ttfb_p95_ms", "usage_freshness_minutes"]
  # Derived here or by the deploy, or naming the install's identities and places: never set per bundle in kit.yaml. A bundles.<b>.<k>
  # override of one would, for example, make every eval Job run as another SP (eval_application_id), so it's a problem, and the
  # override is never used as the value either. They're set once, at kit.yaml's top level.
  identity = "it names the install's identities or places: set it once at kit.yaml's top level, never per bundle"
  reserved = {
    environment               = "set from the environment's name, not per bundle"
    kit_commit                = "set by the deploy (the checkout's or the release's commit), not in kit.yaml"
    trial_secret              = "derived from the catalog (<catalog>.cap_secrets.cap_trial_oauth), not in kit.yaml"
    reviewers_group           = "derived from workspace_id and environment (cap-reviewers-<workspace_id>-<env>), not in kit.yaml"
    catalog                   = local.identity
    workspace_id              = local.identity
    kit_folder                = local.identity
    ci_application_id         = local.identity
    probe_application_id      = local.identity
    eval_application_id       = local.identity
    trial_application_id      = local.identity
    image_publisher_client_id = local.identity
    provisioning_client_id    = local.identity
  }
  # A checkout (a worktree's .git is a file) has a commit DABs reads itself; a release has no .git (build_wheel.py's rule too).
  checkout = try(fileexists("${var.repo}/.git/HEAD"), false) || try(fileexists("${var.repo}/.git"), false)

  # Each declared variable's value: the environment's bundles.<b>.<k>, else the shared key, else none (its default applies).
  raw = { for b, d in local.declared : b => {
    for k, v in d : k => try(local.own[b][k], null) != null && !contains(keys(local.reserved), k) ? local.own[b][k] : lookup(local.shared, k, null)
    if !contains(v, "lookup")
  } }
  vars = { for b, m in local.raw : b => { for k, v in m : k => tostring(v) if v != null && can(tostring(v)) } }

  # A target named after the environment, in any bundle, is the git-mode way to give it resources of its own (config-check's model step
  # checks its services against that target); otherwise the generic target `kit` deploys it, with bundles/core's shared services.
  target = anytrue([for b, c in local.bundles : contains(keys(try(c.targets, {})), var.environment)]) ? var.environment : "kit"

  # The kit's model services this environment's coding-agent config names (<catalog>.cap_gateway.<name>: in a model list, a default
  # or a smart-default tier) and terraform.extra_model_services, against the ones bundles/core creates for the target that deploys
  # it (base resources, plus targets.<target> in databricks.yml or resources/*.yml), by model_service_id or key. The same rule
  # config-check's model step applies, read from the deploying target, so cap-deploy, CI and config-check all refuse a configured
  # service no deploy would create.
  config_file = coalesce(var.config_file, "${var.repo}/config/${var.environment}/coding-agent-config.json")
  config      = try(jsondecode(file(local.config_file)), {})
  # The kill switch's rule (it names only services Terraform grants on) is Terraform's plan precondition (outputs.tf); here only that
  # the file is there and readable, so a run stops before its first stage rather than at Terraform's, after core and admin.
  kill_switch_file = coalesce(var.kill_switch_file, "${var.repo}/config/${var.environment}/kill-switch.json")
  # A list (not a mapping) whose every entry is a JSON string; iterated as decoded, since tolist would turn a number into a string.
  kill_switch_list = try(jsondecode(file(local.kill_switch_file)).killed_model_services, null)
  kill_switch_ok   = try(!can(keys(local.kill_switch_list)) && alltrue([for x in local.kill_switch_list : startswith(jsonencode(x), "\"")]), false)
  core_files       = concat(["databricks.yml"], [for f in fileset("${var.repo}/bundles/core/resources", "*.yml") : "resources/${f}"])
  created = distinct(flatten([for f in local.core_files : [for d in [try(yamldecode(file("${var.repo}/bundles/core/${f}")), {})] : concat(
    [for k, v in try(d.resources.model_services, {}) : try(tostring(v.model_service_id), k)],
    [for k, v in try(d.targets[local.target].resources.model_services, {}) : try(tostring(v.model_service_id), k)],
  )]]))
  # Each agent's model list and defaults, and the smart-default tiers, read whatever their shape (config-check's jq takes a defaults
  # list as well as a mapping); a shape that isn't a list of names is named below rather than failing the whole module.
  agents      = try([for a in local.config.enabled_agents : a], [])
  model_lists = [for a in local.agents : try([for x in a.config.models.model_services : x], null)]
  defaults    = [for a in local.agents : try(values(a.config.default_models), [for x in a.config.default_models : x], [])]
  tiers       = try([for t in local.config.smart_defaults.tiers : try(t.recommended_model, null)], [])
  raw_names   = concat(flatten([for l in local.model_lists : l == null ? [] : l]), flatten(local.defaults), [for t in local.tiers : t if t != null])
  named       = distinct([for x in local.raw_names : tostring(x) if can(tostring(x))])
  kit_named   = [for svc in local.named : svc if strcontains(svc, ".cap_gateway.")]
  catalog     = try(tostring(local.kit.catalog), "")
  extra       = try([for x in local.kit.terraform.extra_model_services : tostring(x)], [])
  # The services Terraform grants EXECUTE on: the kit's three and extra_model_services (infra/terraform/workspace/main.tf,
  # local.model_services). Its plan also refuses a kill switch that names any other (outputs.tf), so that rule isn't repeated here.
  granted = concat(["coding_default", "coding_fast", "coding_codex"], local.extra)

  problems = concat(
    [for b in keys(local.own) : "bundles.${b}: no such bundle (${join(", ", local.bundle_names)})" if !contains(local.bundle_names, b)],
    flatten([for b, m in local.own : [for k, v in try(merge(m), {}) :
      "bundles.${b}.${k}: bundles/${b} has no variable ${k}" if !contains(keys(try(local.declared[b], {})), k)
    ] if contains(local.bundle_names, b)]),
    [for b, m in local.own : "bundles.${b}: a mapping of variable names to values" if contains(local.bundle_names, b) && !can(keys(m))],
    flatten([for b, d in local.declared : [for k, v in d :
      "bundles.${b}.${k}: has a lookup in bundles/${b}/databricks.yml, so it takes no value here"
      if contains(v, "lookup") && try(local.own[b][k], null) != null
    ]]),
    flatten([for b, d in local.declared : [for k, v in d :
      "bundles/${b} needs ${k}: set ${contains(keys(local.shared_keys), k) ? local.shared_keys[k] : "bundles.${b}.${k}"} in ${local.kit_file}"
      if !contains(v, "default") && !contains(v, "lookup") && !contains(keys(local.vars[b]), k)
    ]]),
    flatten([for b, m in local.own : [for k, why in local.reserved : "bundles.${b}.${k}: ${why}" if can(keys(m)) && contains(keys(m), k)]]),
    var.kit_commit == null || can(regex("^[0-9a-f]{40}$", var.kit_commit)) ? [] : ["kit_commit \"${var.kit_commit}\": a full 40-character commit SHA"],
    [for b, m in local.own : "bundles.${b}.command_center_group: set it once at kit.yaml's top level, where the users and group checks read it"
    if can(keys(m)) && contains(keys(m), "command_center_group")],
    try(lower(trimspace(tostring(local.kit.command_center_group))), "") == "account users" ? [
    "command_center_group: \"account users\" is every user in the account: it would open the command center to everyone. Name a group of the people who run the kit"] : [],
    try(lower(trimspace(tostring(local.kit.command_center_group))), "") == "users" ? [
    "command_center_group: \"users\" is every workspace user: it would give them all CAN_USE on cap-evals and open the command center to everyone. Name a group of the people who run the kit"] : [],
    contains(keys(try(local.declared.evals, {})), "kit_commit") && var.kit_commit == null && !local.checkout ? [
    "bundles/evals needs kit_commit: ${var.repo} has no .git (a release), so pass the release's commit to this module (-var kit_commit=<sha>), whose vars give it to the bundle as BUNDLE_VAR_kit_commit"] : [],
    flatten([for b, m in local.raw : [for k, v in m : "bundles/${b} ${k}: a string, not a list or mapping" if v != null && !can(tostring(v))]]),
    flatten([for b, m in local.vars : [for k, v in m : "bundles/${b} ${k}: a value can't span lines" if strcontains(v, "\n")]]),
    flatten([for b, m in local.vars : [for k, v in m : "bundles/${b} ${k} is ${jsonencode(v)}: it goes into an alert's SQL, so it must be a number such as 6 or 0.99"
    if contains(local.sql_numbers, k) && !can(regex("^[0-9]+([.][0-9]+)?$", v))]]),
    flatten([for b, m in local.vars : [for k, v in m : "bundles/${b} catalog is ${jsonencode(v)}: it goes into SQL unquoted, so it must be a name of letters, digits and underscores"
    if k == "catalog" && !can(regex(local.sql_catalog, v))]]),
    fileexists(local.config_file) ? [] : ["config/${var.environment}/coding-agent-config.json doesn't exist: the environment's coding-agent config"],
    !fileexists(local.config_file) || can(jsondecode(file(local.config_file))) ? [] : ["config/${var.environment}/coding-agent-config.json isn't JSON"],
    local.kill_switch_ok ? [] : ["config/${var.environment}/kill-switch.json is missing or isn't {\"killed_model_services\": [<service names>]}"],
    [for i, l in local.model_lists : "coding-agent config: enabled_agents[${i}].config.models.model_services must be a list of model names"
    if l == null && try(local.agents[i].config.models.model_services, null) != null],
    length([for x in local.raw_names : x if !can(tostring(x))]) == 0 ? [] : [
    "coding-agent config: every model name (models, defaults, smart-default tiers) must be a string"],
    [for svc in local.kit_named : "${svc}: isn't in this environment's catalog ${local.catalog} (kit.yaml)"
    if !startswith(svc, "${local.catalog}.cap_gateway.")],
    [for svc in local.kit_named : "${svc}: the coding-agent config names it, but bundles/core doesn't create it for target ${local.target}"
    if !contains(local.created, reverse(split(".", svc))[0])],
    [for svc in local.kit_named : "${svc}: the coding-agent config names it, but it gets no EXECUTE grants: add \"${reverse(split(".", svc))[0]}\" to terraform.extra_model_services"
    if !contains(local.granted, reverse(split(".", svc))[0])],
    [for x in local.extra : "terraform.extra_model_services lists ${x}, which bundles/core doesn't create for target ${local.target}"
    if !contains(local.created, x)],
    # A target named after the environment is deployed in every bundle, so each must have it (copied from target kit, same root_path).
    [for b, c in local.bundles : "bundles/${b} has no target ${var.environment}, which another bundle has: add it, copied from target kit"
    if local.target != "kit" && !contains(keys(try(c.targets, {})), var.environment)],
  )
}

output "vars" {
  description = "Per bundle, each variable's value for this environment (strings, as BUNDLE_VAR_<name> takes them)."
  value       = local.vars
}

output "workspace_host" {
  description = "kit.yaml's workspace_host: the workspace a deploy of this environment must run against (target kit takes the identity's)."
  value       = local.workspace_host
}

output "target" {
  description = "The bundle target that deploys this environment: one named after it if a bundle has it, else kit."
  value       = local.target
}

output "problems" {
  description = "What stops the bundles from being deployed for this environment, each naming its fix; empty when none."
  value       = local.problems
}
