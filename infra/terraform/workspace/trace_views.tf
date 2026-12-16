# ---- Trace views (unified trace table) ---------------------------------------------------
# When configured, the gateway logs requests to the workspace's unified trace table, prompts and replies included. These views
# keep the coding-agent requests (joined to their usage rows for the session ID and harness, which the spans don't carry) and turn
# each one into its new turn: the prompt or tool results it sends and the tool calls or reply it gets back. agent_turns holds the
# text, so it lives in cap_traces with its own readers; agent_requests and agent_sessions keep only names, hashes and flags, so the
# cap_obs readers (dashboards, alerts) get them. docs/evidence/m13-trace-table-evals.md

locals {
  # No UG destination: keep both views' projections and grants, but give every span scan
  # a typed, empty input. This constant never reads a table or changes gateway tracing.
  empty_trace_spans = "(SELECT CAST(NULL AS TIMESTAMP) AS time, CAST(NULL AS STRING) AS trace_id, CAST(NULL AS STRING) AS kind, CAST(NULL AS VARIANT) AS attributes WHERE FALSE)"
  trace_vars = {
    catalog     = local.kit.catalog
    trace_table = local.kit_trace_unavailable ? local.empty_trace_spans : local.kit.trace_table
    days        = local.kit.trace_view_days
    # The gateway cuts an attribute at 3 MiB; a request that long no longer parses.
    truncated_at = 3140000
    text_limit   = 4000
    # The OpenTelemetry GenAI message format the gateway writes (gen_ai.input.messages, gen_ai.output.messages).
    messages_schema   = "ARRAY<STRUCT<role: STRING, parts: ARRAY<STRUCT<type: STRING, id: STRING, name: STRING, content: STRING, arguments: STRING, response: STRING>>>>"
    sensitive_pattern = local.kit.sensitive_tool_pattern
    # Claude Code: <tool_use_error> and Bash's "Exit code N"; Codex: "Process exited with code N" (measured 2026-11-10).
    error_pattern = "<tool_use_error>|^Exit code [1-9]|Process exited with code [1-9]"
    # A call to a tool the harness doesn't have (Arena's tool hallucination): Claude Code 2.1.312 "<tool_use_error>Error: No such tool available:
    # <name>", Codex 0.166.0 "unsupported call: <name>" (openai/codex rust-v0.166.0, commit 6ff1e1c, codex-rs/core/src/tools/registry.rs:
    # 1098-1099). Anchored: the text also appears inside files and logs an agent reads. The same messages as the eval trials'
    # tool_hallucinations (evals/harbor/cap_harbor/results.py).
    unknown_tool_pattern = "^<tool_use_error>Error: No such tool available:|^unsupported (custom tool )?call:"
    # Claude Code's permission refusals. Codex's weren't seen: its eval trials run in bypass mode (gap 47).
    denied_pattern = "(?i)permission to use .* has been denied|haven.t granted it yet|doesn.t want to proceed"
    # Polling tools repeat identical calls by design, so they don't count toward a loop.
    loop_exempt_pattern = "(?i)^(write_stdin|.*poll.*)$"
    # Eval trials never ran one non-polling call more than twice in a row (2026-11-10).
    repeat_threshold = 4
  }
}

# CI creates and owns the views; on a schema the developer created (the kit's dev workspace), owning the catalog isn't enough.
resource "databricks_grant" "traces_ci" {
  schema     = "${local.kit.catalog}.cap_traces"
  principal  = data.databricks_service_principal.ci.application_id
  privileges = ["USE_SCHEMA", "CREATE_TABLE"]
}

resource "databricks_sql_table" "agent_turns" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_traces"
  name            = "agent_turns"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "One row per coding-agent request in the unified trace table (last trace_view_days days): its session, harness and outcome, the new prompt or tool results it sent and the tool calls or reply it got, each cut to 4,000 characters. Holds prompts and replies."
  view_definition = templatefile("${path.module}/traces/agent_turns.sql.tftpl", local.trace_vars)
  depends_on      = [databricks_grant.traces_ci, databricks_sql_table.gateway_requests]
}

# Note: the primary gateway-span join is unproven live where unity_gateway_otel_spans does not yet emit MCP tool-call
# attributes (gen_ai.tool.name, databricks.uc_service_type='mcp_service', etc.); in that case calls fall through to
# echo_only/echo. Workspace isolation is enforced via cap_obs.gateway_requests (WHERE workspace_id = '<workspace_id>').
resource "databricks_sql_table" "agent_mcp_calls" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_traces"
  name            = "agent_mcp_calls"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "One row per coding-agent MCP tool call (last trace_view_days days), joined to Unity Gateway execute_tool spans via databricks.request_tags.session_id (primary) or requester+tool+args+bracket+4k-echo (fallback), with untruncated echo-only tier for local/external servers. Holds arguments and tool results; same trust boundary as agent_turns."
  view_definition = templatefile("${path.module}/traces/agent_mcp_calls.sql.tftpl", local.trace_vars)
  depends_on      = [databricks_grant.traces_ci, databricks_sql_table.gateway_requests]
}

