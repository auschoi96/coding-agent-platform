# Copy this directory to infra/terraform/workspace/modules/bundle-vars/tests in a disposable checkout.
# From the bundle-vars module, terraform init -backend=false and terraform test need no providers.
# The module reads bundles/<bundle>/databricks.yml, so a variable a bundle adds without a value fails dev's run below.
# Dev's values must be exactly what the dev targets set inline before this module (bundles/*/databricks.yml at f9bbcd4): a different
# value would change dev's deploy. `bundle validate -o json` as cap-ci showed the same resolved variables and resources (2026-11-21).
# One change since, on purpose: dev's canary_pause_status and change_eval_pause_status are PAUSED.

variables {
  environment = "dev"
  repo        = "../../../../.."
}

run "dev_gets_the_values_its_targets_had" {
  command = plan
  assert {
    condition     = output.problems == []
    error_message = "Dev's kit.yaml gives every bundle what it needs: ${join("; ", output.problems)}"
  }
  assert {
    condition     = !contains(keys(output.vars.evals), "kit_commit")
    error_message = "A checkout gets no kit_commit from here, so the bundle's default (its own commit) applies."
  }
  assert {
    condition     = output.target == "dev" && output.workspace_host == "https://example-dev.cloud.databricks.com"
    error_message = "Dev deploys its own target, in its own workspace."
  }
  assert {
    condition = output.vars == {
      admin = {
        admin_user           = "admin@example.com"
        catalog              = "cap_dev_catalog"
        environment          = "dev"
        eval_application_id  = "6928a414-d702-4592-8a7a-d52d0b5cbae7"
        kit_folder           = "/Workspace/Users/78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
        probe_application_id = "d9b79295-978f-42ea-b193-67709b4e42b8"
        reviewers_group      = "cap-reviewers-7474652437380126-dev"
        workspace_id         = "7474652437380126"
      }
      core = {
        catalog              = "cap_dev_catalog"
        ci_application_id    = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
        environment          = "dev"
        eval_application_id  = "6928a414-d702-4592-8a7a-d52d0b5cbae7"
        kit_folder           = "/Workspace/Users/78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
        probe_application_id = "d9b79295-978f-42ea-b193-67709b4e42b8"
        trial_application_id = "579e6b2f-0e06-4181-8433-6b0409faeeee"
      }
      evals = {
        alert_email              = "admin@example.com"
        canary_pause_status      = "PAUSED"
        catalog                  = "cap_dev_catalog"
        change_eval_pause_status = "PAUSED"
        ci_application_id        = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
        environment              = "dev"
        eval_application_id      = "6928a414-d702-4592-8a7a-d52d0b5cbae7"
        integrity_reviewers      = "admin@example.com"
        kit_folder               = "/Workspace/Users/78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
        reviewers_group          = "cap-reviewers-7474652437380126-dev"
        session_reviewers        = "admin@example.com"
        trial_application_id     = "579e6b2f-0e06-4181-8433-6b0409faeeee"
        trial_secret             = "cap_dev_catalog.cap_secrets.cap_trial_oauth"
      }
      telemetry = {
        alert_email       = "admin@example.com"
        catalog           = "cap_dev_catalog"
        ci_application_id = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
        environment       = "dev"
        kit_folder        = "/Workspace/Users/78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
        warehouse_id      = "c51258c6910dccd9"
      }
    }
    error_message = "Dev's values are the ones its targets set inline before (this file's header)."
  }
}

