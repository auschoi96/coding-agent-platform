# Each bundle's variable values for an environment, from config/<environment>/kit.yaml (M17 PR-1c). The bundles used to need a target
# per environment with the values typed in it, which a workspace-mode change set (config/<env>/** only) can't add; now every bundle
# variable an environment sets comes from its kit.yaml, and the bundles keep two targets: dev (the kit's own) and kit (any other).
#
# No providers and no data sources, so CI reads it with `terraform console` and nothing to download (.github/actions/bundle-vars), as
# cap-deploy will. It reads each bundle's own databricks.yml for the variables it declares, so a variable a bundle adds without a value
# here is in `problems` before any bundle command runs. kit.yaml's other checks are the workspace module's (kit.tf).

variable "environment" {
  description = "The environment: config/<environment>/kit.yaml is read."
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
    kit_folder           = "kit_folder"
    warehouse_id         = "warehouse_id"
    ci_application_id    = "ci_client_id"
    probe_application_id = "probe_client_id"
    eval_application_id  = "eval_client_id"
    trial_application_id = "trial_client_id"
  }
  shared = merge({ for v, k in local.shared_keys : v => lookup(local.kit, k, null) }, {
    environment = var.environment
    # The UC secret the bootstrap writes cap-trial's OAuth secret to.
    trial_secret = try("${tostring(local.kit.catalog)}.cap_secrets.cap_trial_oauth", null)
  })
  # Derived here, never set per bundle: one environment has one name.
  reserved = ["environment"]

  # Each declared variable's value: the environment's bundles.<b>.<k>, else the shared key, else none (its default applies).
  raw = { for b, d in local.declared : b => {
    for k, v in d : k => try(local.own[b][k], null) != null ? local.own[b][k] : lookup(local.shared, k, null)
    if !contains(v, "lookup")
  } }
  vars = { for b, m in local.raw : b => { for k, v in m : k => tostring(v) if v != null && can(tostring(v)) } }

  # A target named after the environment, in any bundle, is the git-mode way to give it resources of its own (config-check's model step
  # checks its services against that target); otherwise the generic target `kit` deploys it, with bundles/core's shared services.
  target = anytrue([for b, c in local.bundles : contains(keys(try(c.targets, {})), var.environment)]) ? var.environment : "kit"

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
    flatten([for b, m in local.own : [for k in local.reserved : "bundles.${b}.${k}: set from the environment's name, not per bundle"
    if can(keys(m)) && contains(keys(m), k)]]),
    flatten([for b, m in local.raw : [for k, v in m : "bundles/${b} ${k}: a string, not a list or mapping" if v != null && !can(tostring(v))]]),
    flatten([for b, m in local.vars : [for k, v in m : "bundles/${b} ${k}: a value can't span lines" if strcontains(v, "\n")]]),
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