resource "databricks_sql_table" "agent_mcp_call_stats" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_obs"
  name            = "agent_mcp_call_stats"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "Text-free aggregate counts of coding-agent MCP tool calls by match_status, response_source, join_strategy, server and tool (no prompts, arguments or results). Readable by obs_readers and cap-eval."
  view_definition = templatefile("${path.module}/traces/agent_mcp_call_stats.sql.tftpl", local.trace_vars)
  depends_on      = [databricks_grant.obs_ci, databricks_sql_table.agent_mcp_calls]
}

resource "databricks_sql_table" "agent_requests" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_obs"
  name            = "agent_requests"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "agent_turns without the text: per request, the tool calls (name, argument hash, skill, MCP, credential flag) and tool results (error, denied flags)."
  view_definition = templatefile("${path.module}/traces/agent_requests.sql.tftpl", local.trace_vars)
  depends_on      = [databricks_grant.obs_ci, databricks_sql_table.agent_turns]
}

resource "databricks_sql_table" "agent_sessions" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_obs"
  name            = "agent_sessions"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "One row per coding-agent session (client_session_id): requests, model errors, tokens, tools, MCP calls, skills used, tool errors and denials, credential touches, and the loop signal (the same non-polling call 4 or more times in a row). Developers and kit service principals alike: filter on requester_type."
  view_definition = templatefile("${path.module}/traces/agent_sessions.sql.tftpl", local.trace_vars)
  depends_on      = [databricks_sql_table.agent_requests]
}

# What each coding-agent session cost, from the usage rows alone (no trace text), priced like a Harbor trial
# (cap_evals.harbor_trial_usage). The eval dashboard joins it to the reviewers' answers for the cost per done session.
resource "databricks_sql_table" "agent_session_costs" {
  catalog_name    = local.kit.catalog
  schema_name     = "cap_obs"
  name            = "agent_session_costs"
  table_type      = "VIEW"
  warehouse_id    = local.kit.warehouse_id
  comment         = "One row per coding-agent session in the usage rows (last trace_view_days days): harness, requester, tokens, the model that served most tokens, and an estimated list cost (its share of the requester's tokens per day, service and model, priced from gateway_cost_daily; a lower bound while billing lands)."
  view_definition = templatefile("${path.module}/traces/agent_session_costs.sql.tftpl", local.trace_vars)
  depends_on      = [databricks_grant.obs_ci, databricks_sql_table.gateway_requests, databricks_sql_table.gateway_cost_daily]
}

# The online review Job (bundles/evals) picks sessions from agent_sessions and reads their turns, as cap-eval. One grant resource per
# principal and securable: cap-eval listed in obs_readers already has USE_SCHEMA on cap_obs (main.tf).
resource "databricks_grant" "obs_eval" {
  count      = contains(local.kit.obs_readers, local.kit.eval_client_id) ? 0 : 1
  schema     = "${local.kit.catalog}.cap_obs"
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "agent_sessions_eval" {
  table      = databricks_sql_table.agent_sessions.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "agent_turns_eval" {
  table      = databricks_sql_table.agent_turns.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "agent_mcp_calls_eval" {
  table      = databricks_sql_table.agent_mcp_calls.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

resource "databricks_grant" "agent_mcp_call_stats_eval" {
  table      = databricks_sql_table.agent_mcp_call_stats.id
  principal  = data.databricks_service_principal.eval.application_id
  privileges = ["SELECT"]
}

# A trace writer, cap-eval and cap-probe already have USE_SCHEMA here (main.tf); one grant resource per principal and securable.
resource "databricks_grant" "traces_transcript_readers" {
  for_each   = setsubtract(local.kit.transcript_readers, concat(local.kit.trace_writers, [local.kit.eval_client_id, local.kit.probe_client_id]))
  schema     = "${local.kit.catalog}.cap_traces"
  principal  = each.key
  privileges = ["USE_SCHEMA"]
}

resource "databricks_grant" "agent_turns_readers" {
  for_each   = setsubtract(local.kit.transcript_readers, [local.kit.eval_client_id])
  table      = databricks_sql_table.agent_turns.id
  principal  = each.key
  privileges = ["SELECT"]
}

resource "databricks_grant" "agent_mcp_calls_readers" {
  for_each   = setsubtract(local.kit.transcript_readers, [local.kit.eval_client_id])
  table      = databricks_sql_table.agent_mcp_calls.id
  principal  = each.key
  privileges = ["SELECT"]
}