run "another_environment_uses_the_generic_target" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod.yaml"
  }
  assert {
    condition     = output.problems == [] && output.target == "kit"
    error_message = "An environment without a target of its own deploys target kit: ${join("; ", output.problems)}"
  }
  assert {
    condition     = alltrue([for b in ["core", "admin", "telemetry", "evals"] : output.vars[b].environment == "prod"])
    error_message = "environment is the environment's name, in every bundle (target kit's state path names it)."
  }
  assert {
    condition     = output.vars.evals.trial_secret == "prod_catalog.cap_secrets.cap_trial_oauth" && output.vars.evals.reviewers_group == "cap-reviewers-1-prod" && output.vars.admin.reviewers_group == "cap-reviewers-1-prod"
    error_message = "cap-trial's secret and reviewers_group are derived from kit.yaml's catalog, workspace_id, and environment."
  }
  assert {
    condition     = output.vars.telemetry.warehouse_id == "wh-telemetry" && !contains(keys(output.vars.admin), "warehouse_id")
    error_message = "bundles.<bundle> overrides a shared key for that bundle only, and a lookup (the command center's warehouse) takes no value."
  }
  assert {
    condition     = output.vars.evals.canary_pause_status == "PAUSED" && !contains(keys(output.vars.evals), "change_eval_pause_status")
    error_message = "A variable with a default is set only when kit.yaml sets it."
  }
  assert {
    condition     = output.vars.core.ci_application_id == "ci-id" && output.vars.evals.integrity_reviewers == "a@example.invalid,b@example.invalid"
    error_message = "Shared keys map to the bundles' names, and a comma-separated value passes as written."
  }
}

run "missing_bundle_values_are_named" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-no-bundles.yaml"
  }
  assert {
    condition = toset(output.problems) == toset([
      "bundles/admin needs admin_user: set bundles.admin.admin_user in tests/fixtures/kit-no-bundles.yaml",
      "bundles/evals needs alert_email: set bundles.evals.alert_email in tests/fixtures/kit-no-bundles.yaml",
      "bundles/evals needs integrity_reviewers: set bundles.evals.integrity_reviewers in tests/fixtures/kit-no-bundles.yaml",
      "bundles/evals needs session_reviewers: set bundles.evals.session_reviewers in tests/fixtures/kit-no-bundles.yaml",
      "bundles/telemetry needs alert_email: set bundles.telemetry.alert_email in tests/fixtures/kit-no-bundles.yaml",
    ])
    error_message = "Each bundle-only value a bundle needs is named, with where to set it: ${join("; ", output.problems)}"
  }
}

run "a_missing_shared_key_names_the_kit_key" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-no-ci.yaml"
  }
  assert {
    condition = toset(output.problems) == toset([
      "bundles/core needs ci_application_id: set ci_client_id in tests/fixtures/kit-no-ci.yaml",
      "bundles/evals needs ci_application_id: set ci_client_id in tests/fixtures/kit-no-ci.yaml",
      "bundles/telemetry needs ci_application_id: set ci_client_id in tests/fixtures/kit-no-ci.yaml",
    ])
    error_message = "A shared value is set at kit.yaml's top level, under its own name: ${join("; ", output.problems)}"
  }
}

run "bundles_that_is_not_a_mapping_does_not_crash" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-bundles-string.yaml"
  }
  assert {
    condition     = length(output.problems) == 5
    error_message = "bundles: as a string counts as no values (kit.tf refuses its shape): ${join("; ", output.problems)}"
  }
}

run "bad_bundle_values_are_refused" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-bad-bundles.yaml"
  }
  assert {
    condition = alltrue([for want in [
      "bundles.alerts: no such bundle",
      "bundles.evals.nope: bundles/evals has no variable nope",
      "bundles.admin.warehouse_id: has a lookup",
      "bundles/evals alert_email: a string, not a list or mapping",
      "bundles/evals integrity_reviewers: a value can't span lines",
      "bundles.evals.environment: set from the environment's name",
      "bundles.evals.kit_commit: set by the deploy",
    ] : anytrue([for p in output.problems : strcontains(p, want)])])
    error_message = "Each bad value is named: ${join("; ", output.problems)}"
  }
}

