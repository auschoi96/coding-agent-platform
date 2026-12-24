provider "databricks" {
  profile = var.databricks_profile
}

locals {
  gateway_schema = "${local.kit.catalog}.cap_gateway"
  # The kit's three org services (bundles/core) plus the environment's own (bundles/core target resources, local.kit.extra_model_services).
  # cap_assistant (assistant.tf) and cap_judge (eval_results.tf) stay outside local.model_services so developers, cap-probe, cap-trial and
  # provisioning never get EXECUTE on them; each honors killed_model_services independently via local.assistant_live / local.judge_live.
  model_services    = concat(["coding_default", "coding_fast", "coding_codex"], local.kit.extra_model_services)
  assistant_service = "cap_assistant"
  judge_service     = "cap_judge"
  # Kill switch: every EXECUTE grant below is dropped for the services listed in config/<environment>/kill-switch.json.
  # UC DENY policies can't deny EXECUTE (only MANAGE ACCESS CONTROL), so revoking is the server-side kill.
  killed_model_services = jsondecode(file(coalesce(var.kill_switch_file, "${path.module}/../../../config/${var.environment}/kill-switch.json"))).killed_model_services
  live_model_services   = setsubtract(local.model_services, local.killed_model_services)
  assistant_live        = !contains(local.killed_model_services, local.assistant_service)
  judge_live            = !contains(local.killed_model_services, local.judge_service)
  # Trace location of MLflow experiment cap-coding-agents (bundles/core), table prefix "cap_agents": where the MLflow tracing plugin
  # (policies/claude/tracing) writes Claude Code sessions, prompts and responses included.
  agent_trace_tables = ["cap_agents_otel_spans", "cap_agents_otel_logs", "cap_agents_otel_metrics", "cap_agents_otel_annotations"]
  agent_trace_writers = {
    for pair in setproduct(local.kit.trace_writers, local.agent_trace_tables) : "${pair[0]}|${pair[1]}" => { principal = pair[0], table = pair[1] }
  }
  pilot_principals = distinct(flatten(values(local.kit.pilot_model_service_users)))
  # Study groups already exist. Only the service grant below uses them. The controller leases membership.
  # Check eligibility independently of the kill switch so an emergency kill always remains possible.
  study_reader_model_groups = {
    for svc in setintersection(local.kit.study_reader_model_services, local.model_services, ["coding_astra", "coding_default"]) :
    svc => "cap-study-model-${local.kit.workspace_id}-${var.environment}-${svc}"
    if !contains(local.kit.developer_owned_model_services, svc) && !contains(keys(local.kit.pilot_model_service_users), svc)
  }
  # Keep these groups dedicated even when disabled. Deployment ACLs use groups/<name>.
  study_reader_role_conflicts = [
    for principal in flatten([
      local.kit.model_service_users, local.pilot_principals, local.kit.eval_job_deployers, local.kit.beta_skill_users,
      local.kit.obs_readers, local.kit.eval_readers, local.kit.trace_writers, local.kit.trace_readers,
      local.kit.transcript_readers, local.kit.secret_recorders, local.kit.command_center_group,
      [for policy in values(local.kit.grant_policies) : policy.to_principals],
      try(local.kit_bundles_src.admin.admin_user, null),
      try(split(",", local.kit_bundles_src.evals.session_reviewers), []),
      try(split(",", local.kit_bundles_src.evals.integrity_reviewers), []),
    ]) : principal if can(regex("(?i)^(groups/)?cap-study-model-[0-9]+-[a-z][a-z0-9-]*-coding_(astra|default)$", trimspace(principal)))
  ]
  # Services listed in pilot_model_service_users are restricted to their named principals only (never granted to model_service_users
  # unless explicitly listed there). Killed services drop out via local.live_model_services so a 1-file kill-switch.json edit always
  # revokes EXECUTE on pilot services too; unknown or developer-owned pilot entries are refused in outputs.tf.
  model_service_user_grants = merge(
    {
      for pair in setproduct(
        local.kit.model_service_users,
        setsubtract(setsubtract(local.live_model_services, local.kit.developer_owned_model_services), keys(local.kit.pilot_model_service_users)),
      ) :
      "${pair[0]}|${pair[1]}" => { principal = pair[0], service = pair[1] }
    },
    {
      for pair in flatten([
        for svc, principals in local.kit.pilot_model_service_users : [
          for p in toset(principals) : { key = "${p}|${svc}", principal = p, service = svc }
        ] if contains(setsubtract(local.live_model_services, local.kit.developer_owned_model_services), svc)
      ]) : pair.key => { principal = pair.principal, service = pair.service }
    },
    {
      for svc, group in local.study_reader_model_groups :
      "${group}|${svc}" => { principal = group, service = svc } if contains(local.live_model_services, svc)
    },
  )
  catalog_users = setsubtract(
    setunion(local.kit.model_service_users, local.pilot_principals, local.kit.beta_skill_users, local.kit.obs_readers, local.kit.eval_readers, local.kit.trace_writers, local.kit.transcript_readers,
    [local.approvers_group, local.reviewers_group]),
    compact([local.kit.ci_client_id, local.kit.probe_client_id, local.kit.eval_client_id, local.kit.trial_client_id, local.kit.image_publisher_client_id,
    local.kit.provisioning_client_id]),
  )
  provisioning_services = local.kit.provisioning_client_id == null ? toset([]) : local.live_model_services
  # Who downloads the published skills: the developers and cap-probe (its probes run ug configure, which installs them).
  # When beta_skill_users is set, cap_skills_beta is granted to beta_skill_users + cap-probe instead of model_service_users.
  beta_skill_readers = length(local.kit.beta_skill_users) > 0 ? local.kit.beta_skill_users : local.kit.model_service_users
  skill_readers = merge(
    {
      for p in setunion(local.beta_skill_readers, [local.kit.probe_client_id]) :
      "${p}|cap_skills_beta" => { principal = p, schema = "cap_skills_beta" }
    },
    {
      for p in setunion(local.kit.model_service_users, [local.kit.probe_client_id]) :
      "${p}|cap_skills_stable" => { principal = p, schema = "cap_skills_stable" }
    },
  )
}

