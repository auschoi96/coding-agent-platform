"""Counts on synthetic events converted by Harbor's pinned Codex converter."""

import json
import os

import pytest

from cap_harbor import ontology_lookup as reader
from cap_harbor.lookup_observations import OBSERVATION_CODES, inspect_observations
from test_codex_nested_lookup import _convert, _receipt, _rollout
from test_ontology_lookup import (
    ARGS, ASSET, ASSET_ARGS, CODEX_HEADER, HITS, INFO, NS, SID, _codex, _convert_codex, _save, _write,
)


@pytest.fixture
def inspect(tmp_path, capsys, caplog):
    def check():
        expected = bool(reader.lookup_tools(tmp_path, "codex"))
        capsys.readouterr()
        caplog.clear()
        counts = inspect_observations(tmp_path)
        assert capsys.readouterr() == ("", "") and not caplog.records
        assert type(OBSERVATION_CODES) is frozenset
        assert type(counts) is dict and counts and counts.keys() <= OBSERVATION_CODES
        assert all(type(value) is int and value > 0 for value in counts.values())
        assert counts.get("verified", 0) == int(expected)
        assert not any(marker in json.dumps(counts) for marker in (
            str(tmp_path), SID, "call_1", "pages/sample", "Synthetic", "private", "SELECT", "sample definition",
        ))
        return counts
    return check


def test_one_verified_trial_multiple_requests_and_a_failed_attempt(tmp_path, inspect):
    _, _, events = _codex(tmp_path, output=CODEX_HEADER + json.dumps(HITS))
    for cid, name, args, output in (
        ("asset", "ontology_get_asset_info", ASSET_ARGS, json.dumps({**INFO, "asset_type": "KNOWLEDGE_PAGE"})),
        ("failed", "ontology_search", ARGS, "HTTP 403 Forbidden"),
    ):
        events += [
            {"type": "response_item", "payload": {"type": "function_call", "name": name, "call_id": cid,
             "namespace": "mcp__system_ai_genie_one_mcp", "arguments": json.dumps(args)}},
            {"type": "response_item", "payload": {"type": "function_call_output", "call_id": cid, "output": CODEX_HEADER + output}},
        ]
    _convert_codex(tmp_path, events)
    counts = inspect()
    assert counts["verified"] == counts["asset_calls"] == counts["auth_error"] == 1
    assert counts["search_calls"] == counts["framed_replies"] == counts["reply_schema_ok"] == 2
    assert counts["atif_pair_matched"] == counts["native_output_matched"] == 2
    assert counts["native_namespace_ok"] == counts["reply_linked"] == counts["bare_names"] == 3
    assert counts["fresh_users"] == counts["native_present"] == 1
    assert counts["fresh_assistants"] >= 1


def test_nested_counts_distinguish_receipts_and_complete_trials(tmp_path, inspect):
    denied = _receipt(asset=True, status="failed", error={"message": "HTTP 403 private"})
    events = _rollout(_receipt(), denied)
    _, path = _convert(tmp_path, events)
    counts = inspect()
    assert counts["native_exec"] == counts["atif_exec"] == counts["exec_output_matched"] == 1
    assert counts["nested_mcp"] == 2
    assert counts["nested_search"] == counts["nested_asset"] == counts["nested_failed"] == counts["auth_error"] == 1
    assert counts["nested_search_reply"] == counts["verified"] == counts["verified_search_trials"] == 1
    assert not counts.keys() & {"verified_asset_trials", "nested_asset_reply", "nested_outside_exec"}
    # A valid-looking reply on an unmatched turn cannot be treated as proof.
    for event in events:
        if event["payload"].get("type") == "item_completed":
            event["payload"]["turn_id"] = "other"
    _write(path, events)
    counts = inspect()
    assert counts["nested_binding_mismatch"] == 2 and counts["nested_search_reply"] == 1
    assert not counts.keys() & {"verified", "verified_search_trials"}


def test_only_production_proof_can_set_verified(tmp_path, inspect, monkeypatch):
    _codex(tmp_path, ASSET)
    (tmp_path / "agent/sessions").rename(tmp_path / "unused")
    counts = inspect()
    assert counts["verified"] == counts["qualified_names"] == counts["native_unavailable"] == 1
    monkeypatch.setattr(reader, "lookup_tools", lambda trial, harness: set())
    assert "verified" not in inspect()