run "a_target_named_after_the_environment_must_be_in_every_bundle" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-partial-target"
    kit_file    = "tests/fixtures/kit-prod.yaml"
  }
  assert {
    condition = output.target == "prod" && toset([for p in output.problems : p if strcontains(p, "has no target prod")]) == toset([
      "bundles/admin has no target prod, which another bundle has: add it, copied from target kit",
      "bundles/telemetry has no target prod, which another bundle has: add it, copied from target kit",
      "bundles/evals has no target prod, which another bundle has: add it, copied from target kit",
    ])
    error_message = "Only core has target prod, so the other three are named: ${join("; ", output.problems)}"
  }
}

# The model-service rule, on the fixture repo tests/fixtures/repo-models: a base service, one named by model_service_id, one under
# targets.prod, a missing default, a missing smart-default tier, a missing extra, a system.ai service (not the kit's) and a
# kill-switch target (config-check's grant rule, not this one). config-check's model step gave the same services on this repo
# (docs/evidence/m17-bundle-vars.md, "Model-service rule").
run "configured_services_must_be_created_for_the_deploying_target" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-models"
  }
  assert {
    condition = output.target == "prod" && toset([for p in output.problems : p if strcontains(p, "create")]) == toset([
      "cat.cap_gateway.svc_missing: the coding-agent config names it, but bundles/core doesn't create it for target prod",
      "cat.cap_gateway.svc_tier_missing: the coding-agent config names it, but bundles/core doesn't create it for target prod",
      "terraform.extra_model_services lists svc_gone, which bundles/core doesn't create for target prod",
    ])
    error_message = "Base, model_service_id and targets.prod services are created; the missing ones are named: ${join("; ", output.problems)}"
  }
}

run "an_environment_on_the_generic_target_gets_the_base_services_only" {
  command = plan
  variables {
    environment = "staging"
    repo        = "tests/fixtures/repo-models"
  }
  assert {
    condition = output.target == "kit" && toset([for p in output.problems : p if strcontains(p, "create")]) == toset([
      "cat.cap_gateway.svc_missing: the coding-agent config names it, but bundles/core doesn't create it for target kit",
      "cat.cap_gateway.svc_prod: the coding-agent config names it, but bundles/core doesn't create it for target kit",
      "cat.cap_gateway.svc_tier_missing: the coding-agent config names it, but bundles/core doesn't create it for target kit",
      "terraform.extra_model_services lists svc_gone, which bundles/core doesn't create for target kit",
      "terraform.extra_model_services lists svc_prod, which bundles/core doesn't create for target kit",
    ])
    error_message = "Without a target of its own, prod's own service isn't created: ${join("; ", output.problems)}"
  }
}

run "configured_services_must_be_in_the_catalog_and_granted" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-models"
  }
  assert {
    condition     = contains(output.problems, "other.cap_gateway.svc_base: isn't in this environment's catalog cat (kit.yaml)")
    error_message = "A service in another catalog is named, though its short name is created: ${join("; ", output.problems)}"
  }
  assert {
    condition = toset([for p in output.problems : regex("^([^:]+):", p)[0] if strcontains(p, "EXECUTE")]) == toset([
      "cat.cap_gateway.svc_base", "cat.cap_gateway.svc_named", "cat.cap_gateway.svc_missing", "cat.cap_gateway.svc_tier_missing",
      "other.cap_gateway.svc_base",
    ])
    error_message = "Every configured service outside the kit's three and extra_model_services (svc_prod is an extra) gets no grants: ${join("; ", output.problems)}"
  }
}

run "odd_config_shapes_are_named_not_a_crash" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-models"
    config_file = "tests/fixtures/config-odd-shapes.json"
  }
  assert {
    condition = alltrue([for want in [
      "enabled_agents[0].config.models.model_services must be a list of model names",
      "every model name (models, defaults, smart-default tiers) must be a string",
      "cat.cap_gateway.svc_base: the coding-agent config names it, but it gets no EXECUTE grants",
    ] : anytrue([for p in output.problems : strcontains(p, want)])])
    error_message = "A string model list and a nested default are named, and a defaults list is still read: ${join("; ", output.problems)}"
  }
}

