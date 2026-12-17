# Known answers for kit.yaml (kit.tf and the preconditions in outputs.tf), with mock providers: no workspace, no state.
# In a disposable checkout, copy tests/terraform/workspace to infra/terraform/workspace/tests.
# From infra/terraform/workspace run terraform init -backend=false -lockfile=readonly then terraform test -filter=tests/kit.tftest.hcl.
# Each bad fixture must fail the plan at the kit.yaml checks; the good ones must plan, with today's defaults where a key is left out.
# expect_failures can only name the output that carries every check, so a run passes on any of its preconditions. Each bad fixture's
# messages were read once by hand (2026-11-20): the check a run is named for is among those that fail.

mock_provider "databricks" {}
mock_provider "restful" {}

variables {
  environment      = "dev"
  ci_client_secret = "test-only"
}

run "minimal_file_plans_with_the_old_defaults" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition = alltrue([for name, view in {
      agent_turns     = databricks_sql_table.agent_turns
      agent_mcp_calls = databricks_sql_table.agent_mcp_calls
      } : view.view_definition == templatefile("traces/${name}.sql.tftpl", merge(local.trace_vars, {
        trace_table = "cat.default.unity_gateway_otel_spans"
      }))
    ])
    error_message = "A normal trace table must reach both view templates unchanged, including whitespace."
  }
  assert {
    condition     = strcontains(databricks_sql_table.agent_turns.view_definition, "INTERVAL 30 DAYS")
    error_message = "trace_view_days left out should default to 30, as the variable did."
  }
  assert {
    condition     = strcontains(databricks_sql_table.agent_turns.view_definition, "databricks +auth +token|ug +auth-token")
    error_message = "sensitive_tool_pattern left out should default to the kit's pattern, as the variable did."
  }
  assert {
    condition     = length(databricks_grant.model_service_users) == 3
    error_message = "model_service_users should get EXECUTE on the kit's three org services (no extra_model_services in this file)."
  }
  assert {
    condition     = output.catalog_users == sort(tolist(local.catalog_users)) && length(output.catalog_users) > 0
    error_message = "output catalog_users lists who needs USE_CATALOG, for cap-deploy's add-only grant (Terraform grants none: PR-2a-6)."
  }
  assert {
    condition = length(setintersection(toset(output.catalog_users), toset(compact([local.kit.ci_client_id, local.kit.probe_client_id,
    local.kit.eval_client_id, local.kit.trial_client_id])))) == 0
    error_message = "The kit's SPs have their own catalog grants, so catalog_users leaves them out."
  }
  assert {
    condition     = local.approvers_group == "cap-approvers-${local.kit.workspace_id}-dev" && contains(output.catalog_users, local.approvers_group)
    error_message = "The approvers group is the account group cap-approvers-<workspace_id>-<env> (account group names are account-wide), and needs USE_CATALOG to insert approvals."
  }
  assert {
    condition     = local.reviewers_group == "cap-reviewers-${local.kit.workspace_id}-dev" && contains(output.catalog_users, local.reviewers_group)
    error_message = "The reviewers group is the account group cap-reviewers-<workspace_id>-<env> and needs USE_CATALOG for OBO blind review."
  }
  assert {
    condition = databricks_sql_table.change_approvals.properties == tomap({
      "delta.appendOnly"           = "true", "delta.enableRowTracking" = "true", "delta.autoOptimize.autoCompact" = "false",
      "delta.logRetentionDuration" = "interval 3650 days"
    }) && databricks_grant.change_approvals.principal == local.approvers_group
    error_message = "change_approvals_v1 is created append-only, row-tracked, not auto-compacted and keeping its log 3650 days: approvals.REQUIRED and LOG_RETENTION_DAYS refuse it otherwise, for good. The approvers group is the grant's principal."
  }
  assert {
    condition = (
      databricks_grant.change_approvals_eval.principal == local.kit.eval_client_id &&
      databricks_grant.change_approvals_eval.privileges == toset(["SELECT"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "databricks_sql_table.change_approvals")
        ]
      ])) == toset(["change_approvals", "change_approvals_eval"])
    )
    error_message = "change_approvals_v1 must grant ONLY local.approvers_group (SELECT, MODIFY) and cap-eval read-only SELECT (never MODIFY) for rollback_part verification."
  }
  assert {
    condition = (
      databricks_grant.benchmark_sessions_eval.volume == "${local.kit.catalog}.cap_evals.benchmark_sessions" &&
      databricks_grant.benchmark_sessions_eval.principal == local.kit.eval_client_id &&
      databricks_grant.benchmark_sessions_eval.privileges == toset(["READ_VOLUME", "WRITE_VOLUME"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "benchmark_sessions")
        ]
      ])) == toset(["benchmark_sessions_eval"])
    )
    error_message = "cap_evals.benchmark_sessions must be granted ONLY to cap-eval (READ_VOLUME, WRITE_VOLUME) — zero grants to approvers, cap-admin, cap-trial, eval_readers, reviewers, or transcript_readers."
  }
  assert {
    condition = (
      databricks_grant.upload_inbox_eval.volume == "${local.kit.catalog}.cap_evals.upload_inbox" &&
      databricks_grant.upload_inbox_eval.principal == local.kit.eval_client_id &&
      databricks_grant.upload_inbox_eval.privileges == toset(["READ_VOLUME", "WRITE_VOLUME"]) &&
      databricks_grant.upload_inbox_approvers.volume == "${local.kit.catalog}.cap_evals.upload_inbox" &&
      databricks_grant.upload_inbox_approvers.principal == local.approvers_group &&
      databricks_grant.upload_inbox_approvers.privileges == toset(["READ_VOLUME", "WRITE_VOLUME"]) &&
      databricks_grant.benchmark_examples_approvers.principal == local.approvers_group &&
      databricks_grant.benchmark_examples_approvers.privileges == toset(["SELECT"]) &&
      length(databricks_grant.approvers_evals) == 1 &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "upload_inbox")
        ]
      ])) == toset(["upload_inbox_eval", "upload_inbox_approvers"])
    )
    error_message = "cap_evals.upload_inbox must be granted ONLY to cap-eval (READ_VOLUME, WRITE_VOLUME) and local.approvers_group (READ_VOLUME, WRITE_VOLUME) — zero grants to cap-admin, cap-trial, eval_readers, reviewers, or transcript_readers — and approvers keep USE_SCHEMA on cap_evals and SELECT on benchmark_examples."
  }
  assert {
    condition     = contains(keys(databricks_file.clients), "policies/codex/dev/requirements.toml") && !contains(keys(local.trial_published), "policies/codex/dev/requirements.toml")
    error_message = "Per-environment Codex requirements.toml is published in databricks_file.clients without entering trial_published / change_manifest."
  }
}

run "full_file_plans_with_its_values" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition     = strcontains(databricks_sql_table.agent_turns.view_definition, "INTERVAL 7 DAYS")
    error_message = "trace_view_days from the file should reach the views."
  }
}

run "full_file_with_bundle_values_plans" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition     = local.kit_bundles_src.admin.admin_user == "admin@example.invalid" && length(local.kit_not_string) == 0
    error_message = "A bundles: section of quoted strings is accepted (modules/bundle-vars reads it)."
  }
}

run "bundles_entry_not_a_mapping" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-bundles-not-mapping.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "bundles_value_unquoted_yes_is_a_boolean" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-bundles-unquoted.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "environment_must_be_a_plain_name" {
  command = plan
  variables {
    environment = "../dev"
    kit_file    = "tests/fixtures/good-minimal.yaml"
  }
  expect_failures = [var.environment]
}