@pytest.mark.parametrize("output,reason", [
    (CODEX_HEADER + "MCP error: HTTP 401 private", "auth_error"),
    ({"isError": True, "content": [{"type": "text", "text": "PERMISSION_DENIED: private"}]}, "auth_error"),
    (CODEX_HEADER + '{"error":{"statusCode":503,"message":"private"}}', "service_error"),
    ('{"message":"Matched 403 records"}', "reply_shape_rejected"),
    ('{"message":"Processed 500 rows"}', "reply_shape_rejected"),
    ("Tool call failed: timed out", "service_error"),
    (CODEX_HEADER + json.dumps({**HITS, "pages": []}), "no_page_hits"),
    (CODEX_HEADER + json.dumps({"structuredContent": {**HITS, "pages": []}}), "no_page_hits"),
    (CODEX_HEADER + json.dumps(INFO), "reply_shape_rejected"),
    (CODEX_HEADER + '{"pages":[{}],"snippets":[],"errors":[]}', "reply_shape_rejected"),
    (CODEX_HEADER.replace(".0098", ".98") + json.dumps(HITS), "frame_rejected"),
    ("private " + CODEX_HEADER + json.dumps(HITS), "frame_rejected"),
    (CODEX_HEADER.replace(".0098", ".98") + '{"pages":[{"display_name":"Forbidden"}]}', "frame_rejected"),
])
def test_failed_search_is_observed_without_proof(tmp_path, inspect, output, reason):
    _codex(tmp_path, output=output)
    counts = inspect()
    assert counts[reason] == counts["search_calls"] == counts["atif_pair_rejected"] == 1
    assert "verified" not in counts and "reply_schema_ok" not in counts


def test_independent_stages_even_with_invalid_root_and_history(tmp_path, inspect):
    doc, path, events = _codex(tmp_path, args={**ARGS, "max_results": 21}, namespace=NS + "_private")
    doc.update(schema_version="unknown", trajectory_id="private", extra={"is_history": True})
    doc["agent"]["name"] = "private"
    doc["steps"][-1]["llm_call_count"] = 2
    _save(tmp_path, doc)
    events[0]["payload"].update(id="private", forked_from_id="private")
    events[-1]["payload"]["output"] = "private"
    _write(path, events)
    counts = inspect()
    assert "verified" not in counts
    assert all(counts[key] == 1 for key in (
        "atif_schema_rejected", "atif_model_rejected", "atif_agent_rejected", "atif_session_rejected",
        "atif_history", "llm_count_rejected", "search_calls", "arguments_rejected", "reply_linked",
        "reply_schema_ok", "native_metadata_rejected", "native_history", "native_namespace_rejected",
        "native_output_rejected",
    ))


def test_stale_user_and_copied_assistant_do_not_hide_local_pair(tmp_path, inspect):
    doc, _, _ = _codex(tmp_path)
    doc["steps"][0]["extra"] = {"is_history": True}
    doc["steps"][-1]["is_copied_context"] = True
    _save(tmp_path, doc)
    counts = inspect()
    assert counts["stale_steps"] == 2
    assert counts["outside_current_turn"] == counts["atif_pair_matched"] == 1
    assert not counts.keys() & {"verified", "fresh_users", "fresh_assistants"}


def test_orphan_and_unrelated_name_are_not_attempts(tmp_path, inspect):
    _codex(tmp_path, orphan=True)
    counts = inspect()
    assert counts["request_missing"] == counts["reply_linked"] == 1
    assert not counts.keys() & {"verified", "search_calls"}
    _codex(tmp_path, "other__ontology_search", output="HTTP 403 private SELECT")
    counts = inspect()
    assert counts["other_calls"] == 1
    assert not counts.keys() & {"verified", "auth_error", "search_calls"}


def test_missing_reply_and_disagreeing_request(tmp_path, inspect):
    doc, path, events = _codex(tmp_path)
    doc["steps"][-1]["observation"]["results"][0]["source_call_id"] = "private"
    doc["steps"][-1]["extra"]["tool_call_details"]["call_1"]["raw_arguments"] = "bad"
    _save(tmp_path, doc)
    events[2]["payload"]["arguments"] = "{}"
    _write(path, events[:-1])
    counts = inspect()
    assert counts["reply_missing"] == counts["request_mismatch"] == counts["search_calls"] == 1
    assert counts["native_request_mismatch"] == counts["native_output_missing"] == 1
    assert "verified" not in counts


def test_native_rejection_of_different_frame_or_split_history(tmp_path, inspect):
    _, path, events = _codex(tmp_path, output=CODEX_HEADER + json.dumps(HITS))
    events[-1]["payload"]["output"] = CODEX_HEADER.replace(".0098", ".0099") + json.dumps(HITS)
    _write(path, events)
    counts = inspect()
    assert counts["native_output_rejected"] == counts["atif_pair_matched"] == 1
    assert "verified" not in counts
    events[-1]["payload"]["output"] = CODEX_HEADER + json.dumps(HITS)
    events.insert(-1, events[1])
    _write(path, events)
    counts = inspect()
    assert counts["native_history"] == counts["native_output_matched"] == 1
    assert "verified" not in counts

    events[-2] = {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "call_1"}}
    _write(path, events)
    counts = inspect()
    assert counts["native_unexpected_event"] == counts["native_output_matched"] == 1
    assert "verified" not in counts