run "a_missing_coding_agent_config_is_named" {
  command = plan
  variables {
    environment = "prod"
    kit_file    = "tests/fixtures/kit-prod.yaml"
  }
  assert {
    condition     = contains(output.problems, "config/prod/coding-agent-config.json doesn't exist: the environment's coding-agent config")
    error_message = "No coding-agent config is a problem, not an empty one: ${join("; ", output.problems)}"
  }
  assert {
    condition     = contains(output.problems, "config/prod/kill-switch.json is missing or isn't {\"killed_model_services\": [<service names>]}")
    error_message = "No kill switch stops the run before its first stage: ${join("; ", output.problems)}"
  }
}

run "a_coding_agent_config_that_is_not_json_is_named" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-models"
    config_file = "tests/fixtures/config-not-json.txt"
  }
  assert {
    condition     = contains(output.problems, "config/prod/coding-agent-config.json isn't JSON")
    error_message = "A config that doesn't parse is named, not read as empty: ${join("; ", output.problems)}"
  }
}

run "an_unreadable_kill_switch_is_named" {
  command = plan
  variables {
    environment      = "prod"
    repo             = "tests/fixtures/repo-models"
    kill_switch_file = "tests/fixtures/kill-switch-bad.json"
  }
  assert {
    condition     = contains(output.problems, "config/prod/kill-switch.json is missing or isn't {\"killed_model_services\": [<service names>]}")
    error_message = "A kill switch without its list is named: ${join("; ", output.problems)}"
  }
}

run "a_kill_switch_entry_that_is_not_a_name_is_named" {
  command = plan
  variables {
    environment      = "prod"
    repo             = "tests/fixtures/repo-models"
    kill_switch_file = "tests/fixtures/kill-switch-number.json"
  }
  assert {
    condition     = contains(output.problems, "config/prod/kill-switch.json is missing or isn't {\"killed_model_services\": [<service names>]}")
    error_message = "A number in the kill switch is named (tolist would have turned it into \"7\"): ${join("; ", output.problems)}"
  }
}

# kit_commit: a release has no .git, so bundles/evals' default (${bundle.git.commit}) would record "" with every trial. The fixture repo
# has no .git, like a release; the repository's own checkout (dev's run above) needs no value and gets none.
run "a_release_needs_the_commit_it_was_made_from" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-models"
  }
  assert {
    condition     = contains(output.problems, "bundles/evals needs kit_commit: tests/fixtures/repo-models has no .git (a release), so pass the release's commit to this module (-var kit_commit=<sha>), whose vars give it to the bundle as BUNDLE_VAR_kit_commit")
    error_message = "A release without kit_commit is named before any deploy: ${join("; ", output.problems)}"
  }
  assert {
    condition     = !contains(keys(output.vars.evals), "kit_commit")
    error_message = "No value means no BUNDLE_VAR_kit_commit at all (an empty one would replace the bundle's default): ${jsonencode(output.vars.evals)}"
  }
}

run "a_release_commit_goes_to_the_evals_bundle" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-models"
    kit_commit  = "a99224da3c0aa16c99e5e843ff9f52fe0219d6b3"
  }
  assert {
    condition     = output.vars.evals.kit_commit == "a99224da3c0aa16c99e5e843ff9f52fe0219d6b3" && length([for p in output.problems : p if strcontains(p, "kit_commit")]) == 0
    error_message = "The release's commit is the evals bundle's kit_commit: ${join("; ", output.problems)}"
  }
}

run "a_commit_that_is_not_a_full_sha_is_refused" {
  command = plan
  variables {
    environment = "prod"
    repo        = "tests/fixtures/repo-models"
    kit_commit  = "a99224d"
  }
  assert {
    condition     = contains(output.problems, "kit_commit \"a99224d\": a full 40-character commit SHA")
    error_message = "A short or empty commit is refused: ${join("; ", output.problems)}"
  }
}

