"""Reduced synthetic Codex 0.166.0 code-mode events, converted by the pinned Harbor reader."""

import json

import pytest
from harbor.agents.installed.codex import Codex

from cap_harbor.ontology_lookup import codex_call_names, lookup_tools

SERVER = "system-ai-genie_one_mcp"
SEARCH = "mcp__system-ai-genie_one_mcp__ontology_search"
ASSET = "mcp__system-ai-genie_one_mcp__ontology_get_asset_info"
SESSION = "00000000-0000-4000-8000-000000000001"
TURN = "00000000-0000-4000-8000-000000000002"
START = 1767225600
META = "internal_chat_message_metadata_passthrough"
PAGE = {"asset_type": "knowledge_page", "asset_id": "pages/sample"}
HITS = {"pages": [{"name": PAGE["asset_id"], "display_name": "Sample"}], "snippets": [], "errors": []}


def _result(data, error=False):
    return {"content": [{"type": "text", "text": json.dumps(data)}], "isError": error}


def _receipt(*, asset=False, **changes):
    data = {**PAGE, "asset_type": "KNOWLEDGE_PAGE", "knowledge_page": {"body": "Sample definition."}} if asset else HITS
    item = {
        "type": "McpToolCall",
        "server": SERVER, "tool": "ontology_get_asset_info" if asset else "ontology_search",
        "arguments": PAGE if asset else {"user_question": "Find sample", "search_query": "sample"},
        "status": "completed", "result": _result(data), "duration": {"secs": 0, "nanos": 1000000},
    }
    item.update(changes)
    if "error" in item:
        del item["result"]
    return item


def _event(kind, **payload):
    return {"type": kind, "payload": payload}


def _user(text, turn=TURN):
    return _event("response_item", type="message", role="user", content=[{"type": "input_text", "text": text}],
                  **{META: {"turn_id": turn}})


def _rollout(*items, computed=False):
    # Model-supplied code and printed output can mention a tool even without a receipt.
    code, output = [], [{"type": "input_text", "text": "Script completed\nWall time 0.1 seconds\nOutput:\n"}]
    receipts = []
    for index, item in enumerate(items):
        item = {"id": f"exec-00000000-0000-4000-8000-{index + 3:012d}", **item}
        start_ms = START * 1000 + 803 + 2 * index
        name = f"mcp__system_ai_genie_one_mcp__{item['tool']}"
        access = f'[{json.dumps(name.split("__"))}.join("__")]' if computed else f".{name}"
        code.append(f"text(await tools{access}({json.dumps(item['arguments'])}))")
        reply = item.get("result") or _result("Approval required", error=True)
        output.append({"type": "input_text", "text": json.dumps(reply, separators=(",", ":"))})
        receipts.append(_event("event_msg", type="item_completed", thread_id=SESSION, turn_id=TURN, item=item,
                               started_at_ms=start_ms, completed_at_ms=start_ms + 1))
    turn = {"turn_id": TURN, "root_turn_id": TURN}
    return [
        _event("session_meta", id=SESSION, session_id=SESSION, cli_version="0.166.0", source="exec", thread_source="user"),
        _event("event_msg", type="task_started", **turn, started_at=START),
        _user("<environment_context>synthetic</environment_context>"),
        _event("turn_context", **turn, model="synthetic"),
        _user("Find sample"),
        _event("response_item", type="custom_tool_call", call_id="call_1", name="exec", namespace="functions",
               status="completed", input=";".join(code), **{META: {"turn_id": TURN}}),
        *receipts,
        _event("response_item", type="custom_tool_call_output", call_id="call_1", output=output,
               **{META: {"turn_id": TURN}}),
        # Task boundaries use whole seconds, even when the receipt is later in the same second.
        _event("event_msg", type="task_complete", **turn, started_at=START, completed_at=START, duration_ms=97),
    ]


def _write(path, events):
    path.write_text("".join(json.dumps(event) + "\n" for event in events))


