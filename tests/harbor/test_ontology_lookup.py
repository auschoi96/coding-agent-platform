"""Only synthetic events. Exercise the pinned Harbor converters without running a harness."""

import json
from copy import deepcopy

import pytest
from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex

from cap_harbor import ontology_lookup as reader

NS = "mcp__system-ai-genie_one_mcp"
SEARCH = NS + "__ontology_search"
ASSET = NS + "__ontology_get_asset_info"
DOMAINS = NS + "__ontology_list_domains"
SID = "00000000-0000-0000-0000-000000000001"
ARGS = {"user_question": "What is the sample definition?", "search_query": "sample definition"}
PAGE = {"name": "pages/sample", "display_name": "Sample", "description": "Synthetic definition",
        "synonyms": [], "owner_ids": []}
HITS = {"snippets": [], "pages": [PAGE], "errors": []}
ASSET_ARGS = {"asset_type": "knowledge_page", "asset_id": PAGE["name"]}
INFO = {**ASSET_ARGS, "knowledge_page": {"body": "Synthetic page contents"}}
CODEX_HEADER = "Wall time: 0.0098 seconds\nOutput:\n"


def _blocks(data):
    return [{"type": "text", "text": json.dumps(data)}]


def _write(path, events):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(event) + "\n" for event in events))


def _save(tmp_path, doc):
    (tmp_path / "agent/trajectory.json").write_text(json.dumps(doc))


def _claude(tmp_path, names=(SEARCH,), *, orphan=False, side=False, error=False, metadata=None, edit=None):
    folder = tmp_path / "agent/sessions/projects/app"
    calls = [{"type": "tool_use", "name": name, "input": ASSET_ARGS if name == ASSET else ARGS, "id": f"c{i}"}
             for i, name in enumerate(names)]
    results = [
        {"type": "tool_result", "tool_use_id": call["id"], "name": call["name"], "is_error": error,
         "content": _blocks(INFO if call["name"] == ASSET else HITS)}
        for call in reversed(calls)
    ]
    events = [
        {"type": "user", "message": {"role": "user", "content": "Look up a definition."}},
        {"type": "assistant", "isSidechain": side, "message": {"role": "assistant", "content": calls}},
        {"type": "user", "message": {"role": "user", "content": results}},
    ]
    for event in events:
        event["sessionId"] = SID
        event.setdefault("isSidechain", False)
    if metadata is not None:
        events[-1]["toolUseResult"] = metadata
    if edit:
        edit(events)
    if orphan:
        del events[1]
    _write(folder / f"{SID}.jsonl", events)
    doc = ClaudeCode(logs_dir=tmp_path / "agent")._convert_events_to_trajectory(folder).to_json_dict()
    _save(tmp_path, doc)
    return doc


def _convert_codex(tmp_path, events):
    folder = tmp_path / "agent/sessions/2026/12/21"
    rollout = folder / f"rollout-2026-12-21T09-00-00-{SID}.jsonl"
    _write(rollout, events)
    doc = Codex(logs_dir=tmp_path / "agent")._convert_events_to_trajectory(folder).to_json_dict()
    _save(tmp_path, doc)
    return doc, rollout, events


def _codex(tmp_path, name="ontology_search", *, orphan=False, output=..., namespace=NS, args=...):
    asset = name.endswith("ontology_get_asset_info")
    if args is ...:
        args = ASSET_ARGS if asset else ARGS
    if output is ...:
        output = _blocks(INFO if asset else HITS)
    call = {"type": "function_call", "call_id": "call_1", "name": name, "arguments": json.dumps(args)}
    if not name.startswith("mcp__"):
        call["namespace"] = namespace
    events = [
        {"type": "session_meta", "payload": {"id": SID, "source": "exec", "cli_version": "0.166.0"}},
        {"type": "response_item", "payload": {
            "type": "message", "role": "user", "content": [{"type": "input_text", "text": "Find the rule."}],
        }},
        {"type": "response_item", "payload": call},
        {"type": "response_item", "payload": {
            "type": "function_call_output", "call_id": "call_1", "name": name, "output": output,
        }},
    ]
    if orphan:
        del events[2]
    return _convert_codex(tmp_path, events)