# Values that go into an alert's SQL (query_text, run as cap-ci): the catalog must be a plain name and the thresholds bare numbers
# (sql_catalog, sql_numbers). A threshold carrying SQL would run in the alert, whose mail sends the rows.
run "values_that_would_change_an_alerts_sql_are_named" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-sql-values.yaml"
  }
  assert {
    condition = toset(output.problems) == toset(concat(
      [for b in ["admin", "core", "evals", "telemetry"] : "bundles/${b} catalog is \"prod--\": it goes into SQL unquoted, so it must be a name of letters, digits and underscores"],
      ["bundles/evals canary_missing_hours is \"0 HOURS OR true UNION ALL SELECT 1 --\": it goes into an alert's SQL, so it must be a number such as 6 or 0.99"],
    ))
    error_message = "Only the catalog and the SQL-carrying threshold are named, and the numbers (48, 0.99, 14.4, 60000) pass: ${join("; ", output.problems)}"
  }
}

run "plain_numbers_and_names_pass" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod.yaml"
  }
  assert {
    condition     = output.problems == []
    error_message = "A plain catalog and no thresholds plan clean: ${join("; ", output.problems)}"
  }
}

# An identity or derived key set per bundle (bundles.<b>.<k>) is refused, each once, and never becomes the bundle's value: an
# eval_application_id override would make every eval Job run as another SP (the verifier, #242).
run "identity_and_derived_keys_cant_be_set_per_bundle" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-bundle-identities.yaml"
  }
  assert {
    condition = toset([for p in output.problems : p if startswith(p, "bundles.") && !strcontains(p, "has no variable")]) == toset(concat(
      [for k in ["catalog", "ci_application_id", "eval_application_id", "kit_folder", "trial_application_id"] :
      "bundles.evals.${k}: it names the install's identities or places: set it once at kit.yaml's top level, never per bundle"],
      ["bundles.evals.trial_secret: derived from the catalog (<catalog>.cap_secrets.cap_trial_oauth), not in kit.yaml"],
      ["bundles.admin.probe_application_id: it names the install's identities or places: set it once at kit.yaml's top level, never per bundle"],
      ["bundles.admin.environment: set from the environment's name, not per bundle"],
      [for k in ["image_publisher_client_id", "provisioning_client_id"] :
      "bundles.telemetry.${k}: it names the install's identities or places: set it once at kit.yaml's top level, never per bundle"],
      ["bundles.evals.kit_commit: set by the deploy (the checkout's or the release's commit), not in kit.yaml"],
    ))
    error_message = "Each identity or derived key set per bundle is named once: ${join("; ", output.problems)}"
  }
  assert {
    condition = (output.vars.evals.eval_application_id == "eval-id" && output.vars.evals.ci_application_id == "ci-id"
      && output.vars.evals.catalog == "prod_catalog" && output.vars.evals.kit_folder == "/Workspace/Users/prod-ci"
      && output.vars.evals.trial_application_id == "trial-id" && output.vars.evals.trial_secret == "prod_catalog.cap_secrets.cap_trial_oauth"
      && !contains(keys(output.vars.evals), "kit_commit") && output.vars.admin.probe_application_id == "probe-id" && output.vars.admin.eval_application_id == "eval-id"
    && output.vars.admin.environment == "prod" && output.vars.admin.workspace_id == "1")
    error_message = "No override reaches a bundle's values: they stay the shared keys' and the derived ones."
  }
}

run "admin_spend_control_vars_work_with_defaults_and_overrides" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod.yaml"
  }
  assert {
    condition = (
      length(output.problems) == 0 &&
      !contains(keys(output.vars.admin), "allow_eval_launch") &&
      !contains(keys(output.vars.admin), "eval_daily_usd_cap") &&
      !contains(keys(output.vars.admin), "max_launch_usd") &&
      yamldecode(file("../../../../../bundles/admin/databricks.yml")).variables.allow_eval_launch.default == "false"
    )
    error_message = "bundles/admin spend-control vars with defaults should produce zero problems, omit defaults when unset in kit.yaml, and default allow_eval_launch to \"false\"."
  }
}

