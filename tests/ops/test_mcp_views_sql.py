"""Contract tests for Release Y MCP replay trace views and governed cassette volume (Slice 2)."""

from __future__ import annotations

from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
MCP_CALLS_SQL = REPO / "infra" / "terraform" / "workspace" / "traces" / "agent_mcp_calls.sql.tftpl"
MCP_STATS_SQL = REPO / "infra" / "terraform" / "workspace" / "traces" / "agent_mcp_call_stats.sql.tftpl"
VOLUMES_YML = REPO / "bundles" / "core" / "resources" / "volumes.yml"


def test_agent_mcp_calls_uses_primary_session_tag_and_fallback_args_bracket_with_workspace_scoping() -> None:
    sql = MCP_CALLS_SQL.read_text(encoding="utf-8")
    # Workspace isolation enforced via cap_obs.gateway_requests for both LLM turns and MCP spans.
    assert sql.count("${catalog}.cap_obs.gateway_requests") >= 3
    assert "service_type = 'MCP_SERVICE'" in sql
    # OTEL MCP execute_tool / tools/call filter.
    assert "attributes:['databricks.uc_service_type']::string = 'mcp_service'" in sql
    assert "attributes:['gen_ai.operation.name']::string = 'execute_tool'" in sql
    assert "attributes:['mcp.method.name']::string = 'tools/call'" in sql
    # Primary join key: databricks.request_tags.session_id.
    assert "attributes:['databricks.request_tags.session_id']::string" in sql
    assert "'request_tags_session_id'" in sql
    # Fallback join key: requester + server/tool + args SHA + (turn_time, next_llm_turn_time] + 4k echo cross-check.
    assert "'fallback_args_bracket'" in sql
    assert "ms.mcp_requester = lc.requester" in sql
    assert "ms.mcp_arguments_sha = lc.arguments_sha" in sql
    assert "coalesce(lc.next_llm_turn_time, lc.turn_time + INTERVAL 120 SECONDS)" in sql
    assert "left(ms.mcp_result, ${text_limit}) = left(lc.raw_echo_response, ${text_limit})" in sql
    # Fail-closed statuses and sources.
    for status in ("'unique'", "'ambiguous'", "'no_result'", "'echo_only'", "'truncated'"):
        assert status in sql
    for source in ("'gateway_span'", "'echo'", "'none'"):
        assert source in sql


def test_agent_mcp_call_stats_is_text_free_aggregate_over_agent_mcp_calls() -> None:
    raw = MCP_STATS_SQL.read_text(encoding="utf-8")
    sql = "\n".join(line for line in raw.splitlines() if not line.lstrip().startswith("--"))
    assert "FROM ${catalog}.cap_traces.agent_mcp_calls" in sql
    assert "GROUP BY" in sql
    for forbidden in ("tool_arguments", "raw_echo_response", "prompt", "reply"):
        assert forbidden not in sql
    # Only lengths (tool_result_chars), never the raw tool_result text column.
    assert "tool_result_chars" in sql
    assert "tool_result," not in sql and "tool_result\n" not in sql


def test_mcp_cassettes_volume_declared_in_core_without_inline_grants() -> None:
    doc = yaml.safe_load(VOLUMES_YML.read_text(encoding="utf-8"))
    vol = doc["resources"]["volumes"]["mcp_cassettes"]
    assert vol["catalog_name"] == "${var.catalog}"
    assert vol["name"] == "mcp_cassettes"
    assert vol["volume_type"] == "MANAGED"
    # Authoritative grants live strictly in infra/terraform/workspace/eval_results.tf (cap-eval RW, cap-trial R).
    assert "grants" not in vol