def test_codex_native_mcp_outputs_survive_harbor_conversion(tmp_path):
    # Reduced Codex 0.166.0 synthetic capture. Only the requests carry names and namespaces.
    search = (
        CODEX_HEADER + '{"snippets":[],"pages":[{"name":"pages/synthetic","display_name":"Sample",'
        '"description":"Synthetic definition"}],"errors":[]}'
    )
    asset = (
        'Wall time: 0.0498 seconds\nOutput:\n{"asset_id":"pages/synthetic","asset_type":"KNOWLEDGE_PAGE",'
        '"knowledge_page":{"body":"A synthetic page."}}'
    )
    events = [
        {"type": "session_meta", "payload": {"id": SID, "source": "exec", "cli_version": "0.166.0"}},
        {"type": "response_item", "payload": {
            "type": "message", "role": "user", "content": [{"type": "input_text", "text": "Find the sample."}],
        }},
    ]
    for cid, name, args, output in [
        ("call_0x", "ontology_search", {"user_question": "Find the sample", "search_query": "sample"}, search),
        ("call_1x", "ontology_get_asset_info", {"asset_type": "knowledge_page", "asset_id": "pages/synthetic"}, asset),
    ]:
        events.append({"type": "response_item", "payload": {
            "type": "function_call", "status": "completed", "name": name, "namespace": "mcp__system_ai_genie_one_mcp",
            "arguments": json.dumps(args), "call_id": cid,
        }})
        events.append({"type": "response_item", "payload": {
            "type": "function_call_output", "call_id": cid, "output": output,
        }})
    doc, _, _ = _convert_codex(tmp_path, events)
    replies = [
        (result["source_call_id"], result["content"])
        for step in doc["steps"] for result in step.get("observation", {}).get("results", [])
    ]
    assert replies == [("call_0x", search), ("call_1x", asset)]
    assert reader.codex_call_names(tmp_path, doc) == {SEARCH, ASSET}
    assert reader.lookup_tools(tmp_path, "codex") == {SEARCH, ASSET}


@pytest.mark.parametrize("change", ["missing_session", "missing_output", "different_id", "time", "spacing", "plain"])
def test_codex_framed_output_requires_exact_native_reply_even_for_qualified_name(tmp_path, change):
    body = json.dumps(HITS)
    _, path, events = _codex(tmp_path, SEARCH, output=CODEX_HEADER + body)
    assert reader.lookup_tools(tmp_path, "codex") == {SEARCH}
    reply = events[-1]["payload"]
    if change == "missing_output":
        events.pop()
    elif change == "different_id":
        reply["call_id"] = "call_2"
    elif change == "time":
        reply["output"] = reply["output"].replace("0.0098", "0.0099")
    elif change == "spacing":
        reply["output"] = CODEX_HEADER + json.dumps(HITS, separators=(",", ":"))
    elif change == "plain":
        reply["output"] = body
    _write(path, events)
    if change == "missing_session":
        (tmp_path / "agent/sessions").rename(tmp_path / "elsewhere")
    assert reader.lookup_tools(tmp_path, "codex") == set()


def test_codex_plain_json_still_works_but_cannot_replace_a_framed_native_reply(tmp_path):
    body = json.dumps(HITS)
    _, path, events = _codex(tmp_path, output=body)
    assert reader.lookup_tools(tmp_path, "codex") == {SEARCH}
    events[-1]["payload"]["output"] = CODEX_HEADER + body
    _write(path, events)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("body", [
    "", "MCP error -123: unavailable", "Tool use rejected by user", "Permission denied",
    json.dumps({**HITS, "isError": True}), json.dumps({**HITS, "pages": []}),
    "Search results:\n" + json.dumps(HITS), json.dumps(HITS) + "\n{}",
])
def test_codex_header_alone_does_not_establish_success(tmp_path, body):
    doc, _, _ = _codex(tmp_path, output=CODEX_HEADER + body)
    assert reader.codex_call_names(tmp_path, doc) == {SEARCH}
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("output", [
    "Summary:\n" + CODEX_HEADER + json.dumps(HITS),
    "Wall time: 0.98 seconds\nOutput:\n" + json.dumps(HITS),
    {"content": CODEX_HEADER + json.dumps(HITS)},
])
def test_codex_only_decodes_the_exact_top_level_header(tmp_path, output):
    _codex(tmp_path, output=output)
    assert reader.lookup_tools(tmp_path, "codex") == set()