def _convert(trial, events, *, expected_calls=("exec",)):
    agent = trial / "agent"
    path = agent / "sessions/2026/01/01" / f"rollout-2026-01-01T00-00-00-{SESSION}.jsonl"
    path.parent.mkdir(parents=True)
    _write(path, events)
    doc = Codex(logs_dir=agent).convert_trajectory(agent).to_json_dict()
    assert tuple(c["function_name"] for s in doc["steps"] for c in s.get("tool_calls", [])) == expected_calls
    (agent / "trajectory.json").write_text(json.dumps(doc))
    return doc, path


@pytest.mark.parametrize("asset,computed,expected", [(False, False, SEARCH), (False, True, SEARCH), (True, False, ASSET)])
def test_nested_lookup(tmp_path, asset, computed, expected):
    doc, _ = _convert(tmp_path, _rollout(_receipt(asset=asset), computed=computed))
    assert lookup_tools(tmp_path, "codex") == {expected}
    assert codex_call_names(tmp_path, doc) == {expected}


def test_completed_lookup_does_not_carry_over_to_a_later_prompt(tmp_path):
    events = _rollout(_receipt())
    later = "00000000-0000-4000-8000-000000000005"
    turn = {"turn_id": later, "root_turn_id": later}
    events.extend([
        _event("event_msg", type="task_started", **turn, started_at=START + 2),
        _event("turn_context", **turn, model="synthetic"),
        _user("New task", later),
        _event("event_msg", type="task_complete", **turn, started_at=START + 2, completed_at=START + 3),
    ])
    _convert(tmp_path, events)
    assert lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("result", [
    _result({"message": "Service unavailable"}, error=True),
    {"content": [{"type": "text", "text": "{"}], "isError": False},
], ids=["service-error", "malformed-json"])
def test_bad_sibling_does_not_erase_a_hit_in_the_same_exec(tmp_path, result):
    failed = _receipt(asset=True, result=result)
    doc, _ = _convert(tmp_path, _rollout(_receipt(), failed))
    assert lookup_tools(tmp_path, "codex") == {SEARCH}
    assert codex_call_names(tmp_path, doc) == {SEARCH, ASSET}


@pytest.mark.parametrize("changes", [
    {"status": "failed", "error": {"message": "Approval required"}},
    {"result": _result(HITS, error=True)},
    {"result": HITS},
    {"result": {"output": HITS}},
    {"result": _result({**HITS, "pages": []})},
    {"arguments": {"search_query": "sample"}},
    {"asset": True, "arguments": {**PAGE, "asset_id": "pages/other"}},
], ids=["denied", "isError", "bare-result", "output-envelope", "empty", "missing-question", "wrong-page"])
def test_attempt_is_not_proof(tmp_path, changes):
    doc, _ = _convert(tmp_path, _rollout(_receipt(**changes)))
    assert lookup_tools(tmp_path, "codex") == set()
    assert codex_call_names(tmp_path, doc) == {ASSET if changes.get("asset") else SEARCH}


@pytest.mark.parametrize("case", [
    "server", "method", "bad-id", "duplicate", "thread", "turn", "outside", "no-receipt",
    "item-session", "item-turn", "item-thread", "no-user", "history", "input", "output", "namespace", "output-turn",
])
def test_native_receipt_must_belong_to_the_current_exec(tmp_path, case):
    # Keep ATIF and the printed hit intact while changing only the native evidence.
    events = _rollout(_receipt())
    doc, path = _convert(tmp_path, events)
    meta, _, setup, _, user, call, event, reply, _ = (e["payload"] for e in events)
    item = event["item"]
    changes = {
        "server": (item, "server", SERVER + "-other"),
        "method": (item, "tool", "ontology_search_other"),
        "bad-id": (item, "id", "bad id"),
        "thread": (event, "thread_id", TURN),
        "turn": (event, "turn_id", SESSION),
        "item-session": (item, "session_id", TURN),
        "item-turn": (item, "turn_id", SESSION),
        "item-thread": (item, "thread_id", TURN),
        "history": (meta, "is_history", True),
        "input": (call, "input", call["input"] + " "),
        "output": (reply["output"][1], "text", "different"),
        "namespace": (call, "namespace", "other"),
        "output-turn": (reply[META], "turn_id", SESSION),
    }
    if case == "duplicate":
        events.insert(-2, events[-3])
    elif case == "outside":
        events.insert(-1, events.pop(-3))
    elif case == "no-receipt":
        events.pop(-3)
    elif case == "no-user":
        setup["role"] = user["role"] = "developer"
    else:
        target, key, value = changes[case]
        target[key] = value
    _write(path, events)
    assert lookup_tools(tmp_path, "codex") == set()
    if case in {"server", "method", "no-receipt"}:
        assert SEARCH not in (codex_call_names(tmp_path, doc) or set())