# ---- Service principals ----------------------------------------------------------

# The kit's service principals are the admin's (Austin, 2026-11-04): they must exist before the first deploy, because cap-ci
# deploys bundles/core (schemas, model services, the Lakebase project that holds this state) and so owns them, and core refers to
# cap-probe and cap-eval (rate limits, experiment and warehouse access). README, "Bootstrap", and docs/quickstart.md. This
# configuration looks them up by application ID and manages their entitlements and access; it doesn't create them.
data "databricks_service_principal" "ci" {
  application_id = local.kit.ci_client_id
}

# Calls the gateway like a developer would: consumer entitlement plus EXECUTE on the org services.
data "databricks_service_principal" "probe" {
  application_id = local.kit.probe_client_id
}

resource "databricks_entitlements" "probe" {
  service_principal_id = data.databricks_service_principal.probe.id
  workspace_consume    = true
}

# Eval trials and their Sandboxes run as cap-trial, not cap-eval (M16 PR-G2b): a Sandbox carries its creator's credential and
# mounts, and an agent under test could use them (gap 76). It gets what a trial needs and no more: workspace access, because the Sandbox
# API refuses a consumer (403, "disabled for users without the workspace-access entitlement"; docs/evidence/m16-cap-trial.md); SQL
# access, for the SQL MCP server's queries (Austin, 2026-11-19); EXECUTE on the org services; read on the task images and the MCP
# fixture view. No other volume, trace, result-table or kit-folder access.
data "databricks_service_principal" "trial" {
  application_id = local.kit.trial_client_id
}

resource "databricks_entitlements" "trial" {
  service_principal_id  = data.databricks_service_principal.trial.id
  workspace_access      = true
  databricks_sql_access = true
}

# Pushes -sandbox images to Artifact Registry (evals/harbor/sandbox-image). Optional: only for eval tasks with custom images.
data "databricks_service_principal" "image_publisher" {
  count          = local.kit.image_publisher_client_id == null ? 0 : 1
  application_id = local.kit.image_publisher_client_id
}

# Runs the Harbor eval Jobs (bundles/evals): reads cap-trial's secret and creates the trial Sandboxes as cap-trial, writes the results.
# Its trace-table grants went with the trials' live traces (M16, #147). SQL access was for MLflow's annotation of those traces through a
# warehouse; it stays until a run shows nothing else needs it (MLflow's evaluation-dataset API in the review task is the open question).
data "databricks_service_principal" "eval" {
  application_id = local.kit.eval_client_id
}

resource "databricks_entitlements" "eval" {
  service_principal_id  = data.databricks_service_principal.eval.id
  workspace_access      = true
  databricks_sql_access = true
}