def test_claude_text_does_not_use_codex_framing(tmp_path):
    blocks = [{"type": "text", "text": CODEX_HEADER + json.dumps(HITS)}]
    _claude(tmp_path, edit=lambda e: e[-1]["message"]["content"][0].update(content=blocks))
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


@pytest.mark.parametrize("name,output", [
    ("ontology_list_domains", {"domains": [{"display_name": "demo"}]}),
    ("ontology_search", {"pages": [], "snippets": [], "errors": []}),
    ("ontology_search", {"isError": True, "message": "Access denied"}),
])
def test_codex_calls_are_observable_even_when_they_cannot_validate_a_lookup(tmp_path, name, output):
    doc, rollout, _ = _codex(tmp_path, name, output=_blocks(output))
    assert reader.lookup_tools(tmp_path, "codex") == set()
    assert reader.codex_call_names(tmp_path, doc) == {NS + "__" + name}
    rollout.unlink()
    assert reader.codex_call_names(tmp_path, doc) is None


def test_codex_accepts_the_gateway_response_enum_but_still_requires_a_matching_page(tmp_path):
    _codex(tmp_path, "ontology_get_asset_info", output=_blocks({**INFO, "asset_type": "KNOWLEDGE_PAGE"}))
    assert reader.lookup_tools(tmp_path, "codex") == {ASSET}


def test_claude_bundled_parallel_calls_with_reversed_results(tmp_path, capsys):
    _claude(tmp_path, (DOMAINS, ASSET, "Bash", SEARCH, "ontology_search", SEARCH))
    assert reader.lookup_tools(tmp_path, "claude-code") == {SEARCH, ASSET}
    assert reader.lookup_tools(tmp_path, "codex") == set()
    assert reader.lookup_tools(tmp_path, "other") == set()
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("options", [{"orphan": True}, {"side": True}, {"error": True}])
def test_claude_orphan_sidechain_and_failed_reply(tmp_path, options):
    _claude(tmp_path, **options)
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


@pytest.mark.parametrize("is_error", [True, False])
def test_claude_mcp_metadata_appended_by_converter(tmp_path, is_error):
    _claude(tmp_path, metadata={"isError": is_error})
    assert reader.lookup_tools(tmp_path, "claude-code") == (set() if is_error else {SEARCH})


def test_claude_structured_json_in_text_and_native_tool_result(tmp_path):
    blocks = _blocks({"structuredContent": HITS, "content": _blocks(HITS), "isError": False})
    _claude(tmp_path, metadata=blocks, edit=lambda e: e[-1]["message"]["content"][0].update(content=blocks))
    assert reader.lookup_tools(tmp_path, "claude-code") == {SEARCH}


@pytest.mark.parametrize("harness", ["claude-code", "codex"])
@pytest.mark.parametrize("name,data", [(SEARCH, HITS), (ASSET, INFO)])
@pytest.mark.parametrize("change", ["optional_nulls", "required_null", "conflict", "error"])
def test_managed_dual_representation(tmp_path, harness, name, data, change):
    structured = deepcopy(data)
    target = structured["pages"][0] if name == SEARCH else structured["knowledge_page"]
    field = "display_name" if name == SEARCH else "body"
    target["optional_field"] = structured["optional_field"] = None
    if change == "required_null":
        target[field] = None
    elif change == "conflict":
        target[field] = "Other"
    elif change == "error":
        target["isError"] = True
    reply = {"isError": False, "structuredContent": structured, "content": _blocks(data)}
    if harness == "claude-code":
        _claude(tmp_path, (name,), metadata=reply)
    else:
        _codex(tmp_path, name.split("__")[-1], namespace="mcp__system_ai_genie_one_mcp__", output=reply)
    assert reader.lookup_tools(tmp_path, harness) == ({name} if change == "optional_nulls" else set())


def test_claude_metadata_cannot_replace_a_missing_result(tmp_path):
    _claude(tmp_path, metadata={"structuredContent": HITS}, edit=lambda e: e[-1]["message"]["content"][0].update(content=None))
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