@pytest.mark.parametrize("case", ["missing", "missing-wrapper", "continued", "copied", "no-user"])
def test_native_hit_alone_cannot_supply_current_atif_proof(tmp_path, case):
    doc, _ = _convert(tmp_path, _rollout(_receipt()))
    path = tmp_path / "agent/trajectory.json"
    if case == "missing":
        path.unlink()
    else:
        if case == "missing-wrapper":
            doc["steps"].pop()
        elif case == "continued":
            doc["continued_trajectory_ref"] = "trajectory.cont-1.json"
        elif case == "copied":
            doc["steps"][-1]["is_copied_context"] = True
        elif case == "no-user":
            for step in doc["steps"]:
                if step["source"] == "user":
                    step["source"] = "system"
        path.write_text(json.dumps(doc))
    assert lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("case", ["native-missing", "native-empty", "native-changed", "atif-missing", "atif-changed"])
def test_setup_user_cannot_replace_the_matching_task_prompt(tmp_path, case):
    events = _rollout(_receipt())
    doc, path = _convert(tmp_path, events)
    if case.startswith("native"):
        if case == "native-missing":
            events.pop(4)  # Keep the environment before turn_context.
        else:
            events[4] = _user("" if case == "native-empty" else "Different task")
        _write(path, events)
    else:
        if case == "atif-missing":
            doc["steps"].pop(1)
            doc["steps"][1]["step_id"] = 2
        else:
            doc["steps"][1]["message"] = "Different task"
        (tmp_path / "agent/trajectory.json").write_text(json.dumps(doc))
    assert lookup_tools(tmp_path, "codex") == set()


@pytest.mark.parametrize("case,expected", [
    ("both", {SEARCH, ASSET}), ("aborted", set()), ("denied", {ASSET}), ("collision", set()),
])
def test_direct_search_and_nested_page_in_one_turn(tmp_path, case, expected):
    events = _rollout(_receipt(asset=True))
    direct_id = "exec-00000000-0000-4000-8000-000000000009"
    if case == "collision":
        events[-3]["payload"]["item"]["id"] = direct_id
    if case == "aborted":
        events[-1]["payload"]["type"] = "turn_aborted"
    denied = case in {"denied", "collision"}
    output = "Permission denied" if denied else "Wall time: 0.0100 seconds\nOutput:\n" + json.dumps(HITS)
    common = {"call_id": direct_id, META: {"turn_id": TURN}}
    events[5:5] = [
        _event("response_item", type="function_call", name="ontology_search", namespace="mcp__system_ai_genie_one_mcp",
               arguments=json.dumps(_receipt()["arguments"]), status="completed", **common),
        _event("response_item", type="function_call_output", output=output, **common),
    ]
    doc, _ = _convert(tmp_path, events, expected_calls=("ontology_search", "exec"))
    assert lookup_tools(tmp_path, "codex") == expected
    if expected:
        assert codex_call_names(tmp_path, doc) == {SEARCH, ASSET}