run "not_a_mapping" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-not-mapping.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "missing_required_keys" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-missing.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "unknown_key_is_a_typo" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-unknown-key.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "unquoted_yes_is_a_boolean" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-unquoted-bool.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "unquoted_hex_is_a_number" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-unquoted-hex.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "unquoted_leading_zero_is_a_number" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-unquoted-octal.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "unquoted_exponent_is_a_number" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-unquoted-exp.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "unquoted_list_item" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-unquoted-list-item.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "list_key_given_a_string" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-not-list.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "empty_required_string" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-empty.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_table_needs_three_parts" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-table.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_writers_need_a_row_filter" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-writers-no-filter.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# Security: the pattern is pasted into a SQL string literal, so a quote would end the literal.
run "sensitive_pattern_cannot_break_out_of_sql" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-pattern-quote.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "grant_policy_securable_type" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-securable-type.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "grant_policy_unknown_attribute" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-policy-attribute.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "secret_recorders_must_be_obs_readers" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-recorder-not-reader.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_view_days_must_be_a_number" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-view-days.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "byte_order_mark_is_ignored" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-bom.yaml"
  }
  assert {
    condition     = local.kit.catalog == "cat" && length(local.kit_unknown) == 0
    error_message = "A UTF-8 byte order mark before the first key should be ignored."
  }
}

run "missing_file" {
  command = plan
  variables {
    kit_file = "tests/fixtures/does-not-exist.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "kit_file_is_for_tests_only" {
  command = plan
  variables {
    kit_file = "../../../config/dev/kit.yaml"
  }
  expect_failures = [var.kit_file]
}

run "duplicate_key_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-duplicate-key.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# The placeholder for a missing trace_table has three parts, so only the blank check stops a blank one.
run "blank_trace_table" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-blank-trace-table.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "list_key_given_a_mapping" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-list-is-mapping.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# A list here used to decode to no policies at all, with no error.
run "grant_policies_given_a_list" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-policies-list.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "grant_policy_principals_given_a_string" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-principals-string.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_view_days_at_least_one" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-view-days-zero.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# A policy named like a known key, and text that holds `catalog:` lines, aren't duplicates.
run "look_alike_keys_plan" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-look-alike-keys.yaml"
  }
  assert {
    condition     = length(local.kit_duplicate) == 0 && length(databricks_policy_info.grant) == 2
    error_message = "Keys at other levels or inside text should not count as duplicates."
  }
}

run "duplicate_policy_attribute_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-duplicate-policy-attribute.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# A null list item would otherwise reach for_each, which refuses nulls with no file or key in the message.
run "null_list_item" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-null-list-item.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "kit_file_cannot_climb_out_of_fixtures" {
  command = plan
  variables {
    kit_file = "tests/fixtures/../../../../config/dev/kit.yaml"
  }
  expect_failures = [var.kit_file]
}

# Attributes written with no value decode as null; the resource must still get a placeholder, so only the readable checks fail.
run "grant_policy_attributes_without_values" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-policy-null-attributes.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "quoted_key_duplicates_a_bare_one" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-quoted-duplicate-key.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# A mapping on one line in braces could hide a repeated key from the line check.
run "one_line_mapping_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-flow-mapping.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# Only one pair of quotes comes off a key: the policies '"catalog"' and "catalog" are two different keys.
run "quoted_keys_stay_distinct" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-quoted-keys.yaml"
  }
  assert {
    condition     = length(local.kit_duplicate) == 0 && length(databricks_policy_info.grant) == 2
    error_message = "Keys that differ only in their quotes are different keys."
  }
}

# cap-ci's credential: its OAuth secret (CI, the admin's machine) or a bearer token (cap-deploy, its Job's runtime token), exactly one.
run "a_token_instead_of_the_secret_plans" {
  command = plan
  variables {
    kit_file         = "tests/fixtures/good-minimal.yaml"
    ci_client_secret = null
    ci_token         = "test-only-token"
  }
}

run "both_the_secret_and_a_token_are_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
    ci_token = "test-only-token"
  }
  expect_failures = [var.ci_token]
}

run "neither_the_secret_nor_a_token_is_refused" {
  command = plan
  variables {
    kit_file         = "tests/fixtures/good-minimal.yaml"
    ci_client_secret = null
  }
  expect_failures = [var.ci_token]
}

# Values rendered into the views' SQL as cap-ci must be plain names or numbers (kit_sql_patterns): the catalog and the trace table
# unquoted, the workspace ID in a string literal. A trace table that only had two dots used to pass.
run "unavailable_replaces_only_the_three_span_sources" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-trace-unavailable.yaml"
  }
  assert {
    condition = (
      local.trace_vars.trace_table == "(SELECT CAST(NULL AS TIMESTAMP) AS time, CAST(NULL AS STRING) AS trace_id, CAST(NULL AS STRING) AS kind, CAST(NULL AS VARIANT) AS attributes WHERE FALSE)" &&
      length(split("FROM ${local.trace_vars.trace_table}\n", databricks_sql_table.agent_turns.view_definition)) == 2 &&
      length(split("FROM ${local.trace_vars.trace_table} s\n", databricks_sql_table.agent_mcp_calls.view_definition)) == 3
    )
    error_message = "The turn scan and both MCP scans must use a fixed, typed, zero-row relation."
  }
  assert {
    condition = alltrue([for name, view in {
      agent_turns          = databricks_sql_table.agent_turns
      agent_mcp_calls      = databricks_sql_table.agent_mcp_calls
      agent_requests       = databricks_sql_table.agent_requests
      agent_sessions       = databricks_sql_table.agent_sessions
      agent_mcp_call_stats = databricks_sql_table.agent_mcp_call_stats
      agent_session_costs  = databricks_sql_table.agent_session_costs
      } : view.table_type == "VIEW" && view.name == name &&
      replace(view.view_definition, local.trace_vars.trace_table, "cat.default.spans") ==
      templatefile("traces/${name}.sql.tftpl", merge(local.trace_vars, { trace_table = "cat.default.spans" }))
    ])
    error_message = "The view definitions must match normal mode byte for byte apart from the span source."
  }
  assert {
    condition = (
      databricks_grant.agent_turns_readers["reviewers"].privileges == toset(["SELECT"]) &&
      databricks_grant.agent_mcp_calls_readers["reviewers"].privileges == toset(["SELECT"]) &&
      alltrue([for grant in [
        databricks_grant.agent_turns_eval, databricks_grant.agent_mcp_calls_eval,
        databricks_grant.agent_sessions_eval, databricks_grant.agent_mcp_call_stats_eval
      ] : grant.principal == local.kit.eval_client_id && grant.privileges == toset(["SELECT"])])
    )
    error_message = "Transcript readers and cap-eval retain their SELECT grants when the views are empty."
  }
}

run "trace_table_is_still_required" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-table-missing.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "bare_unavailable_is_refused_even_with_a_quoted_value_elsewhere" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-unavailable-bare.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_unavailable_is_case_sensitive" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-unavailable-case.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_unavailable_is_not_trimmed" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-unavailable-space.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_unavailable_with_sql_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-unavailable-sql.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_table_with_sql_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-table-sql.yaml"
  }
  expect_failures = [output.killed_model_services]
}

# A backticked part names a catalog SQL can't take bare (a hyphen), as it could before; the notebook still takes plain names only.
run "trace_table_with_a_backticked_part_plans" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-trace-table-backticked.yaml"
  }
  assert {
    condition     = strcontains(databricks_sql_table.agent_turns.view_definition, "FROM `my-cat`.default.unity_gateway_otel_spans") && length(local.kit_sql_problems) == 0
    error_message = "A backticked trace-table part should plan and reach the view as one name."
  }
}