@pytest.mark.parametrize("metadata", [
    {"structuredContent": None}, {"structuredContent": INFO}, {"type": "error"}, {"message": "Request rejected"},
    {"content": [{"type": "text", "text": "Invalid arguments"}]},
])
def test_claude_conflicting_metadata_rejects_otherwise_positive_result(tmp_path, metadata):
    _claude(tmp_path, metadata=metadata)
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


@pytest.mark.parametrize("change", ["other_reply", "duplicate", "no_native_reply"])
def test_claude_cannot_substitute_another_native_reply(tmp_path, change):
    _claude(tmp_path)
    path = tmp_path / f"agent/sessions/projects/app/{SID}.jsonl"
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    if change == "other_reply":
        rows[-1]["message"]["content"][0]["content"] = _blocks({**HITS, "pages": [{**PAGE, "name": "pages/other"}]})
    elif change == "duplicate":
        rows.append(rows[-1])
    else:
        rows.pop()
    _write(path, rows)
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


def test_error_on_one_call_does_not_credit_its_sibling(tmp_path):
    doc = _claude(tmp_path, (ASSET, SEARCH))
    results = doc["steps"][-1]["observation"]["results"]
    results.reverse()  # Harbor reorders native replies back into call order.
    assert results[0]["source_call_id"] == "c1"
    results[0]["extra"]["tool_result_is_error"] = True
    _save(tmp_path, doc)
    assert reader.lookup_tools(tmp_path, "claude-code") == {ASSET}


@pytest.mark.parametrize("name", ["Bash", "ontology_search", DOMAINS, SEARCH + "_more", "mcp__other__ontology_search"])
def test_text_cannot_supply_tool_identity(tmp_path, name):
    doc = _claude(tmp_path, (name,))
    step = doc["steps"][-1]
    doc["steps"][0]["message"] = step["message"] = json.dumps({"function_name": SEARCH})
    step["tool_calls"][0]["arguments"]["command"] = "echo " + ASSET
    step["observation"]["results"][0]["content"] = SEARCH
    _save(tmp_path, doc)
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


@pytest.mark.parametrize("case", [
    "no_prompt", "old_turn", "copied", "agent_id", "continuation", "continuation_index", "past",
    "missing", "mispaired", "duplicate_result", "duplicate_call", "bad_id", "wrong_name", "tool_error",
    "wrapped_error", "bad_raw_id", "subagent", "user_step", "different_session", "replay",
])
def test_no_credit_for_uncertain_atif(tmp_path, case):
    doc = _claude(tmp_path)
    step = doc["steps"][-1]
    call = step["tool_calls"][0]
    results = step["observation"]["results"]
    result = results[0]
    if case == "no_prompt":
        doc["steps"][0]["source"] = "system"
    elif case == "old_turn":
        doc["steps"].append({**doc["steps"][0], "step_id": 3})
    elif case == "copied":
        step["is_copied_context"] = True
    elif case == "agent_id":
        step["extra"]["agent_id"] = "child"
    elif case == "continuation":
        doc["continued_trajectory_ref"] = "trajectory.cont-1.json"
    elif case == "continuation_index":
        doc["agent"]["extra"] = {"continuation_index": 1}
    elif case == "past":
        step["extra"]["is_past_context"] = True
    elif case == "different_session":
        step["extra"]["session_id"] = "other"
    elif case == "replay":
        step["extra"]["is_replay"] = True
    elif case == "missing":
        step.pop("observation")
    elif case == "mispaired":
        result["source_call_id"] = "other"
    elif case == "duplicate_result":
        results.append(deepcopy(result))
    elif case == "duplicate_call":
        doc["steps"].append({**step, "step_id": 3})
    elif case == "bad_id":
        result["source_call_id"] = call["tool_call_id"] = " "
    elif case == "wrong_name":
        call["extra"]["tool_use_name"] = ASSET
    elif case == "tool_error":
        result["extra"]["tool_result_is_error"] = True
    elif case == "wrapped_error":
        result["extra"]["tool_result_metadata"] = {"tool_use_result": {"isError": True}}
    elif case == "bad_raw_id":
        result["extra"]["tool_result_metadata"] = {"raw_tool_result": {"tool_use_id": "other"}}
    elif case == "subagent":
        doc["subagent_trajectories"] = [{**doc, "trajectory_id": "child"}]
        doc["steps"] = doc["steps"][:1]
    elif case == "user_step":
        step["source"] = "user"
    _save(tmp_path, doc)
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