def test_native_results_require_consistent_mcp_blocks(tmp_path):
    events = _rollout(_receipt())
    _, path = _convert(tmp_path, events)
    item = events[-3]["payload"]["item"]
    item["result"]["structuredContent"] = HITS
    _write(path, events)
    assert lookup_tools(tmp_path, "codex") == {SEARCH}
    for malformed in (
        {"content": [HITS]}, {"content": [json.dumps(HITS)]}, {"content": [{"output": HITS}]},
        {"structuredContent": {"output": HITS}}, {"structuredContent": json.dumps(HITS)},
        {**_result(HITS), "structuredContent": {**HITS, "pages": []}},
        {**_result(HITS), "metadata": {"type": "error", "message": "Permission denied"}},
        {**_result(HITS), "_meta": {"isError": True}},
    ):
        item["result"] = malformed
        _write(path, events)
        assert not lookup_tools(tmp_path, "codex"), malformed.keys()


def test_mixed_direct_proof_cannot_cross_the_native_turn(tmp_path):
    from copy import deepcopy

    denied = _receipt(asset=True, status="failed", error={"message": "Permission denied"})
    events = _rollout(denied)
    direct = {"call_id": "call_direct", META: {"turn_id": TURN}}
    events[5:5] = [
        _event("response_item", type="function_call", namespace="mcp__system_ai_genie_one_mcp",
               name="ontology_search", arguments=json.dumps(_receipt()["arguments"]), **deepcopy(direct)),
        _event("response_item", type="function_call_output", output=_result(HITS)["content"], **direct),
    ]
    _, path = _convert(tmp_path, events, expected_calls=("ontology_search", "exec"))
    assert lookup_tools(tmp_path, "codex") == {SEARCH}
    for index, key, value in ((1, "thread_id", TURN), (-1, "thread_id", TURN),
                              (5, META, {"turn_id": SESSION}), (6, META, {"turn_id": TURN, "is_replay": True})):
        changed = deepcopy(events)
        changed[index]["payload"][key] = value
        _write(path, changed)
        assert not lookup_tools(tmp_path, "codex"), (index, key)
    events.append(events.pop(6))
    _write(path, events)
    assert not lookup_tools(tmp_path, "codex")


def test_bounded_direct_lookup_also_requires_the_fresh_matching_task(tmp_path):
    events = _rollout(_receipt())
    call = {"call_id": "call_direct", META: {"turn_id": TURN}}
    events[5:-1] = [
        _event("response_item", type="function_call", namespace="mcp__system_ai_genie_one_mcp",
               name="ontology_search", arguments=json.dumps(_receipt()["arguments"]), status="completed", **call),
        _event("response_item", type="function_call_output", output=_result(HITS)["content"], **call),
    ]
    _, path = _convert(tmp_path, events, expected_calls=("ontology_search",))
    assert lookup_tools(tmp_path, "codex") == {SEARCH}
    replay = _user("Find sample")
    replay["payload"][META]["is_replay"] = True
    for messages in ([], [_user("Different task")], [_user("Find sample", SESSION)], [replay]):
        _write(path, events[:4] + messages + events[5:])
        assert not lookup_tools(tmp_path, "codex")


def _with_catalog():
    # Reduced from a disconnected Codex 0.166.0 rollout. This is a tool
    # declaration emitted by the client, never a string in a user message.
    events = _rollout(_receipt(), computed=True)
    functions = {"type": "namespace", "name": "functions", "tools": [{"type": "custom", "name": "exec"}]}
    events.insert(2, _event("response_item", type="additional_tools", role="developer", tools=[functions]))
    return events