run "trace_table_with_a_stray_backtick_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-table-stray-backtick.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_table_with_a_hyphen_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-table-hyphen.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_table_of_four_parts_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-trace-table-four-parts.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "catalog_with_sql_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-catalog-sql.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "workspace_id_with_sql_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-workspace-id-sql.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_view_days_at_most_365" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-view-days-too-many.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "trace_view_days_of_365_plans" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-view-days-365.yaml"
  }
  assert {
    condition     = strcontains(databricks_sql_table.agent_turns.view_definition, "INTERVAL 365 DAYS") && length(local.kit_sql_problems) == 0
    error_message = "trace_view_days 365 should plan and reach the views."
  }
}

# ---- In-app kit assistant (M17 Phase 2, PR-7a) ----

run "assistant_resources_plan_with_mandatory_row_filter_and_isolated_grants" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition     = databricks_sql_table.assistant_sessions.schema_name == "cap_assistant" && databricks_sql_table.assistant_sessions.name == "assistant_sessions_v1" && databricks_sql_table.assistant_sessions.properties == tomap({ "delta.enableRowTracking" = "true" }) && !strcontains(databricks_sql_table.assistant_sessions.comment, "TTL")
    error_message = "assistant_sessions_v1 must live in cap_assistant (separate from cap_obs and cap_traces) with row tracking only and no false TTL claim."
  }
  assert {
    condition     = strcontains(restful_operation.assistant_session_owner_filter_fn.body.statement, "CREATE OR REPLACE FUNCTION cat.cap_assistant.assistant_session_owner_only(owner_user STRING) RETURNS BOOLEAN") && strcontains(restful_operation.assistant_session_owner_filter_fn.body.statement, "lower(owner_user) = lower(current_user())") && restful_operation.assistant_session_owner_filter_fn.body.on_wait_timeout == "CONTINUE" && restful_operation.assistant_session_owner_filter_fn.poll.status.success == lower(local.assistant_filter_fn_name)
    error_message = "The mandatory assistant row-filter SQL UDF must enforce lower(owner_user) = lower(current_user()), use on_wait_timeout=CONTINUE, and compare UC poll status in lowercase."
  }
  assert {
    condition     = restful_operation.assistant_session_owner_row_filter.body.statement == "ALTER TABLE cat.cap_assistant.assistant_sessions_v1 SET ROW FILTER cat.cap_assistant.assistant_session_owner_only ON (owner_user)" && restful_operation.assistant_session_owner_row_filter.body.on_wait_timeout == "CONTINUE" && restful_operation.assistant_session_owner_row_filter.poll.status_locator == "body.row_filter.function_name" && restful_operation.assistant_session_owner_row_filter.poll.status.success == lower(local.assistant_filter_fn_name)
    error_message = "The owner-only row filter must always be attached to assistant_sessions_v1, use on_wait_timeout=CONTINUE, and verify via lowercase UC GET."
  }
  assert {
    condition     = length(databricks_grant.gateway_approvers) == 1 && databricks_grant.gateway_approvers[local.approvers_group].privileges == toset(["USE_SCHEMA"]) && length(databricks_grant.model_service_assistant) == 1 && databricks_grant.model_service_assistant[0].model_service == "cat.cap_gateway.cap_assistant" && databricks_grant.model_service_assistant[0].principal == local.approvers_group && databricks_grant.model_service_assistant[0].privileges == toset(["EXECUTE"])
    error_message = "local.approvers_group gets USE_SCHEMA on cap_gateway (when not already in model_service_users) and EXECUTE on cap_gateway.cap_assistant."
  }
  assert {
    condition     = !contains(local.model_services, "cap_assistant") && databricks_grant.assistant_approvers_schema.principal == local.approvers_group && databricks_grant.assistant_sessions_approvers.principal == local.approvers_group && databricks_grant.assistant_sessions_approvers.privileges == toset(["SELECT", "MODIFY"])
    error_message = "cap_assistant must stay outside developer local.model_services and only local.approvers_group gets cap_assistant table access."
  }
  assert {
    condition = databricks_grant.assistant_sessions_approvers.principal == local.approvers_group && toset(flatten([
      for f in fileset(".", "*.tf") : [
        for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
        m[0]
        if strcontains(m[1], "assistant_sessions") || strcontains(m[1], "assistant_sessions_v1") || strcontains(m[1], "assistant_sessions_fqn")
      ]
    ])) == toset(["assistant_sessions_approvers"])
    error_message = "Only databricks_grant.assistant_sessions_approvers may hold grants on assistant_sessions_v1 (never obs_readers or other principals)."
  }
  assert {
    condition = databricks_grant.assistant_approvers_schema.principal == local.approvers_group && toset(flatten([
      for f in fileset(".", "*.tf") : [
        for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
        m[0]
        if strcontains(m[1], "assistant_schema") || strcontains(m[1], "cap_assistant")
      ]
    ])) == toset(["assistant_ci", "assistant_approvers_schema"])
    error_message = "Only assistant_ci and assistant_approvers_schema may hold grants on the cap_assistant schema."
  }
  assert {
    condition = restful_operation.assistant_session_owner_row_filter.path == "/api/2.0/sql/statements" && alltrue(flatten([
      for f in fileset(".", "*.tf") : [
        for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"assistant_sessions_approvers\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
        can(regex("(?s)depends_on\\s*=\\s*\\[[^\\]]*restful_operation\\.assistant_session_owner_row_filter[^\\]]*\\]", m[0]))
      ]
      ])) && length(flatten([
      for f in fileset(".", "*.tf") :
      regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"assistant_sessions_approvers\"\\s*\\{([\\s\\S]*?)^\\}", file(f))
    ])) == 1
    error_message = "databricks_grant.assistant_sessions_approvers must exist once and depend_on restful_operation.assistant_session_owner_row_filter so table grants never precede the mandatory row filter."
  }
}

run "assistant_gateway_grant_skips_overlap_with_model_service_users" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-approvers-overlap.yaml"
  }
  assert {
    condition     = length(databricks_grant.gateway_approvers) == 0 && contains(keys(databricks_grant.gateway_users), local.approvers_group) && length(databricks_grant.model_service_assistant) == 1
    error_message = "When local.approvers_group is also in model_service_users, setsubtract must omit databricks_grant.gateway_approvers to prevent duplicate authoritative grants (#203) while keeping EXECUTE on cap_assistant."
  }
}

run "approvers_read_the_gate_rows_an_approval_links" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition     = length(databricks_grant.harbor_gate_results_approvers) == 1 && databricks_grant.harbor_gate_results_approvers[0].principal == local.approvers_group && databricks_grant.harbor_gate_results_approvers[0].privileges == toset(["SELECT"]) && !contains(keys(databricks_grant.harbor_gate_results_readers), local.approvers_group)
    error_message = "The approvers group gets SELECT on harbor_gate_results (the approve's verdict check) from its own grant when it isn't an eval reader."
  }
  assert {
    condition     = databricks_sql_table.harbor_gate_metric_results.properties["delta.appendOnly"] == "true" && length(databricks_sql_table.harbor_gate_metric_results.column) == 26 && databricks_grant.harbor_gate_metric_results_eval.privileges == toset(["SELECT", "MODIFY"]) && length(databricks_grant.harbor_gate_metric_results_approvers) == 1 && databricks_grant.harbor_gate_metric_results_approvers[0].principal == local.approvers_group && databricks_grant.harbor_gate_metric_results_approvers[0].privileges == toset(["SELECT"]) && !contains(keys(databricks_grant.harbor_gate_metric_results_readers), local.approvers_group)
    error_message = "harbor_gate_metric_results is a 26-column append-only table whose grants mirror harbor_gate_results exactly."
  }
  assert {
    condition     = databricks_sql_table.harbor_task_quarantine.properties["delta.appendOnly"] == "true" && length(databricks_sql_table.harbor_task_quarantine.column) == 11 && databricks_grant.harbor_task_quarantine_eval.privileges == toset(["SELECT", "MODIFY"]) && length(databricks_grant.harbor_task_quarantine_approvers) == 1 && databricks_grant.harbor_task_quarantine_approvers[0].principal == local.approvers_group && databricks_grant.harbor_task_quarantine_approvers[0].privileges == toset(["SELECT"]) && !contains(keys(databricks_grant.harbor_task_quarantine_readers), local.approvers_group)
    error_message = "harbor_task_quarantine is an 11-column append-only table whose grants mirror harbor_gate_results exactly."
  }
}