# Reads the coding-agent config and lists models while an MDM policy runs `ug configure --global` on a developer machine. Developers
# then sign in as themselves. Its secret sits in every device's MDM policy, so nothing beyond what that read needs. Optional.
data "databricks_service_principal" "provisioning" {
  count          = local.kit.provisioning_client_id == null ? 0 : 1
  application_id = local.kit.provisioning_client_id
}

resource "databricks_entitlements" "provisioning" {
  count                = local.kit.provisioning_client_id == null ? 0 : 1
  service_principal_id = data.databricks_service_principal.provisioning[0].id
  workspace_access     = true
}

# Until 2026-11-04 this configuration created the SPs. Forget those resources without deleting the SPs.
removed {
  from = databricks_service_principal.ci
  lifecycle {
    destroy = false
  }
}

removed {
  from = databricks_service_principal.probe
  lifecycle {
    destroy = false
  }
}

removed {
  from = databricks_service_principal.image_publisher
  lifecycle {
    destroy = false
  }
}

removed {
  from = databricks_service_principal.eval
  lifecycle {
    destroy = false
  }
}

moved {
  from = databricks_grant.catalog_image_publisher
  to   = databricks_grant.catalog_image_publisher[0]
}

moved {
  from = databricks_grant.images_image_publisher
  to   = databricks_grant.images_image_publisher[0]
}

# Deploying a Job with run_as cap-eval needs the servicePrincipal.user role on it; workspace admin isn't enough. This rule
# set is authoritative: cap-ci is its manager, and whoever created the SP loses that role (workspace admins keep their rights).
resource "databricks_access_control_rule_set" "eval" {
  name = "accounts/${local.kit.account_id}/servicePrincipals/${data.databricks_service_principal.eval.application_id}/ruleSets/default"
  grant_rules {
    principals = [data.databricks_service_principal.ci.acl_principal_id]
    role       = "roles/servicePrincipal.manager"
  }
  grant_rules {
    principals = concat([data.databricks_service_principal.ci.acl_principal_id], local.kit.eval_job_deployers)
    role       = "roles/servicePrincipal.user"
  }
}

# ---- Catalog and schema access ----------------------------------------------------

# CI applies this configuration, which reads and changes grants across the kit catalog (including catalog-level grants), and
# bundles/core creates the cap_* schemas as CI. This resource holds all of cap-ci's privileges on the catalog, so it has to list
# CREATE_SCHEMA as well, or the first apply would revoke the grant the admin made in docs/quickstart.md step 1.
resource "databricks_grant" "catalog_ci" {
  catalog    = local.kit.catalog
  principal  = data.databricks_service_principal.ci.application_id
  privileges = ["USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA", "MANAGE"]
}

# CI creates and owns the T0 views (t0_views.tf); catalog MANAGE doesn't include CREATE TABLE.
resource "databricks_grant" "obs_ci" {
  schema     = "${local.kit.catalog}.cap_obs"
  principal  = data.databricks_service_principal.ci.application_id
  privileges = ["USE_SCHEMA", "CREATE_TABLE"]
}

# CI deploys the org model services (bundles/core). Catalog MANAGE doesn't include CREATE SERVICE; until coding_codex, every service
# had been created by the developer and bound into CI's bundle state.
resource "databricks_grant" "gateway_ci" {
  schema     = local.gateway_schema
  principal  = data.databricks_service_principal.ci.application_id
  privileges = ["CREATE_SERVICE"]
}

# The T0 dashboard queries with each viewer's rights and an alert with its owner's; owning the catalog doesn't grant reads.
resource "databricks_grant" "obs_readers" {
  for_each   = toset(local.kit.obs_readers)
  schema     = "${local.kit.catalog}.cap_obs"
  principal  = each.key
  privileges = ["USE_SCHEMA", "SELECT"]
}