@pytest.mark.parametrize("name,expected", [
    ("ontology_search", {SEARCH}), ("ontology_get_asset_info", {ASSET}), (SEARCH, {SEARCH}),
    ("ontology_list_domains", set()), ("exec_command", set()), ("other", set()),
])
def test_codex_converter_drops_namespace(tmp_path, name, expected):
    doc, _, _ = _codex(tmp_path, name)
    call = doc["steps"][-1]["tool_calls"][0]
    assert call["function_name"] == name and "namespace" not in call
    assert reader.lookup_tools(tmp_path, "codex") == expected


def test_codex_orphan_named_output_is_not_a_request(tmp_path):
    _codex(tmp_path, SEARCH, orphan=True)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("name,expected", [
    (ASSET, {ASSET}), ("ontology_get_asset_info", set()), ("mcp__system_ai_genie_one_mcp__ontology_search", set()),
])
def test_only_fully_qualified_atif_can_stand_alone(tmp_path, name, expected):
    _codex(tmp_path, name)
    (tmp_path / "agent/sessions").rename(tmp_path / "elsewhere")
    assert reader.lookup_tools(tmp_path, "codex") == expected


def test_codex_conflicting_namespace_even_on_qualified_name(tmp_path):
    _, path, events = _codex(tmp_path, ASSET)
    events[2]["payload"]["namespace"] = "mcp__other"
    _write(path, events)
    assert reader.lookup_tools(tmp_path, "codex") == set()


def test_codex_never_joins_across_sessions(tmp_path):
    _, path, events = _codex(tmp_path)
    _write(path, events[:-1])
    events[0]["payload"]["id"] = "other"
    _write(path.with_name("rollout-2026-12-21T09-00-00-other.jsonl"), events)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("content", [
    None, " ", "null", "[]", "MCP error -123: unavailable", "Error: failed", "Permission denied",
    '{"isError":true}', '{"error":{"message":"denied"}}', '{"type":"text","text":"Error: denied"}',
    "Tool call failed: timed out", "HTTP 403 Forbidden", '{"ok":false}', '{"statusCode":500}',
    {"output": "reply", "metadata": {"exit_code": 1}},
])
def test_failed_or_empty_observation(tmp_path, content):
    _codex(tmp_path, output=content)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("reply", [
    "Tool use rejected by user", "Invalid arguments for ontology_search", "You do not have permission to access this resource",
    "The user doesn't want to proceed with this tool use.", "ok", {"metadata": {"latency": 12}},
    {"isError": False}, {"structuredContent": None}, {"structuredContent": INFO}, {"structuredContent": {}},
    {"structuredContent": {**HITS, "errors": ["failed"]}}, {"structuredContent": {**HITS, "pages": []}},
    {"structuredContent": HITS, "isError": True}, {"structuredContent": HITS, "content": None},
    {"structuredContent": HITS, "content": [{"type": "text", "text": "Permission denied"}]},
    {"structuredContent": HITS, "error": "Rejected"}, {"structuredContent": HITS, "status": "rejected"},
    {"structuredContent": HITS, "message": "User rejected request"}, {"structuredContent": HITS, "isError": None},
    {**HITS, "pages": [{"name": "pages/sample"}]}, {**HITS, "errors": None}, {**HITS, "snippets": [None]},
])
@pytest.mark.parametrize("harness", ["claude-code", "codex"])
def test_needs_positive_search_response(tmp_path, harness, reply):
    blocks = [{"type": "text", "text": reply}] if isinstance(reply, str) else _blocks(reply)
    if harness == "claude-code":
        _claude(tmp_path, edit=lambda events: events[-1]["message"]["content"][0].update(content=blocks))
    else:
        _codex(tmp_path, output=blocks)
    assert reader.lookup_tools(tmp_path, harness) == set()


@pytest.mark.parametrize("harness", ["claude-code", "codex"])
def test_no_hits_prove_only_a_completed_search_for_paired_readers(tmp_path, harness):
    blocks = _blocks({"pages": [], "errors": [], "snippets": []})
    if harness == "claude-code":
        _claude(tmp_path, edit=lambda events: events[-1]["message"]["content"][0].update(content=blocks))
    else:
        _codex(tmp_path, output=blocks)
    assert reader.lookup_tools(tmp_path, harness) == set()
    assert reader.lookup_tools(tmp_path, harness, completion_only=True) == {SEARCH}