run "approvers_who_are_eval_readers_get_one_gate_grant" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-approvers-eval-reader.yaml"
  }
  assert {
    condition     = length(databricks_grant.harbor_gate_results_approvers) == 0 && contains(keys(databricks_grant.harbor_gate_results_readers), local.approvers_group) && length(databricks_grant.approvers_evals) == 0
    error_message = "When the approvers group is in eval_readers, its eval_readers grant gives it SELECT, and the approvers' own grant is skipped: two authoritative grants for one principal on one table would fight (#203)."
  }
  assert {
    condition     = length(databricks_grant.harbor_gate_metric_results_approvers) == 0 && contains(keys(databricks_grant.harbor_gate_metric_results_readers), local.approvers_group)
    error_message = "When the approvers group is in eval_readers, harbor_gate_metric_results_approvers is skipped too so two authoritative grants never fight (#203)."
  }
  assert {
    condition     = length(databricks_grant.harbor_task_quarantine_approvers) == 0 && contains(keys(databricks_grant.harbor_task_quarantine_readers), local.approvers_group)
    error_message = "When the approvers group is in eval_readers, harbor_task_quarantine_approvers is skipped too so two authoritative grants never fight (#203)."
  }
}

run "assistant_kill_switch_drops_execute_grant_alone" {
  command = plan
  variables {
    kit_file         = "tests/fixtures/good-minimal.yaml"
    kill_switch_file = "tests/fixtures/kill-switch-assistant.json"
  }
  assert {
    condition     = length(databricks_grant.model_service_assistant) == 0 && output.killed_model_services == ["cap_assistant"] && length(databricks_grant.model_service_users) == 3
    error_message = "Listing cap_assistant in kill-switch.json must drop EXECUTE on cap_assistant while leaving developer org services live."
  }
}

run "judge_service_granted_only_to_cap_eval_and_table_is_append_only" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition     = !contains(local.model_services, "cap_judge") && length(databricks_grant.model_service_judge) == 1 && databricks_grant.model_service_judge[0].model_service == "cat.cap_gateway.cap_judge" && databricks_grant.model_service_judge[0].principal == local.kit.eval_client_id && databricks_grant.model_service_judge[0].privileges == toset(["EXECUTE"])
    error_message = "cap_judge must stay outside developer local.model_services and grant EXECUTE only to cap-eval."
  }
  assert {
    condition = databricks_grant.model_service_judge[0].principal == local.kit.eval_client_id && toset(flatten([
      for f in fileset(".", "*.tf") : [
        for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
        m[0]
        if strcontains(m[1], "judge_service") || strcontains(m[1], "cap_judge")
      ]
    ])) == toset(["model_service_judge"])
    error_message = "Only databricks_grant.model_service_judge may grant on cap_judge."
  }
  assert {
    condition     = databricks_sql_table.judge_scores.schema_name == "cap_evals" && databricks_sql_table.judge_scores.name == "judge_scores" && databricks_sql_table.judge_scores.properties == tomap({ "delta.appendOnly" = "true" }) && contains([for c in databricks_sql_table.judge_scores.column : c.name], "response_model") && databricks_grant.judge_scores_eval.principal == local.kit.eval_client_id && databricks_grant.judge_scores_eval.privileges == toset(["SELECT", "MODIFY"]) && length(databricks_grant.judge_scores_approvers) == 1
    error_message = "cap_evals.judge_scores must be append-only with response_model, SELECT+MODIFY for cap-eval, and SELECT for approvers/eval_readers."
  }
  assert {
    condition     = databricks_sql_table.judge_labels.schema_name == "cap_evals" && databricks_sql_table.judge_labels.name == "judge_labels" && databricks_sql_table.judge_labels.table_type == "VIEW" && strcontains(databricks_sql_table.judge_labels.view_definition, "faithfulness_answers") && databricks_grant.judge_labels_eval.principal == local.kit.eval_client_id && databricks_grant.judge_labels_eval.privileges == toset(["SELECT"]) && length(databricks_grant.judge_labels_approvers) == 1
    error_message = "cap_evals.judge_labels must be a TF-managed VIEW over faithfulness_answers with SELECT for cap-eval and approvers/eval_readers."
  }
}

run "judge_kill_switch_drops_execute_grant_alone" {
  command = plan
  variables {
    kit_file         = "tests/fixtures/good-minimal.yaml"
    kill_switch_file = "tests/fixtures/kill-switch-judge.json"
  }
  assert {
    condition     = length(databricks_grant.model_service_judge) == 0 && output.killed_model_services == ["cap_judge"] && length(databricks_grant.model_service_users) == 3 && length(databricks_grant.model_service_assistant) == 1
    error_message = "Listing cap_judge in kill-switch.json must drop EXECUTE on cap_judge while leaving developer org services and cap_assistant live."
  }
}

run "faithfulness_answers_is_append_only_with_obo_insert_for_reviewers_only" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition = (
      databricks_sql_table.faithfulness_answers.schema_name == "cap_evals" &&
      databricks_sql_table.faithfulness_answers.name == "faithfulness_answers" &&
      databricks_sql_table.faithfulness_answers.properties == tomap({
        "delta.appendOnly"        = "true"
        "delta.enableRowTracking" = "true"
      }) &&
      length(databricks_grant.reviewers_evals) == 1 &&
      databricks_grant.reviewers_evals[0].principal == local.reviewers_group &&
      databricks_grant.reviewers_evals[0].privileges == toset(["USE_SCHEMA"]) &&
      databricks_grant.faithfulness_answers_reviewers.principal == local.reviewers_group &&
      databricks_grant.faithfulness_answers_reviewers.privileges == toset(["SELECT", "MODIFY"]) &&
      databricks_grant.faithfulness_answers_eval.principal == local.kit.eval_client_id &&
      databricks_grant.faithfulness_answers_eval.privileges == toset(["SELECT"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "reviewers_group") && !strcontains(m[1], "setsubtract")
        ]
      ])) == toset(["reviewers_evals", "faithfulness_answers_reviewers"])
    )
    error_message = "cap_evals.faithfulness_answers must be append-only with row tracking, SELECT+MODIFY only for local.reviewers_group, USE_SCHEMA on cap_evals for local.reviewers_group, SELECT-only for cap-eval, and ZERO other TF grants for local.reviewers_group (no harbor_trials, faithfulness_item_meta, or secrets)."
  }
}