@pytest.mark.parametrize("location", ["agent", "trajectory", "sessions", "parent", "rollout", "fifo"])
def test_unsafe_entries_are_never_opened(tmp_path, monkeypatch, inspect, location):
    _, path, _ = _codex(tmp_path, output=CODEX_HEADER + json.dumps(HITS))
    agent = tmp_path / "agent"
    entry = {"agent": agent, "trajectory": agent / "trajectory.json", "sessions": agent / "sessions",
             "parent": path.parent, "rollout": path, "fifo": path}[location]
    moved = entry.rename(tmp_path / "private")
    if location == "fifo":
        os.mkfifo(entry)
    else:
        entry.symlink_to(moved)
    original = os.open

    def guard(target, flags, *args, **kwargs):
        assert entry != target and entry not in target.parents
        assert flags & os.O_NOFOLLOW and flags & os.O_NONBLOCK
        assert not flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC)
        return original(target, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", guard)
    counts = inspect()
    assert "verified" not in counts
    assert counts["atif_unreadable" if location in ("agent", "trajectory") else "native_unavailable"] == 1


def test_untrusted_input_limits_and_malformed_files_are_silent(tmp_path, inspect):
    doc, path, events = _codex(tmp_path)
    with path.open("a") as stream:
        stream.write("\n" * 32768)
    assert inspect()["native_unavailable"] == 1
    _write(path, events)
    doc["session_id"] = "../private"
    _save(tmp_path, doc)
    counts = inspect()
    assert counts["atif_session_rejected"] == 1 and "native_present" not in counts
    trajectory = tmp_path / "agent/trajectory.json"
    for bad in (b"\xff", b'{"private":', b"[" * 2048, b'{"steps":[],"steps":[]}', b'{"text":"' + b',' * 100001 + b'"}'):
        trajectory.write_bytes(bad)
        assert inspect() == {"atif_unreadable": 1, "native_session_unknown": 1}
    with trajectory.open("wb") as stream:
        stream.truncate(reader._MAX_BYTES + 1)
    assert inspect() == {"atif_unreadable": 1, "native_session_unknown": 1}


def test_equal_native_frame_with_a_rejected_asset_page(tmp_path, inspect):
    _, path, events = _codex(tmp_path, "ontology_get_asset_info",
                             output=CODEX_HEADER + json.dumps({**INFO, "asset_id": "pages/another"}))
    counts = inspect()
    assert counts["asset_page_mismatch"] == counts["reply_schema_ok"] == counts["native_output_matched"] == 1
    assert counts["atif_pair_rejected"] == 1 and "verified" not in counts
    events.append({"private": "private"})
    _write(path, events)
    counts = inspect()
    assert counts["native_malformed"] == counts["native_present"] == 1


def test_generic_error_is_not_a_claim_about_auth_or_the_service(tmp_path, inspect):
    _codex(tmp_path, output=CODEX_HEADER + json.dumps({"isError": True, "message": "private detail"}))
    counts = inspect()
    assert counts["reply_error"] == counts["native_output_matched"] == 1
    assert not counts.keys() & {"verified", "reply_schema_ok", "auth_error", "service_error"}


def test_missing_llm_count_and_invalid_unrelated_step_keep_observable_stages(tmp_path, inspect):
    doc, _, _ = _codex(tmp_path)
    del doc["steps"][-1]["llm_call_count"]
    doc["steps"].append({"private": "private"})
    _save(tmp_path, doc)
    counts = inspect()
    assert counts["llm_count_missing"] == counts["atif_model_rejected"] == counts["atif_step_rejected"] == 1
    assert counts["search_calls"] == counts["reply_schema_ok"] == 1
    assert "verified" not in counts


def test_native_candidate_still_visible_when_atif_lost_the_name(tmp_path, inspect):
    doc, _, _ = _codex(tmp_path, namespace="private", args={"private": "private"})
    doc["steps"][-1]["tool_calls"][0]["function_name"] = "unknown"
    _save(tmp_path, doc)
    counts = inspect()
    assert counts["native_present"] == counts["native_search_requests"] == counts["native_request_unlinked"] == 1
    assert counts["native_arguments_rejected"] == counts["native_namespace_rejected"] == 1
    assert not counts.keys() & {"search_calls", "verified"}