@pytest.mark.parametrize("change", [
    {"isSidechain": True}, {"agentId": "subagent"}, {"sessionId": "other"}, {"sessionId": None},
    {"is_copied_context": True}, {"isSidechain": None},
])
@pytest.mark.parametrize("index", [1, 2])
def test_claude_requires_native_main_request_and_reply(tmp_path, change, index):
    _claude(tmp_path, edit=lambda events: events[index].update(change))
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


def test_claude_requires_own_transcript(tmp_path):
    _claude(tmp_path)
    path = tmp_path / f"agent/sessions/projects/app/{SID}.jsonl"
    path.rename(path.with_name("unrelated.jsonl"))
    assert reader.lookup_tools(tmp_path, "claude-code") == set()


@pytest.mark.parametrize("ns", [NS, NS + "__", "mcp__system_ai_genie_one_mcp", "mcp__system_ai_genie_one_mcp__"])
@pytest.mark.parametrize("name,expected,data", [("ontology_search", SEARCH, HITS), ("ontology_get_asset_info", ASSET, INFO)])
def test_exact_codex_namespace_and_structured_content(tmp_path, ns, name, expected, data):
    _codex(tmp_path, name, namespace=ns, output={"structuredContent": data, "isError": False})
    assert reader.lookup_tools(tmp_path, "codex") == {expected}


def test_normalized_flat_codex_name_is_canonicalized_only_for_exact_native_call(tmp_path):
    _, path, events = _codex(tmp_path, "mcp__system_ai_genie_one_mcp__ontology_search")
    assert reader.lookup_tools(tmp_path, "codex") == {SEARCH}
    events[2]["payload"]["name"] = SEARCH
    _write(path, events)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("ns", [NS + "_", NS + "___", "mcp__system_ai_genie_one_mcp_fake", "system_ai_genie_one_mcp", None])
def test_no_fuzzy_namespace(tmp_path, ns):
    _codex(tmp_path, namespace=ns)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("args", [None, {}, [], {"query": "sample definition"}, {"command": "lookup"}])
def test_invalid_request_arguments(tmp_path, args):
    _codex(tmp_path, args=args)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("harness", ["claude-code", "codex"])
@pytest.mark.parametrize("args,valid", [
    (ARGS, True), ({"user_question": "Question?"}, False), ({"search_query": "sample"}, False),
    ({**ARGS, "query": "obsolete"}, False),
    *[({**ARGS, key: value}, False) for key in ("user_question", "search_query") for value in ("", "  ", None, 1)],
    *[({**ARGS, "max_results": n}, valid) for n, valid in (
        (1, True), (20, True), (0, False), (21, False), (1.0, False), (True, False), ("2", False), (None, False),
    )],
])
def test_managed_search_parameters(tmp_path, harness, args, valid):
    if harness == "claude-code":
        _claude(tmp_path, edit=lambda events: events[1]["message"]["content"][0].update(input=args))
    else:
        _codex(tmp_path, args=args)
    assert reader.lookup_tools(tmp_path, harness) == ({SEARCH} if valid else set())


