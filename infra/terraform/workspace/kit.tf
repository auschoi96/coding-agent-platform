# The environment's values: config/<environment>/kit.yaml, read here instead of a tfvars file (M17 PR-1a).
#
# kit.yaml has three parts. The top level holds what more than one layer needs (catalog, workspace, identities). `terraform:` holds what
# only this module reads. `bundles:` holds the values only one bundle reads, per bundle (modules/bundle-vars maps the rest to each
# bundle's variables and checks their names against the bundles; here they are checked like every other string).
#
# YAML 1.1 reads an unquoted yes/no/on/off as a boolean, and 0x1f, 0123 or 1e5 as a number, so an unquoted ID can come out as a
# different string with no error. Every string value is therefore quoted in kit.yaml, and the checks below refuse one that isn't. A key
# written twice is also silent (yamldecode keeps the last one, a whole second `terraform:` section included), so that is refused too.
#
# local.kit is the typed view the rest of the module reads. Its conversions are guarded, so a bad file never fails here with HCL's
# "Unsupported attribute". Every problem is reported instead by the preconditions on output "killed_model_services" (outputs.tf),
# which name the file and the key and fail the plan.

locals {
  kit_path = coalesce(var.kit_file, "${path.module}/../../../config/${var.environment}/kit.yaml")
  # A UTF-8 byte order mark, which some editors add, would otherwise become part of the first key.
  kit_text = try(trimprefix(file(local.kit_path), "\uFEFF"), "")
  kit_raw  = try(yamldecode(local.kit_text), null)
  # try(merge(x), {}): x if it is a mapping, else {} (a conditional would need both sides to have one type). The shape is checked in
  # outputs.tf, so a file that is not a mapping still fails the plan.
  kit_top = try(merge(local.kit_raw), {})
  kit_tf  = try(merge(local.kit_top.terraform), {})

  # Which keys exist, and their types.
  kit_top_required = ["catalog", "workspace_host", "workspace_id", "account_id", "warehouse_id", "kit_folder", "ci_client_id",
  "probe_client_id", "eval_client_id", "trial_client_id"]
  kit_top_optional = ["image_publisher_client_id", "provisioning_client_id", "command_center_group"]
  # model_labels: an optional mapping, the picker label of each org model service by short name (the client files render them).
  kit_labels_src = try(merge(local.kit_top.model_labels), {})
  # bundles: an optional mapping of bundle name to a mapping of variable name to value.
  kit_bundles_src = { for b, m in try(merge(local.kit_top.bundles), {}) : b => try(merge(m), {}) }
  kit_tf_required = ["eval_job_deployers", "obs_readers", "model_service_users", "eval_readers", "trace_table"]
  kit_tf_optional = ["extra_model_services", "developer_owned_model_services", "trace_writers", "trace_row_filter_function", "trace_readers",
    "trace_view_days", "sensitive_tool_pattern", "transcript_readers", "grant_policies", "admin_app_name", "secret_recorders",
  "pilot_model_service_users", "beta_skill_users", "study_reader_model_services"]
  kit_tf_strings = ["trace_table", "trace_row_filter_function", "sensitive_tool_pattern", "admin_app_name"]
  kit_tf_lists = ["eval_job_deployers", "obs_readers", "model_service_users", "eval_readers", "extra_model_services",
    "developer_owned_model_services", "trace_writers", "trace_readers", "transcript_readers", "secret_recorders", "beta_skill_users",
  "study_reader_model_services"]
  kit_policy_required   = ["schema", "for_securable_type", "to_principals", "when_condition"]
  kit_policy_strings    = ["schema", "for_securable_type", "when_condition", "comment"]
  kit_policy_attributes = distinct(concat(local.kit_policy_required, local.kit_policy_strings))

  # A list is a YAML sequence: iterable and not a mapping. A value counts as a string only if YAML decoded it as one, which is what
  # quoting guarantees.
  kit_is_list      = { for k in local.kit_tf_lists : k => can([for x in lookup(local.kit_tf, k, null) : x]) && !can(keys(lookup(local.kit_tf, k, null))) }
  kit_policies_src = try(merge(local.kit_tf.grant_policies), {})
  kit_policies_raw = { for name, p in local.kit_policies_src : name => try(merge(p), {}) }
  kit_pilot_src    = try(merge(local.kit_tf.pilot_model_service_users), {})

  kit_missing = concat(
    [for k in local.kit_top_required : k if lookup(local.kit_top, k, null) == null],
    [for k in local.kit_tf_required : "terraform.${k}" if lookup(local.kit_tf, k, null) == null],
  )
  kit_unknown = concat(
    [for k in keys(local.kit_top) : k if !contains(concat(local.kit_top_required, local.kit_top_optional, ["terraform", "model_labels", "bundles"]), k)],
    [for k in keys(local.kit_tf) : "terraform.${k}" if !contains(concat(local.kit_tf_required, local.kit_tf_optional), k)],
  )
  kit_not_mapping = concat(
    lookup(local.kit_top, "terraform", null) != null && !can(keys(local.kit_top.terraform)) ? ["terraform"] : [],
    lookup(local.kit_top, "model_labels", null) != null && !can(keys(local.kit_top.model_labels)) ? ["model_labels"] : [],
    lookup(local.kit_top, "bundles", null) != null && !can(keys(local.kit_top.bundles)) ? ["bundles"] : [],
    [for b, m in try(merge(local.kit_top.bundles), {}) : "bundles.${b}" if !can(keys(m))],
    lookup(local.kit_tf, "grant_policies", null) != null && !can(keys(local.kit_tf.grant_policies)) ? ["terraform.grant_policies"] : [],
    [for name, p in local.kit_policies_src : "terraform.grant_policies.${name}" if !can(keys(p))],
    lookup(local.kit_tf, "pilot_model_service_users", null) != null && !can(keys(local.kit_tf.pilot_model_service_users)) ? ["terraform.pilot_model_service_users"] : [],
  )
  kit_not_list = concat(
    [for k in local.kit_tf_lists : "terraform.${k}" if lookup(local.kit_tf, k, null) != null && !local.kit_is_list[k]],
    lookup(local.kit_tf, "study_reader_model_services", []) == null ? ["terraform.study_reader_model_services"] : [],
    [for svc, principals in local.kit_pilot_src : "terraform.pilot_model_service_users.${svc}" if !(can([for x in principals : x]) && !can(keys(principals)))],
  )
  # Every value that must be a string, with its label: the not-string and blank checks below read this one list.
  kit_strings = concat(
    [for k in concat(local.kit_top_required, local.kit_top_optional) : { label = k, value = local.kit_top[k] } if lookup(local.kit_top, k, null) != null],
    [for k in local.kit_tf_strings : { label = "terraform.${k}", value = local.kit_tf[k] } if lookup(local.kit_tf, k, null) != null],
    flatten([for k in local.kit_tf_lists : [for i, x in local.kit_tf[k] : { label = "terraform.${k}[${i}]", value = x }] if local.kit_is_list[k]]),
    flatten([for svc, principals in local.kit_pilot_src : [for i, x in principals :
    { label = "terraform.pilot_model_service_users.${svc}[${i}]", value = x }] if can([for x in principals : x]) && !can(keys(principals))]),
    flatten([for name, p in local.kit_policies_raw : [for a in local.kit_policy_strings :
    { label = "terraform.grant_policies.${name}.${a}", value = p[a] } if lookup(p, a, null) != null]]),
    flatten([for name, p in local.kit_policies_raw : [for i, x in try([for y in p.to_principals : y], []) :
    { label = "terraform.grant_policies.${name}.to_principals[${i}]", value = x }]]),
    [for name, label in local.kit_labels_src : { label = "model_labels.${name}", value = label }],
    flatten([for b, m in local.kit_bundles_src : [for k, v in m : { label = "bundles.${b}.${k}", value = v }]]),
  )
  kit_not_string = [for v in local.kit_strings : v.label if !startswith(jsonencode(v.value), "\"")]
  kit_blank      = [for v in local.kit_strings : v.label if try(trimspace(v.value) == "", false)]
  # Duplicate keys, found in the file's text, since the decoded value holds only the last one. Two key lines are in one mapping when
  # they have the same indentation and key (its quotes dropped) and no line between them is less indented; that covers every level, policy
  # names and attributes included. Lines are grouped by indentation and key first, so only neighbours within a group are compared and
  # the work stays near linear in the file's length. A block of text that repeats a `key:` line at one indentation is refused too,
  # which errs on the safe side. A one-line {...} mapping can't be checked that way, so it is refused (kit_flow).
  kit_lines = [for l in split("\n", replace(local.kit_text, "\r", "")) : {
    indent = length(regex("^ *", l))
    # One capture group per form (bare, "double", 'single'), so exactly one pair of quotes comes off: '"a"' and a stay different keys.
    key  = try(one([for g in regex("^ *(?:([A-Za-z0-9_.-]+)|\"([^\"]*)\"|'([^']*)') *:(?: |$)", l) : g if g != null]), null)
    code = trimspace(l) != "" && !startswith(trimspace(l), "#")
    flow = can(regex("^ *(- *)?\\{", l)) || can(regex("^ *([A-Za-z0-9_.-]+|\"[^\"]*\"|'[^']*') *: *\\{ *[^} ]", l))
  }]
  kit_key_groups = { for i, l in local.kit_lines : "${l.indent}:${l.key}" => { i = i, key = l.key, indent = l.indent }... if l.key != null }
  kit_duplicate = distinct(flatten([for g in values(local.kit_key_groups) : [for n in range(1, length(g)) : "${g[n].key} (line ${g[n].i + 1})"
  if alltrue([for k in range(g[n - 1].i + 1, g[n].i) : !local.kit_lines[k].code || local.kit_lines[k].indent >= g[n].indent])]]))
  kit_flow = [for i, l in local.kit_lines : "line ${i + 1}" if l.flow]
  kit_policy_problems = flatten([for name, p in local.kit_policies_raw : concat(
    [for a in local.kit_policy_required : "terraform.grant_policies.${name}.${a} is missing" if lookup(p, a, null) == null],
    [for a in keys(p) : "terraform.grant_policies.${name}.${a} is not an attribute" if !contains(local.kit_policy_attributes, a)],
    lookup(p, "to_principals", null) != null && !(can([for y in p.to_principals : y]) && !can(keys(p.to_principals))) ? [
    "terraform.grant_policies.${name}.to_principals must be a list"] : [],
  )])
  kit_trace_view_days_ok = lookup(local.kit_tf, "trace_view_days", null) == null || try(
    tonumber(local.kit_tf.trace_view_days) >= 1 && tonumber(local.kit_tf.trace_view_days) <= 365 &&
  floor(tonumber(local.kit_tf.trace_view_days)) == tonumber(local.kit_tf.trace_view_days), false)

  # The values rendered into SQL that runs as cap-ci (t0/, traces/ and eval_results/*.sql.tftpl): the catalog and the trace table as
  # unquoted identifiers, the workspace ID inside a string literal. So each must be a plain name or number; anything else could change
  # the views' SQL. A trace table's part may instead be backticked (`my-cat`), which SQL takes as one name, as it could before. The
  # bootstrap notebook takes plain names only (ops/bootstrap.py CATALOG and TABLE, kept equal to these by tests/ops), since it splits
  # the name for its grants and its system-catalog check. The raw value is checked, so a missing key is named once, by its own check.
  # sensitive_tool_pattern, also in a string literal, has its own check (no quote or backslash).
  kit_sql_patterns = {
    catalog      = "^[A-Za-z0-9_]+$"
    workspace_id = "^[0-9]+$"
    trace_table  = "^(?:[A-Za-z0-9_]+|`[^`\\n]+`)\\.(?:[A-Za-z0-9_]+|`[^`\\n]+`)\\.(?:[A-Za-z0-9_]+|`[^`\\n]+`)$"
  }
  # tostring(null) is null, not an error, so a null or missing value is "" here explicitly (its own check names it).
  kit_sql_raw = {
    catalog      = lookup(local.kit_top, "catalog", null) == null ? "" : try(tostring(local.kit_top.catalog), "")
    workspace_id = lookup(local.kit_top, "workspace_id", null) == null ? "" : try(tostring(local.kit_top.workspace_id), "")
    trace_table  = lookup(local.kit_tf, "trace_table", null) == null ? "" : try(tostring(local.kit_tf.trace_table), "")
  }
  # yamldecode loses quote style. Only for the exact opt-out, replace quoted markers with null
  # and check the same path again so a matching line elsewhere cannot authorize a bare value.
  kit_trace_unavailable = local.kit_sql_raw.trace_table == "unavailable" ? try(
    yamldecode(replace(local.kit_text, "/(?m): +(?:\"unavailable\"|'unavailable') *(?:#.*)?\\r?$/", ": null")).terraform.trace_table == null,
    false
  ) : false
  kit_sql_valid = {
    for key, pattern in local.kit_sql_patterns :
    key => can(regex(pattern, local.kit_sql_raw[key])) || (key == "trace_table" && local.kit_trace_unavailable)
  }
  kit_sql_problems = [
    for key, valid in local.kit_sql_valid :
    key == "trace_table" ?
    "terraform.trace_table must be <catalog>.<schema>.<table> (each part letters, digits and underscores or backticked) or the exact quoted value \"unavailable\"" :
    "${key} is ${jsonencode(local.kit_sql_raw[key])}, which isn't ${key == "workspace_id" ? "a number" : "a name of letters, digits and underscores"}"
    if trimspace(local.kit_sql_raw[key]) != "" && !valid
  ]

  # The typed view: same names, types and defaults as the variables it replaces.
  # A missing or invalid required value becomes a distinct placeholder ("missing-<key>"), so the rest of the module still plans and the
  # only errors are the readable preconditions, which fail the plan before anything can apply.
  kit_str = merge(
    { for k in local.kit_top_required : k => coalesce(try(tostring(lookup(local.kit_top, k, null)), ""), "missing-${k}") },
    { for k in local.kit_top_optional : k => try(tostring(lookup(local.kit_top, k, null)), null) },
  )
  kit_list = { for k in local.kit_tf_lists : k => try([for x in lookup(local.kit_tf, k, null) : tostring(x) if x != null], []) }
  kit = merge(local.kit_str, local.kit_list, {
    model_labels              = { for name, label in local.kit_labels_src : name => try(tostring(label), "") }
    trace_table               = local.kit_sql_valid.trace_table ? local.kit_sql_raw.trace_table : "missing.trace.table"
    trace_row_filter_function = try(tostring(lookup(local.kit_tf, "trace_row_filter_function", null)), null)
    admin_app_name            = try(tostring(lookup(local.kit_tf, "admin_app_name", null)), null)
    trace_view_days           = lookup(local.kit_tf, "trace_view_days", null) == null ? 30 : try(tonumber(local.kit_tf.trace_view_days), 30)
    sensitive_tool_pattern = lookup(local.kit_tf, "sensitive_tool_pattern", null) == null ? local.kit_default_sensitive_tool_pattern : try(
    tostring(local.kit_tf.sensitive_tool_pattern), local.kit_default_sensitive_tool_pattern)
    grant_policies = {
      for name, p in local.kit_policies_raw : name => {
        # tostring(null) is null, not an error, so coalesce: a resource never sees a null required attribute.
        schema             = coalesce(try(tostring(p.schema), null), "missing")
        for_securable_type = coalesce(try(tostring(p.for_securable_type), null), "missing")
        to_principals      = try([for x in p.to_principals : tostring(x) if x != null], [])
        when_condition     = coalesce(try(tostring(p.when_condition), null), "missing")
        comment            = lookup(p, "comment", null) == null ? null : try(tostring(p.comment), null)
      }
    }
    pilot_model_service_users = {
      for svc, principals in local.kit_pilot_src :
      svc => try([for x in principals : tostring(x) if x != null], [])
    }
  })

  # Java regular expression (Spark RLIKE) over a tool call's arguments that marks it as touching credentials. It goes into a SQL string
  # literal, so it may contain neither a single quote nor a backslash (checked in outputs.tf).
  kit_default_sensitive_tool_pattern = "(?i)[.]databrickscfg|(~|HOME[}]?|/Users/[^/ ]+|/home/[^/ ]+|/root)/[.]databricks/|databricks +auth +token|ug +auth-token|[.]aws/credentials|[.]netrc|[.]git-credentials|id_rsa|id_ed25519"
}