run "faithfulness_answers_deduplicates_when_reviewers_in_eval_readers" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-reviewers-eval-reader.yaml"
  }
  assert {
    condition = (
      length(databricks_grant.reviewers_evals) == 0 &&
      databricks_grant.faithfulness_answers_reviewers.principal == local.reviewers_group &&
      databricks_grant.faithfulness_answers_reviewers.privileges == toset(["SELECT", "MODIFY"]) &&
      !contains(keys(databricks_grant.faithfulness_answers_readers), local.reviewers_group)
    )
    error_message = "When reviewers_group is also in eval_readers, reviewers_evals is skipped and faithfulness_answers_readers subtracts it so reviewers_group keeps SELECT+MODIFY without duplicate authoritative grants (#203)."
  }
}

run "kill_switch_file_is_for_tests_only" {
  command = plan
  variables {
    kit_file         = "tests/fixtures/good-minimal.yaml"
    kill_switch_file = "../../../config/dev/kill-switch.json"
  }
  expect_failures = [var.kill_switch_file]
}

# ---- Release L: app_actions_v1, admin_app_skills_*, pilot_model_service_users, beta_skill_users ----

run "app_actions_v1_and_zero_extra_pilot_grants_on_minimal" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition = databricks_sql_table.app_actions.schema_name == "cap_obs" && databricks_sql_table.app_actions.name == "app_actions_v1" && databricks_sql_table.app_actions.properties == tomap({
      "delta.appendOnly"               = "true"
      "delta.enableRowTracking"        = "true"
      "delta.autoOptimize.autoCompact" = "false"
      "delta.logRetentionDuration"     = "interval 3650 days"
    }) && databricks_grant.app_actions.principal == local.approvers_group && databricks_grant.app_actions.privileges == toset(["SELECT", "MODIFY"])
    error_message = "app_actions_v1 must be append-only, row-tracked, not auto-compacted, 3650-day log retention, and granted SELECT+MODIFY to local.approvers_group."
  }
  assert {
    condition = databricks_sql_table.app_actions.name == "app_actions_v1" && alltrue(flatten([
      for m in regexall("(?m)^resource\\s+\"databricks_sql_table\"\\s+\"app_actions\"\\s*\\{([\\s\\S]*?)^\\}", file("command_center.tf")) : [
        can(regex("(?s)prevent_destroy\\s*=\\s*true", m[0])),
        can(regex("(?s)ignore_changes\\s*=\\s*all", m[0])),
      ]
    ])) && length(regexall("(?m)^resource\\s+\"databricks_sql_table\"\\s+\"app_actions\"\\s*\\{", file("command_center.tf"))) == 1
    error_message = "databricks_sql_table.app_actions must have prevent_destroy = true and ignore_changes = all."
  }
  assert {
    condition     = length(local.pilot_principals) == 0 && length(databricks_grant.gateway_users) == 1 && length(databricks_grant.skill_readers) == 4 && length(databricks_grant.model_service_users) == 3
    error_message = "Minimal kit.yaml without pilot_model_service_users or beta_skill_users must produce zero extra pilot grants."
  }
}

run "admin_app_discovers_only_image_metadata" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      length(databricks_grant.admin_app_images) == 1 &&
      databricks_grant.admin_app_images[0].schema == "cat.cap_images" &&
      databricks_grant.admin_app_images[0].principal == local.admin_app_sp &&
      databricks_grant.admin_app_images[0].privileges == toset(["USE_SCHEMA", "READ_METADATA"])
    )
    error_message = "The app may discover kit image metadata only."
  }
}

run "admin_app_skills_grants_stay_read_only_and_never_touch_cap_obs" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      length(databricks_grant.admin_app_skills_beta) == 1 &&
      databricks_grant.admin_app_skills_beta[0].schema == "cat.cap_skills_beta" &&
      databricks_grant.admin_app_skills_beta[0].privileges == toset(["USE_SCHEMA", "READ_METADATA"]) &&
      length(databricks_grant.admin_app_skills_stable) == 1 &&
      databricks_grant.admin_app_skills_stable[0].schema == "cat.cap_skills_stable" &&
      databricks_grant.admin_app_skills_stable[0].privileges == toset(["USE_SCHEMA", "READ_METADATA"])
    )
    error_message = "admin_app_skills_beta and admin_app_skills_stable must grant only USE_SCHEMA and READ_METADATA (never READ_VOLUME/WRITE_VOLUME/MODIFY)."
  }
  assert {
    condition = local.admin_app_sp != null && length(flatten([
      for f in fileset(".", "*.tf") : [
        for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
        m[0]
        if strcontains(m[1], "admin_app_sp") && (strcontains(m[1], "cap_obs") || strcontains(m[1], "app_actions") || strcontains(m[1], "change_approvals"))
      ]
    ])) == 0
    error_message = "admin_app_sp must have ZERO grants on cap_obs or app_actions/change_approvals."
  }
}

run "pilot_model_service_users_and_beta_skill_users_grant_cleanly" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-and-beta.yaml"
    coding_agent_config_file = "tests/fixtures/coding-agent-config-no-pilot.json"
  }
  assert {
    condition = (
      contains(keys(databricks_grant.model_service_users), "pilot-codex@example.com|coding_codex") &&
      !contains(keys(databricks_grant.model_service_users), "pilot-codex@example.com|coding_default") &&
      !contains(keys(databricks_grant.model_service_users), "pilot-codex@example.com|coding_fast") &&
      contains(keys(databricks_grant.gateway_users), "pilot-codex@example.com") &&
      contains(output.catalog_users, "pilot-codex@example.com") &&
      contains(output.catalog_users, "pilot-beta@example.com")
    )
    error_message = "pilot_model_service_users must grant EXECUTE only on the named service, USE_SCHEMA on cap_gateway, and include pilot principals + beta_skill_users in catalog_users."
  }
  assert {
    condition = (
      contains(keys(databricks_grant.skill_readers), "pilot-beta@example.com|cap_skills_beta") &&
      contains(keys(databricks_grant.skill_readers), "${local.kit.probe_client_id}|cap_skills_beta") &&
      !contains(keys(databricks_grant.skill_readers), "developers|cap_skills_beta") &&
      contains(keys(databricks_grant.skill_readers), "developers|cap_skills_stable") &&
      !contains(keys(databricks_grant.skill_readers), "pilot-beta@example.com|cap_skills_stable")
    )
    error_message = "When beta_skill_users is non-empty, cap_skills_beta goes only to beta_skill_users + probe while cap_skills_stable stays model_service_users + probe."
  }
}

run "pilot_model_service_users_respects_kill_switch" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-and-beta.yaml"
    kill_switch_file         = "tests/fixtures/kill-switch-codex.json"
    coding_agent_config_file = "tests/fixtures/coding-agent-config-no-pilot.json"
  }
  assert {
    condition     = !contains(keys(databricks_grant.model_service_users), "pilot-codex@example.com|coding_codex")
    error_message = "Killing coding_codex must drop pilot_model_service_users EXECUTE grants on coding_codex."
  }
}

run "pilot_unknown_service_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-pilot-unknown-service.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "pilot_not_list_is_refused" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/bad-pilot-not-list.yaml"
    coding_agent_config_file = "tests/fixtures/coding-agent-config-no-pilot.json"
  }
  expect_failures = [output.killed_model_services]
}

run "beta_skills_not_list_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-beta-skills-not-list.yaml"
  }
  expect_failures = [output.killed_model_services]
}