resource "databricks_grant" "catalog_probe" {
  catalog    = local.kit.catalog
  principal  = data.databricks_service_principal.probe.application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "catalog_image_publisher" {
  count      = local.kit.image_publisher_client_id == null ? 0 : 1
  catalog    = local.kit.catalog
  principal  = data.databricks_service_principal.image_publisher[0].application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "images_image_publisher" {
  count      = local.kit.image_publisher_client_id == null ? 0 : 1
  schema     = "${local.kit.catalog}.cap_images"
  principal  = data.databricks_service_principal.image_publisher[0].application_id
  privileges = ["USE_SCHEMA", "CREATE_VOLUME", "WRITE_VOLUME", "READ_VOLUME"]
}

resource "databricks_grant" "gateway_probe" {
  schema     = local.gateway_schema
  principal  = data.databricks_service_principal.probe.application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "catalog_provisioning" {
  count      = local.kit.provisioning_client_id == null ? 0 : 1
  catalog    = local.kit.catalog
  principal  = data.databricks_service_principal.provisioning[0].application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "gateway_provisioning" {
  count      = local.kit.provisioning_client_id == null ? 0 : 1
  schema     = local.gateway_schema
  principal  = data.databricks_service_principal.provisioning[0].application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "catalog_eval" {
  catalog    = local.kit.catalog
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "gateway_eval" {
  schema     = local.gateway_schema
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "catalog_trial" {
  catalog    = local.kit.catalog
  principal  = data.databricks_service_principal.trial.application_id
  privileges = ["USE_CATALOG"]
}

resource "databricks_grant" "gateway_trial" {
  schema     = local.gateway_schema
  principal  = data.databricks_service_principal.trial.application_id
  privileges = ["USE_SCHEMA"]
}

# Trials start from the -sandbox task images.
resource "databricks_grant" "images_eval" {
  schema     = "${local.kit.catalog}.cap_images"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA", "READ_VOLUME"]
}

# The Sandbox's creator pulls its image, so a trial created as cap-trial needs the same read: without it, creating a Sandbox from a
# -sandbox image fails with PermissionDenied (docs/evidence/m16-cap-trial.md).
resource "databricks_grant" "images_trial" {
  schema     = "${local.kit.catalog}.cap_images"
  principal  = data.databricks_service_principal.trial.application_id
  privileges = ["USE_SCHEMA", "READ_VOLUME"]
}

# CREATE_TABLE: the review task (evals/harbor/cap_harbor/review.py) creates the MLflow evaluation dataset cap_evals.integrity_review on its
# first run, through MLflow's dataset API; Terraform has no resource for a managed evaluation dataset.
resource "databricks_grant" "evals_eval" {
  schema     = "${local.kit.catalog}.cap_evals"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA", "CREATE_TABLE"]
}

resource "databricks_grant" "harbor_runs_eval" {
  volume     = "${local.kit.catalog}.cap_evals.harbor_runs"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["READ_VOLUME", "WRITE_VOLUME"]
}

resource "databricks_grant" "traces_eval" {
  schema     = "${local.kit.catalog}.cap_traces"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA"]
}

# The MLflow tracing plugin's writers. The ingest path needs MODIFY and SELECT on the target table for the writing principal (Zerobus
# reference; the export fails with "Failed to get signed principal context token" without them). Table-level SELECT lets a writer read
# every row, prompts and responses included, unless the row filter below hides them: so local.kit.trace_writers is empty by default and
# a non-empty list requires the filter. cap-probe is the policy-accept check's writer and only writes probe sessions.
resource "databricks_grant" "traces_probe" {
  schema     = "${local.kit.catalog}.cap_traces"
  principal  = data.databricks_service_principal.probe.application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "agent_traces_probe" {
  for_each   = toset(local.agent_trace_tables)
  table      = "${local.kit.catalog}.cap_traces.${each.key}"
  principal  = data.databricks_service_principal.probe.application_id
  privileges = ["SELECT", "MODIFY"]
}

resource "databricks_grant" "traces_writers" {
  for_each   = toset(local.kit.trace_writers)
  schema     = "${local.kit.catalog}.cap_traces"
  principal  = each.key
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "agent_traces_writers" {
  for_each   = local.agent_trace_writers
  table      = "${local.kit.catalog}.cap_traces.${each.value.table}"
  principal  = each.value.principal
  privileges = ["SELECT", "MODIFY"]
}

# ---- Gateway services ---------------------------------------------------------------

resource "databricks_grant" "model_service_probe" {
  for_each      = local.live_model_services
  model_service = "${local.gateway_schema}.${each.key}"
  principal     = data.databricks_service_principal.probe.application_id
  privileges    = ["EXECUTE"]
}

resource "databricks_grant" "model_service_eval" {
  for_each      = local.live_model_services
  model_service = "${local.gateway_schema}.${each.key}"
  principal     = data.databricks_service_principal.eval.application_id
  privileges    = ["EXECUTE"]
}

# Trials call the org services from inside their Sandboxes as cap-trial; over live_model_services, so the kill switch drops these too.
resource "databricks_grant" "model_service_trial" {
  for_each      = local.live_model_services
  model_service = "${local.gateway_schema}.${each.key}"
  principal     = data.databricks_service_principal.trial.application_id
  privileges    = ["EXECUTE"]
}

# ug configure lists only the services the caller can use. A killed service drops out of the next MDM run's configuration too.
resource "databricks_grant" "model_service_provisioning" {
  for_each      = local.provisioning_services
  model_service = "${local.gateway_schema}.${each.key}"
  principal     = data.databricks_service_principal.provisioning[0].application_id
  privileges    = ["EXECUTE"]
}

# Developers. The services' owner (cap-ci) can always call them; everyone else needs these grants, and the kill switch drops them.
resource "databricks_grant" "gateway_users" {
  for_each   = setunion(local.kit.model_service_users, local.pilot_principals)
  schema     = local.gateway_schema
  principal  = each.key
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "model_service_users" {
  for_each      = local.model_service_user_grants
  model_service = "${local.gateway_schema}.${each.value.service}"
  principal     = each.value.principal
  privileges    = ["EXECUTE"]
}

# Reading a skill needs USE_SCHEMA (its metadata) and READ_VOLUME (its files); READ_VOLUME on the schema covers every skill version
# published there, so no grant per skill. Without READ_VOLUME the files look missing ("no such directory", "file does not exist";
# tested 2026-11-18, docs/evidence/m15-skill-readers.md).
resource "databricks_grant" "skill_readers" {
  for_each   = local.skill_readers
  schema     = "${local.kit.catalog}.${each.value.schema}"
  principal  = each.value.principal
  privileges = ["USE_SCHEMA", "READ_VOLUME"]
}

# Every person or group the kit grants something in the catalog needs USE_CATALOG on it (output "catalog_users"). Terraform doesn't
# grant it: the catalog is the adopter's, and a databricks_grant is authoritative for its principal. Its create removes every other
# privilege the principal holds there (catalog/resource_grant.go:19-89 @1.140.0), and the plan shows only a create. On the scratch
# workspace the first apply took the admin's ALL_PRIVILEGES and MANAGE (2026-11-23, M17 PR-2a-6). cap-deploy adds USE_CATALOG where
# it's missing, add-only. The quickstart's CLI path does the same after step 4's apply. A state from before keeps its grants:
# they're forgotten, not destroyed. Keep this block for good: without it, a state still holding the instances would plan their
# destroy, which revokes. cap-deploy's bootstrap allows these forgets alone, and apply mode (PR-2b) needs the same exception.
removed {
  from = databricks_grant.catalog_users
  lifecycle {
    destroy = false
  }
}

# Row filter on the trace tables (off by default). Hides every row from the writers while their ingest keeps working: tried 2026-11-02
# (docs/evidence/m5-trace-row-filter.md). The spans carry no trusted user column, so this hides by principal, not by owner of the row.
resource "databricks_policy_info" "trace_row_filter" {
  count                 = local.kit.trace_row_filter_function == null ? 0 : 1
  name                  = "cap_hide_trace_rows"
  policy_type           = "POLICY_TYPE_ROW_FILTER"
  on_securable_type     = "SCHEMA"
  on_securable_fullname = "${local.kit.catalog}.cap_traces"
  for_securable_type    = "TABLE"
  to_principals         = concat([data.databricks_service_principal.probe.application_id], local.kit.trace_writers)
  except_principals     = length(local.kit.trace_readers) == 0 ? null : local.kit.trace_readers
  comment               = "Writers of trace rows cannot read them. Kit: infra/terraform/workspace."

  row_filter = {
    function_name = local.kit.trace_row_filter_function
  }
}

# ---- ABAC GRANT policies (off by default) -----------------------------------------------
# Tag-keyed EXECUTE for model, model service, model provider service and MCP service. They only add access (a union with direct
# grants), so they do not undo the kill switch. docs/evidence/m2-abac-grant-policy.md

resource "databricks_policy_info" "grant" {
  for_each              = local.kit.grant_policies
  name                  = each.key
  policy_type           = "POLICY_TYPE_GRANT"
  on_securable_type     = "SCHEMA"
  on_securable_fullname = each.value.schema
  for_securable_type    = each.value.for_securable_type
  to_principals         = each.value.to_principals
  when_condition        = each.value.when_condition
  comment               = each.value.comment

  grant = {
    privileges = ["EXECUTE"]
  }
}