run "admin_spend_control_vars_accept_explicit_overrides" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-spend.yaml"
  }
  assert {
    condition = (
      length(output.problems) == 0 &&
      output.vars.admin.allow_eval_launch == "true" &&
      output.vars.admin.eval_daily_usd_cap == "50.00" &&
      output.vars.admin.max_launch_usd == "15.00"
    )
    error_message = "bundles/admin spend-control vars should pass through explicit overrides from kit.yaml."
  }
}

run "command_center_group_goes_to_core_and_admin_only" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-cc-platform-admins.yaml"
  }
  assert {
    condition     = output.problems == []
    error_message = "A named workspace group passes: ${join("; ", output.problems)}"
  }
  assert {
    condition = (output.vars.core.command_center_group == "platform-admins" && output.vars.admin.command_center_group == "platform-admins"
    && !contains(keys(output.vars.telemetry), "command_center_group") && !contains(keys(output.vars.evals), "command_center_group"))
    error_message = "The shared key reaches the two bundles that grant it CAN_USE (core's cap-evals, admin's app), and no other."
  }
}

run "without_command_center_group_the_bundles_default_applies" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod.yaml"
  }
  assert {
    condition     = !contains(keys(output.vars.core), "command_center_group") && !contains(keys(output.vars.admin), "command_center_group")
    error_message = "No key, no value: the bundles' own default, admins, applies."
  }
}

run "command_center_group_users_is_refused" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-cc-users.yaml"
  }
  assert {
    condition     = anytrue([for p in output.problems : strcontains(p, "\"users\" is every workspace user")])
    error_message = "users, every workspace user, is refused: ${join("; ", output.problems)}"
  }
}

run "command_center_group_users_with_spaces_or_capitals_is_refused" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-cc-spaced-users.yaml"
  }
  assert {
    condition     = anytrue([for p in output.problems : strcontains(p, "\"users\" is every workspace user")])
    error_message = "\" users \" is users: ${join("; ", output.problems)}"
  }
}

run "command_center_group_users_in_capitals_is_refused" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-cc-upper-users.yaml"
  }
  assert {
    condition     = anytrue([for p in output.problems : strcontains(p, "\"users\" is every workspace user")])
    error_message = "USERS is users: ${join("; ", output.problems)}"
  }
}

run "command_center_group_per_bundle_is_refused" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-cc-per-bundle.yaml"
  }
  assert {
    condition     = anytrue([for p in output.problems : strcontains(p, "bundles.admin.command_center_group: set it once at kit.yaml's top level")])
    error_message = "A per-bundle value would skip the top-level checks: ${join("; ", output.problems)}"
  }
}

run "command_center_group_per_bundle_in_core_is_refused_too" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-cc-per-bundle-core.yaml"
  }
  assert {
    condition     = anytrue([for p in output.problems : strcontains(p, "bundles.core.command_center_group: set it once at kit.yaml's top level")])
    error_message = "Any bundle's own value is refused, core's too: ${join("; ", output.problems)}"
  }
}

run "command_center_group_account_users_is_refused" {
  command = plan
  variables {
    config_file      = "tests/fixtures/config-empty.json"
    kill_switch_file = "tests/fixtures/kill-switch-empty.json"
    environment      = "prod"
    kit_file         = "tests/fixtures/kit-prod-cc-account-users.yaml"
  }
  assert {
    condition     = anytrue([for p in output.problems : strcontains(p, "\"account users\" is every user in the account")])
    error_message = "account users is refused, whatever its case or padding: ${join("; ", output.problems)}"
  }
}