run "pilot_model_service_users_restricts_service_to_pilot_principals_only" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-exclusive.yaml"
    coding_agent_config_file = "tests/fixtures/coding-agent-config-no-pilot.json"
  }
  assert {
    condition = (
      contains(keys(databricks_grant.model_service_users), "pilot-opus@example.com|coding_opus") &&
      !contains(keys(databricks_grant.model_service_users), "developers|coding_opus") &&
      contains(keys(databricks_grant.model_service_users), "developers|coding_default") &&
      contains(keys(databricks_grant.model_service_users), "developers|coding_fast") &&
      contains(keys(databricks_grant.model_service_users), "developers|coding_codex") &&
      !contains(keys(databricks_grant.model_service_users), "pilot-opus@example.com|coding_default")
    )
    error_message = "A pilot-keyed service must grant EXECUTE ONLY to its pilot_model_service_users principals (never to model_service_users unless explicitly listed)."
  }
}

run "pilot_developer_owned_service_is_refused" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/bad-pilot-developer-owned.yaml"
    coding_agent_config_file = "tests/fixtures/coding-agent-config-no-pilot.json"
  }
  expect_failures = [output.killed_model_services]
}

run "admin_app_sp_in_skill_readers_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-admin-app-sp-skill-reader.yaml"
  }
  override_data {
    target = data.databricks_app.admin[0]
    values = {
      app = {
        service_principal_client_id = "admin-app-sp-id"
      }
    }
  }
  expect_failures = [output.killed_model_services]
}

run "admin_app_sp_in_pilot_model_service_users_is_refused" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/bad-admin-app-sp-pilot-user.yaml"
    coding_agent_config_file = "tests/fixtures/coding-agent-config-no-pilot.json"
  }
  override_data {
    target = data.databricks_app.admin[0]
    values = {
      app = {
        service_principal_client_id = "admin-app-sp-id"
      }
    }
  }
  expect_failures = [output.killed_model_services]
}

run "admin_app_sp_in_model_service_users_with_beta_skill_users_set_is_refused" {
  command = plan
  variables {
    kit_file = "tests/fixtures/bad-admin-app-sp-model-user-with-beta.yaml"
  }
  override_data {
    target = data.databricks_app.admin[0]
    values = {
      app = {
        service_principal_client_id = "admin-app-sp-id"
      }
    }
  }
  expect_failures = [output.killed_model_services]
}

run "coding_agent_config_file_is_for_tests_only" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-minimal.yaml"
    coding_agent_config_file = "../../../config/dev/coding-agent-config.json"
  }
  expect_failures = [var.coding_agent_config_file]
}

run "coding_agent_config_file_cannot_climb_out_of_fixtures" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-minimal.yaml"
    coding_agent_config_file = "tests/fixtures/../../../../config/dev/coding-agent-config.json"
  }
  expect_failures = [var.coding_agent_config_file]
}

run "piloted_service_omitted_from_coding_agent_config_plans" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-exclusive.yaml"
    coding_agent_config_file = "tests/fixtures/coding-agent-config-no-pilot.json"
  }
  assert {
    condition     = length(local.piloted_in_coding_agent_config) == 0 && restful_resource.coding_agent_config.body.default_agent == "CODING_AGENT_CLAUDE_CODE"
    error_message = "A piloted model service omitted from coding-agent-config.json must plan cleanly using the shared local.coding_agent_config."
  }
}

run "piloted_service_in_coding_agent_config_model_services_is_refused" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-exclusive.yaml"
    coding_agent_config_file = "tests/fixtures/bad-coding-agent-config-pilot-model-services.json"
  }
  expect_failures = [output.killed_model_services]
}

run "piloted_service_in_coding_agent_config_default_models_is_refused" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-exclusive.yaml"
    coding_agent_config_file = "tests/fixtures/bad-coding-agent-config-pilot-default-models.json"
  }
  expect_failures = [output.killed_model_services]
}

run "piloted_service_in_coding_agent_config_smart_defaults_is_refused" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-exclusive.yaml"
    coding_agent_config_file = "tests/fixtures/bad-coding-agent-config-pilot-smart-defaults.json"
  }
  expect_failures = [output.killed_model_services]
}

run "piloted_service_with_1m_suffix_in_coding_agent_config_is_refused" {
  command = plan
  variables {
    kit_file                 = "tests/fixtures/good-pilot-exclusive.yaml"
    coding_agent_config_file = "tests/fixtures/bad-coding-agent-config-pilot-1m.json"
  }
  expect_failures = [output.killed_model_services]
}

run "benchmark_runners_group_holds_only_admin_app_sp" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      length(databricks_group_member.admin_app_benchmark_runner) == 1 &&
      databricks_group_member.admin_app_benchmark_runner[0].member_id == data.databricks_service_principal.admin_app[0].id &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_group_member\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "benchmark_runners")
        ]
      ])) == toset(["admin_app_benchmark_runner"])
    )
    error_message = "cap-benchmark-runners-<env> must hold ONLY admin_app_sp (admin_app_benchmark_runner) because eval Jobs trust callers in that group."
  }
}

run "benchmark_runners_group_is_empty_without_admin_app" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition     = length(databricks_group_member.admin_app_benchmark_runner) == 0
    error_message = "When admin_app_name is unset, cap-benchmark-runners-<env> must have zero members."
  }
}

run "faithfulness_item_meta_is_append_only_for_cap_eval_and_admin_app_sp_only" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      databricks_sql_table.faithfulness_item_meta.schema_name == "cap_evals" &&
      databricks_sql_table.faithfulness_item_meta.name == "faithfulness_item_meta" &&
      databricks_sql_table.faithfulness_item_meta.properties == tomap({ "delta.appendOnly" = "true" }) &&
      databricks_grant.faithfulness_item_meta_eval.principal == local.kit.eval_client_id &&
      databricks_grant.faithfulness_item_meta_eval.privileges == toset(["SELECT", "MODIFY"]) &&
      length(databricks_grant.admin_app_evals) == 1 &&
      databricks_grant.admin_app_evals[0].principal == local.admin_app_sp &&
      databricks_grant.admin_app_evals[0].privileges == toset(["USE_SCHEMA"]) &&
      length(databricks_grant.faithfulness_item_meta_admin_app) == 1 &&
      databricks_grant.faithfulness_item_meta_admin_app[0].principal == local.admin_app_sp &&
      databricks_grant.faithfulness_item_meta_admin_app[0].privileges == toset(["SELECT"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "faithfulness_item_meta")
        ]
      ])) == toset(["faithfulness_item_meta_eval", "faithfulness_item_meta_admin_app"])
    )
    error_message = "cap_evals.faithfulness_item_meta must be append-only and granted ONLY to cap-eval (SELECT, MODIFY) and admin_app_sp (SELECT) — never to reviewers, eval_readers, or approvers."
  }
}

run "faithfulness_item_meta_has_no_admin_app_grant_without_admin_app" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-minimal.yaml"
  }
  assert {
    condition     = length(databricks_grant.admin_app_evals) == 0 && length(databricks_grant.faithfulness_item_meta_admin_app) == 0 && length(databricks_grant.faithfulness_meta_admin_app) == 0
    error_message = "When admin_app_name is unset, no admin_app_sp grant may be planned on cap_evals, faithfulness_item_meta, or faithfulness_meta."
  }
}