@pytest.mark.parametrize("args", [
    ARGS, {"asset_id": PAGE["name"]}, {"asset_type": "knowledge_page"},
    {**ASSET_ARGS, "asset_type": "other"}, {**ASSET_ARGS, "asset_id": "pages/other"},
])
def test_invalid_asset_arguments(tmp_path, args):
    _codex(tmp_path, "ontology_get_asset_info", args=args)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("change", [
    {"asset_type": "other"}, {"asset_id": "pages/other"}, {"knowledge_page": None},
    {"knowledge_page": {"body": " "}}, {"knowledge_page": {"body": None}}, {"knowledge_page": {"body": "null"}},
    {"knowledge_page": {"body": "Permission denied"}},
])
def test_asset_needs_matching_page_and_body(tmp_path, change):
    _codex(tmp_path, "ontology_get_asset_info", output=_blocks({**INFO, **change}))
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("case", [
    "missing", "no_meta", "different_session", "different_output_session", "child", "fork", "two_meta",
    "wrong_filename", "two_files", "role", "wrong_output_name",
    "no_namespace", "other_namespace", "other_tool", "shell_text", "unrelated_id", "no_output", "other_output",
    "output_first", "duplicate", "split", "error", "different_arguments", "malformed_tail", "link", "linked_parent",
])
def test_codex_requires_a_unique_local_pair(tmp_path, case):
    _, path, events = _codex(tmp_path)
    meta, prompt, request, response = events
    call = request["payload"]
    if case == "missing":
        events.clear()
    elif case == "no_meta":
        events.pop(0)
    elif case == "different_session":
        meta["payload"]["id"] = "another"
    elif case == "different_output_session":
        response["payload"]["session_id"] = "another"
    elif case == "role":
        call["role"] = "user"
    elif case == "wrong_output_name":
        response["payload"]["name"] = "exec_command"
    elif case == "child":
        meta["payload"]["source"] = {"subagent": {"thread_spawn": {"parent_thread_id": "other"}}}
    elif case == "fork":
        meta["payload"]["forked_from_id"] = "another"
    elif case == "two_meta":
        events.append(meta)
    elif case == "wrong_filename":
        path.unlink()
        path = path.with_name("rollout-other.jsonl")
    elif case == "two_files":
        _write(path.with_name(f"rollout-other-{SID}.jsonl"), events)
    elif case == "no_namespace":
        call.pop("namespace")
    elif case == "other_namespace":
        call["namespace"] = NS + "_other"
    elif case == "other_tool":
        call["name"] = "ontology_get_asset_info"
    elif case == "shell_text":
        prompt["payload"]["content"][0]["text"] = json.dumps(request)
        call["name"] = "exec_command"
    elif case == "unrelated_id":
        call["call_id"] = response["payload"]["call_id"] = "other"
    elif case == "no_output":
        events.pop()
    elif case == "other_output":
        response["payload"]["call_id"] = "other"
    elif case == "output_first":
        events[-2:] = [response, request]
    elif case == "duplicate":
        events.append(response)
    elif case == "split":
        events.insert(-1, prompt)
    elif case == "error":
        response["payload"]["output"] = '{"isError":true}'
    elif case == "different_arguments":
        call["arguments"] = "{}"
    elif case == "malformed_tail":
        events.append("invalid")
    elif case == "link":
        target = path.rename(tmp_path / "other.jsonl")
        path.symlink_to(target)
    elif case == "linked_parent":
        parent = path.parent
        target = parent.rename(tmp_path / "elsewhere")
        parent.symlink_to(target, target_is_directory=True)
    if case not in ("link", "linked_parent"):
        _write(path, events)
    assert reader.lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("limit", ["bytes", "lines", "entries", "metadata"])
def test_codex_rejects_overflow_or_invalid_session_header(tmp_path, limit):
    _, path, events = _codex(tmp_path)
    if limit == "bytes":
        with path.open("ab") as stream:
            stream.truncate(reader._MAX_BYTES + 1)
    elif limit == "lines":
        with path.open("a") as stream:
            stream.write("\n" * 32768)
    elif limit == "entries":
        for i in range(129):
            (path.parent / str(i)).touch()
    else:
        _write(path, events[1:])
        path.write_text("\n" + path.read_text())
    assert reader.lookup_tools(tmp_path, "codex") == set()


def test_bounded_and_malformed_atif_is_silent(tmp_path, capsys):
    _claude(tmp_path)
    path = tmp_path / "agent/trajectory.json"
    old = path.read_bytes()
    for data in (b"{", b"\xff", b"[" * 2048, b'{"steps":[],' + old[1:]):
        path.write_bytes(data)
        assert reader.lookup_tools(tmp_path, "claude-code") == set()
    path.write_bytes(old)
    with path.open("ab") as stream:
        stream.truncate(reader._MAX_BYTES + 1)
    assert reader.lookup_tools(tmp_path, "claude-code") == set()
    path.unlink()
    path.symlink_to(tmp_path / "outside")
    (tmp_path / "outside").write_bytes(old)
    assert reader.lookup_tools(tmp_path, "claude-code") == set()
    assert capsys.readouterr() == ("", "")