def test_declared_code_mode_accepts_optional_wrapper_fields_but_still_requires_the_actual_mcp_result(tmp_path):
    from cap_harbor.lookup_observations import inspect_observations

    for index, (namespace, status) in enumerate(((None, True), ("", True), ("functions", False), (None, False))):
        trial = tmp_path / str(index)
        events = _with_catalog()
        wrapper = events[-4]["payload"]
        if namespace is None:
            del wrapper["namespace"]
        else:
            wrapper["namespace"] = namespace
        if not status:
            del wrapper["status"]
        doc, path = _convert(trial, events)
        assert lookup_tools(trial, "codex") == codex_call_names(trial, doc) == {SEARCH}
        counts = inspect_observations(trial)
        assert counts["verified"] == counts["exec_declaration"] == counts["nested_search_reply"] == 1
        assert "exec_request_mismatch" not in counts
        assert counts.get("exec_namespace_absent", 0) == int(namespace is None)
        assert counts.get("exec_namespace_empty", 0) == int(namespace == "")
        assert counts.get("exec_status_absent", 0) == int(not status)
        events[-3]["payload"]["item"]["status"] = "failed"
        _write(path, events)
        assert not lookup_tools(trial, "codex")
        assert "verified" not in inspect_observations(trial)


def test_omitted_namespace_needs_one_unambiguous_native_declaration(tmp_path):
    from copy import deepcopy

    original = _with_catalog()
    del original[-4]["payload"]["namespace"]
    _, path = _convert(tmp_path, original)
    for change in ("absent", "duplicate", "late", "wrong-role", "wrong-namespace", "wrong-kind", "ambiguous",
                   "bad-output", "bad-status", "missing-status", "explicit-other"):
        events = deepcopy(original)
        catalog = events[2]["payload"]
        if change == "absent":
            del events[2]
        elif change == "duplicate":
            events.insert(2, events[2])
        elif change == "late":
            events.insert(-1, events.pop(2))
        elif change == "wrong-role":
            catalog["role"] = "assistant"
        elif change == "wrong-namespace":
            catalog["tools"][0]["name"] = "elsewhere"
        elif change == "wrong-kind":
            catalog["tools"][0]["tools"][0]["type"] = "function"
        elif change == "ambiguous":
            catalog["tools"].append({**catalog["tools"][0], "name": "other"})
        elif change == "bad-output":
            events[-2]["payload"]["namespace"] = "other"
        elif change == "bad-status":
            events[-4]["payload"]["status"] = "failed"
        elif change == "missing-status":
            del events[-4]["payload"]["status"]
        else:
            events[-4]["payload"]["namespace"] = "other"
        _write(path, events)
        assert not lookup_tools(tmp_path, "codex"), change


def test_declaration_provenance_and_diagnostic_counts_agree(tmp_path):
    from copy import deepcopy
    from cap_harbor.lookup_observations import inspect_observations

    original = _with_catalog()
    del original[-4]["payload"]["namespace"]
    doc, path = _convert(tmp_path, original)
    for change in ("replayed", "turn", "thread", "session", "early", "after-task", "three"):
        events = deepcopy(original)
        metadata = {"replayed": {"is_replay": True}, "turn": {"turn_id": SESSION},
                    "thread": {"thread_id": TURN}, "session": {"session_id": TURN}}
        if change == "early":
            events.insert(1, events.pop(2))
        elif change == "after-task":
            events.insert(5, events.pop(2))
        elif change == "three":
            events[2:3] = [events[2]] * 3
        else:
            events[2]["payload"][META] = metadata[change]
        _write(path, events)
        counts = inspect_observations(tmp_path)
        assert "verified" not in counts and "exec_declaration" not in counts
        assert counts["exec_declaration_rejected"] == (3 if change == "three" else 1)
        assert counts["exec_request_mismatch"] == counts["exec_namespace_rejected"] == 1
    _write(path, original[:-1] + original[-4:])
    counts = inspect_observations(tmp_path)
    assert "verified" not in counts and counts["exec_request_mismatch"] == counts["exec_id_reused"] == 1
    _write(path, original)
    doc["steps"][-1]["extra"]["tool_call_details"]["call_1"]["status"] = "failed"
    (tmp_path / "agent/trajectory.json").write_text(json.dumps(doc))
    counts = inspect_observations(tmp_path)
    assert "verified" not in counts and counts["exec_status_rejected"] == 1