run "faithfulness_meta_volume_grants_are_strictly_scoped" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      databricks_grant.faithfulness_meta_eval.volume == "${local.kit.catalog}.cap_evals.faithfulness_meta" &&
      databricks_grant.faithfulness_meta_eval.principal == local.kit.eval_client_id &&
      databricks_grant.faithfulness_meta_eval.privileges == toset(["READ_VOLUME", "WRITE_VOLUME"]) &&
      length(databricks_grant.faithfulness_meta_admin_app) == 1 &&
      databricks_grant.faithfulness_meta_admin_app[0].volume == "${local.kit.catalog}.cap_evals.faithfulness_meta" &&
      databricks_grant.faithfulness_meta_admin_app[0].principal == local.admin_app_sp &&
      databricks_grant.faithfulness_meta_admin_app[0].privileges == toset(["READ_VOLUME"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "faithfulness_meta")
        ]
      ])) == toset(["faithfulness_meta_eval", "faithfulness_meta_admin_app"])
    )
    error_message = "cap_evals.faithfulness_meta must be granted ONLY to cap-eval (READ_VOLUME, WRITE_VOLUME) and admin_app_sp (READ_VOLUME only) — zero grants to cap-trial, eval_readers, approvers, reviewers, command_center, or transcript_readers."
  }
}

run "mcp_replay_views_and_cassettes_volume_grants_are_strictly_scoped" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      databricks_sql_table.agent_mcp_calls.schema_name == "cap_traces" &&
      databricks_sql_table.agent_mcp_calls.name == "agent_mcp_calls" &&
      databricks_sql_table.agent_mcp_calls.table_type == "VIEW" &&
      strcontains(databricks_sql_table.agent_mcp_calls.view_definition, "databricks.request_tags.session_id") &&
      strcontains(databricks_sql_table.agent_mcp_calls.view_definition, "fallback_args_bracket") &&
      strcontains(databricks_sql_table.agent_mcp_calls.view_definition, "cap_obs.gateway_requests") &&
      databricks_sql_table.agent_mcp_call_stats.schema_name == "cap_obs" &&
      databricks_sql_table.agent_mcp_call_stats.name == "agent_mcp_call_stats" &&
      databricks_sql_table.agent_mcp_call_stats.table_type == "VIEW" &&
      strcontains(databricks_sql_table.agent_mcp_call_stats.view_definition, "cap_traces.agent_mcp_calls") &&
      !strcontains(databricks_sql_table.agent_mcp_call_stats.view_definition, "tool_arguments") &&
      !strcontains(databricks_sql_table.agent_mcp_call_stats.view_definition, "tool_result,") &&
      databricks_grant.agent_mcp_calls_eval.principal == local.kit.eval_client_id &&
      databricks_grant.agent_mcp_calls_eval.privileges == toset(["SELECT"]) &&
      databricks_grant.agent_mcp_call_stats_eval.principal == local.kit.eval_client_id &&
      databricks_grant.agent_mcp_call_stats_eval.privileges == toset(["SELECT"]) &&
      databricks_grant.mcp_cassettes_eval.volume == "${local.kit.catalog}.cap_evals.mcp_cassettes" &&
      databricks_grant.mcp_cassettes_eval.principal == local.kit.eval_client_id &&
      databricks_grant.mcp_cassettes_eval.privileges == toset(["READ_VOLUME", "WRITE_VOLUME"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "mcp_cassettes")
        ]
      ])) == toset(["mcp_cassettes_eval"])
    )
    error_message = "agent_mcp_calls (cap_traces) and agent_mcp_call_stats (cap_obs, text-free) must be planned with matching trust boundaries, and cap_evals.mcp_cassettes must be granted ONLY to cap-eval (READ_VOLUME, WRITE_VOLUME) — zero grants to cap-trial, eval_readers, approvers, reviewers, or transcript_readers."
  }
}

run "usage_rollup_tables_plan_in_cap_obs_without_extra_grants" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      databricks_sql_table.service_usage_7d_rollup.schema_name == "cap_obs" &&
      databricks_sql_table.service_usage_7d_rollup.name == "service_usage_7d_rollup" &&
      databricks_sql_table.service_usage_7d_rollup.table_type == "MANAGED" &&
      databricks_sql_table.service_usage_7d_rollup.data_source_format == "DELTA" &&
      length(databricks_sql_table.service_usage_7d_rollup.column) == 12 &&
      anytrue([for c in databricks_sql_table.service_usage_7d_rollup.column : c.name == "refreshed_at" && c.type == "timestamp" && c.nullable == false]) &&
      databricks_sql_table.service_usage_daily_7d_rollup.schema_name == "cap_obs" &&
      databricks_sql_table.service_usage_daily_7d_rollup.name == "service_usage_daily_7d_rollup" &&
      databricks_sql_table.service_usage_daily_7d_rollup.table_type == "MANAGED" &&
      databricks_sql_table.service_usage_daily_7d_rollup.data_source_format == "DELTA" &&
      length(databricks_sql_table.service_usage_daily_7d_rollup.column) == 10 &&
      anytrue([for c in databricks_sql_table.service_usage_daily_7d_rollup.column : c.name == "refreshed_at" && c.type == "timestamp" && c.nullable == false]) &&
      length(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "service_usage_7d_rollup") || strcontains(m[1], "service_usage_daily_7d_rollup")
        ]
      ])) == 0
    )
    error_message = "Both usage rollup tables must be MANAGED DELTA tables in cap_obs (12 and 10 columns, non-null timestamp refreshed_at) with zero extra databricks_grant resources (obs_readers already holds schema-wide SELECT on cap_obs)."
  }
}

run "studio_phase0_tables_view_and_study_config_grants_are_strictly_scoped" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      databricks_sql_table.study_specs_v1.schema_name == "cap_evals" &&
      databricks_sql_table.study_specs_v1.name == "study_specs_v1" &&
      databricks_sql_table.study_specs_v1.table_type == "MANAGED" &&
      databricks_sql_table.study_specs_v1.data_source_format == "DELTA" &&
      databricks_sql_table.study_specs_v1.properties == tomap({
        "delta.appendOnly"        = "true"
        "delta.enableRowTracking" = "true"
      }) &&
      length(databricks_sql_table.study_specs_v1.column) == 20 &&
      !anytrue([for c in databricks_sql_table.study_specs_v1.column : c.name == "updated_at"]) &&
      length(regexall("(?m)^resource\\s+\"databricks_sql_table\"\\s+\"study_specs_v1\"\\s*\\{[\\s\\S]*?prevent_destroy\\s*=\\s*true[\\s\\S]*?^\\}", file("eval_results.tf"))) == 1 &&
      databricks_grant.study_specs_v1_approvers.principal == local.approvers_group &&
      databricks_grant.study_specs_v1_approvers.privileges == toset(["SELECT", "MODIFY"]) &&
      databricks_grant.study_specs_v1_eval.principal == local.kit.eval_client_id &&
      databricks_grant.study_specs_v1_eval.privileges == toset(["SELECT"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "study_specs_v1")
        ]
      ])) == toset(["study_specs_v1_approvers", "study_specs_v1_eval"])
    )
    error_message = "cap_evals.study_specs_v1 must be a 20-column append-only, row-tracked MANAGED DELTA table with zero updated_at column and grants ONLY to local.approvers_group (SELECT, MODIFY) and cap-eval (SELECT) — zero grants to eval_readers, reviewers, cap-trial, or admin_app_sp."
  }
  assert {
    condition = (
      databricks_sql_table.study_specs_locked_v1.schema_name == "cap_evals" &&
      databricks_sql_table.study_specs_locked_v1.name == "study_specs_locked_v1" &&
      databricks_sql_table.study_specs_locked_v1.table_type == "VIEW" &&
      !strcontains(databricks_sql_table.study_specs_locked_v1.view_definition, "SELECT *") &&
      strcontains(databricks_sql_table.study_specs_locked_v1.view_definition, "WHERE status != 'draft'") &&
      strcontains(databricks_sql_table.study_specs_locked_v1.view_definition, "value_card_digest") &&
      strcontains(databricks_sql_table.study_specs_locked_v1.view_definition, "study_lock_digest") &&
      !strcontains(databricks_sql_table.study_specs_locked_v1.view_definition, "updated_at") &&
      databricks_grant.study_specs_locked_v1_approvers.principal == local.approvers_group &&
      databricks_grant.study_specs_locked_v1_approvers.privileges == toset(["SELECT"]) &&
      keys(databricks_grant.study_specs_locked_v1_readers) == ["admin@example.com"] &&
      databricks_grant.study_specs_locked_v1_readers["admin@example.com"].privileges == toset(["SELECT"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "study_specs_locked_v1")
        ]
      ])) == toset(["study_specs_locked_v1_approvers", "study_specs_locked_v1_readers"])
    )
    error_message = "cap_evals.study_specs_locked_v1 must be an explicit 20-column VIEW filtering WHERE status != 'draft' (no SELECT *, no updated_at), granted ONLY to local.approvers_group (SELECT) and setsubtract(eval_readers, [approvers_group]) (SELECT) — zero grants to reviewers, cap-trial, or admin_app_sp."
  }
  assert {
    condition = (
      databricks_sql_table.study_calibration_v1.schema_name == "cap_evals" &&
      databricks_sql_table.study_calibration_v1.name == "study_calibration_v1" &&
      databricks_sql_table.study_calibration_v1.table_type == "MANAGED" &&
      databricks_sql_table.study_calibration_v1.data_source_format == "DELTA" &&
      databricks_sql_table.study_calibration_v1.properties == tomap({
        "delta.appendOnly"        = "true"
        "delta.enableRowTracking" = "true"
      }) &&
      length(databricks_sql_table.study_calibration_v1.column) == 16 &&
      !anytrue([for c in databricks_sql_table.study_calibration_v1.column : c.name == "updated_at"]) &&
      length(regexall("(?m)^resource\\s+\"databricks_sql_table\"\\s+\"study_calibration_v1\"\\s*\\{[\\s\\S]*?prevent_destroy\\s*=\\s*true[\\s\\S]*?^\\}", file("eval_results.tf"))) == 1 &&
      databricks_grant.study_calibration_v1_eval.principal == local.kit.eval_client_id &&
      databricks_grant.study_calibration_v1_eval.privileges == toset(["SELECT", "MODIFY"]) &&
      databricks_grant.study_calibration_v1_approvers.principal == local.approvers_group &&
      databricks_grant.study_calibration_v1_approvers.privileges == toset(["SELECT"]) &&
      keys(databricks_grant.study_calibration_v1_readers) == ["admin@example.com"] &&
      databricks_grant.study_calibration_v1_readers["admin@example.com"].privileges == toset(["SELECT"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "study_calibration_v1")
        ]
      ])) == toset(["study_calibration_v1_eval", "study_calibration_v1_approvers", "study_calibration_v1_readers"])
    )
    error_message = "cap_evals.study_calibration_v1 must be a 16-column append-only, row-tracked MANAGED DELTA table with zero updated_at column and grants ONLY to cap-eval (SELECT, MODIFY), local.approvers_group (SELECT), and setsubtract(eval_readers, [approvers_group]) (SELECT) — zero grants to reviewers, cap-trial, or admin_app_sp."
  }
  assert {
    condition = (
      databricks_grant.study_config_approvers.volume == "${local.kit.catalog}.cap_evals.study_config" &&
      databricks_grant.study_config_approvers.principal == local.approvers_group &&
      databricks_grant.study_config_approvers.privileges == toset(["READ_VOLUME", "WRITE_VOLUME"]) &&
      databricks_grant.study_config_eval.volume == "${local.kit.catalog}.cap_evals.study_config" &&
      databricks_grant.study_config_eval.principal == local.kit.eval_client_id &&
      databricks_grant.study_config_eval.privileges == toset(["READ_VOLUME"]) &&
      toset(flatten([
        for f in fileset(".", "*.tf") : [
          for m in regexall("(?m)^resource\\s+\"databricks_grant\"\\s+\"([^\"]+)\"\\s*\\{([\\s\\S]*?)^\\}", file(f)) :
          m[0]
          if strcontains(m[1], "study_config")
        ]
      ])) == toset(["study_config_approvers", "study_config_eval"])
    )
    error_message = "cap_evals.study_config must be granted ONLY to local.approvers_group (READ_VOLUME, WRITE_VOLUME) and cap-eval (READ_VOLUME) — zero grants to eval_readers, reviewers, cap-trial, or admin_app_sp."
  }
}

run "studio_phase0_setsubtract_prevents_duplicate_approver_grants" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-approvers-eval-reader.yaml"
  }
  assert {
    condition = (
      databricks_grant.study_specs_locked_v1_approvers.principal == local.approvers_group &&
      !contains(keys(databricks_grant.study_specs_locked_v1_readers), local.approvers_group) &&
      databricks_grant.study_calibration_v1_approvers.principal == local.approvers_group &&
      !contains(keys(databricks_grant.study_calibration_v1_readers), local.approvers_group)
    )
    error_message = "When local.approvers_group is also in eval_readers, setsubtract(eval_readers, [approvers_group]) must omit approvers_group from study_specs_locked_v1_readers and study_calibration_v1_readers so two authoritative grants never fight (#203)."
  }
}

run "harbor_trial_usage_joins_tag_first_with_session_fallback" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      databricks_sql_table.harbor_trial_usage.schema_name == "cap_evals" &&
      databricks_sql_table.harbor_trial_usage.name == "harbor_trial_usage" &&
      databricks_sql_table.harbor_trial_usage.table_type == "VIEW" &&
      strcontains(databricks_sql_table.harbor_trial_usage.view_definition, "r.request_tags['cap.run_id'] = t.run_id") &&
      strcontains(databricks_sql_table.harbor_trial_usage.view_definition, "r.request_tags['cap.trial_id'] = t.trial_name") &&
      strcontains(databricks_sql_table.harbor_trial_usage.view_definition, "fallback_requests") &&
      strcontains(databricks_sql_table.harbor_trial_usage.view_definition, "r.client_session_id = s.session_id")
    )
    error_message = "cap_evals.harbor_trial_usage must remain a VIEW joining unambiguously on (cap.run_id, cap.trial_id) first with client_session_id fallback for legacy untagged trials."
  }
}

run "harbor_live_trial_usage_narrow_eval_only_view" {
  command = plan
  variables {
    kit_file = "tests/fixtures/good-full.yaml"
  }
  assert {
    condition = (
      databricks_sql_table.harbor_live_trial_usage.schema_name == "cap_evals" &&
      databricks_sql_table.harbor_live_trial_usage.name == "harbor_live_trial_usage" &&
      databricks_sql_table.harbor_live_trial_usage.table_type == "VIEW" &&
      strcontains(databricks_sql_table.harbor_live_trial_usage.view_definition, "r.request_tags['cap.run_id']") &&
      strcontains(databricks_sql_table.harbor_live_trial_usage.view_definition, "r.request_tags['cap.trial_id']") &&
      strcontains(databricks_sql_table.harbor_live_trial_usage.view_definition, "r.service_type = 'MODEL_SERVICE'") &&
      toset(databricks_grant.harbor_live_trial_usage_eval.privileges) == toset(["SELECT"]) &&
      databricks_grant.harbor_live_trial_usage_eval.principal == data.databricks_service_principal.eval.application_id
    )
    error_message = "cap_evals.harbor_live_trial_usage must be a narrow cap-eval-only VIEW keyed on (cap.run_id, cap.trial_id) for zero-mid-run-write fallback early stop."
  }
}
