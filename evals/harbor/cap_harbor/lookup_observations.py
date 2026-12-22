"""Counts for an already authorized Codex trial. Only lookup_tools establishes verification.

search_calls and asset_calls count ATIF request records bearing those names, including
failed attempts. Native request counts are independent observations, never additive to ATIF.
Native comparisons use the ATIF session ID and discard earlier candidates at each fresh
user prompt. An exact native frame match alone says nothing about the reply schema.
Code-mode item counts are local observations, even for an untrusted turn. Only verified
trial counts below incorporate the production session, turn and wrapper checks.
"""

from __future__ import annotations

import re
from collections import Counter
from pathlib import Path

from cap_harbor import ontology_lookup as reader

OBSERVATION_CODES = frozenset({
    "verified", "atif_unreadable", "native_session_unknown", "atif_schema_rejected", "atif_model_rejected", "atif_agent_rejected",
    "atif_session_rejected", "atif_history", "fresh_users", "fresh_assistants", "stale_steps",
    "llm_count_missing", "llm_count_rejected", "outside_current_turn", "other_calls", "bare_names", "qualified_names",
    "search_calls", "asset_calls", "request_missing", "call_id_rejected", "arguments_rejected",
    "request_mismatch", "reply_missing", "reply_ambiguous", "reply_linked", "framed_replies",
    "reply_schema_ok", "reply_shape_rejected", "frame_rejected", "no_page_hits", "asset_page_mismatch", "auth_error",
    "service_error", "reply_error", "atif_pair_matched", "atif_pair_rejected", "native_unavailable", "native_present",
    "native_metadata_rejected", "native_history", "native_request_missing", "native_request_mismatch",
    "native_search_requests", "native_asset_requests", "native_request_unlinked", "native_arguments_rejected",
    "native_namespace_ok", "native_namespace_rejected", "native_output_missing", "native_output_rejected",
    "native_output_matched", "native_unexpected_event", "inspection_incomplete", "atif_step_rejected", "native_malformed",
    "atif_exec", "native_exec", "exec_request_mismatch", "exec_output_mismatch", "exec_output_matched",
    "exec_declaration", "exec_declaration_rejected", "exec_namespace_absent", "exec_namespace_empty",
    "exec_namespace_rejected", "exec_status_absent", "exec_status_rejected", "exec_unlinked",
    "exec_id_reused", "exec_turn_absent", "exec_turn_mismatch", "exec_input_mismatch",
    "nested_mcp", "nested_other_server", "nested_other_tool", "nested_domains", "nested_search", "nested_asset",
    "nested_outside_exec", "nested_binding_mismatch", "nested_arguments_rejected", "nested_failed",
    "nested_search_reply", "nested_asset_reply", "nested_reply_rejected", "verified_search_trials", "verified_asset_trials",
})
_BAD = (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError)
_AUTH = re.compile(r"\b(?:unauthenticated|unauthorized|forbidden|(?:access|permission)[ _-]denied|"
                   r"authentication (?:failed|required)|(?:do not|don't) have permission)\b", re.I)
_SERVICE = re.compile(r"\b(?:unavailable|timed? out|timeout|rate[ _]limit|too many requests|"
                      r"resource_exhausted|deadline_exceeded|internal[ _](?:server )?error|bad gateway)\b", re.I)
_STATUS = re.compile(r"\b(?:HTTP(?:/[0-9.]+)?(?: status)?|status(?:[ _]code)?)\s*[:=]?\s*(401|403|429|5[0-9]{2})\b", re.I)


def _decoded(value, parse=reader._parse):
    try:
        return parse(value)
    except _BAD:
        return None


def _failed_reply(value, depth=0):
    """Classify diagnostics only in a rejected response, never search page contents for error words."""
    if depth > 8:
        return None
    if isinstance(value, list):
        value = value[0] if value else None
    if isinstance(value, dict):
        for key in ("error_code", "code", "status_code", "statusCode", "status"):
            code = value.get(key)
            if isinstance(code, (str, int)) and re.fullmatch(r"401|403|429|5[0-9]{2}", str(code)):
                return "auth_error" if str(code) in ("401", "403") else "service_error"
        for key in ("error", "errors", "error_code", "code", "status_code", "statusCode", "status",
                    "message", "error_message", "text", "metadata", *reader._WRAPPERS):
            if key in value and (reason := _failed_reply(value[key], depth + 1)):
                return reason
        if not reader._ok(value) or value.get("type") == "error":
            return "reply_error"
        if value.get("pages") == [] and value.get("errors") == []:
            return "no_page_hits"
    if isinstance(value, (str, int)):
        text = str(value).strip()
        if text.startswith(("{", "[")):
            return _failed_reply(_decoded(text), depth + 1)
        prefix = text[:2048]
        if "Wall time:" in prefix:
            # A text error may follow the header. Never search a misframed JSON body for error words.
            _, separator, body = prefix.partition("\nOutput:\n")
            if not separator or body.lstrip().startswith(("{", "[")):
                return "frame_rejected"
            prefix = body
        if status := _STATUS.search(prefix):
            return "auth_error" if status[1] in ("401", "403") else "service_error"
        if _AUTH.search(prefix):
            return "auth_error"
        if _SERVICE.search(prefix):
            return "service_error"
        if reader._ERROR.search(prefix):
            return "reply_error"
        if "Wall time:" in text[:2048]:
            return "frame_rejected"
    return None


def _reply(extra, call, result, search, counts):
    counts["reply_linked"] += 1
    content = result.content
    if isinstance(content, list):
        content = [part.text if part.type == "text" else None for part in content]
    frame = None
    if isinstance(content, str) and (header := reader._CODEX_OUTPUT.match(content)):
        counts["framed_replies"] += 1
        frame, content = content, content[header.end():]
    try:
        matched = reader._matched("codex", extra, call, result, {})
    except _BAD:
        matched = None
    counts["atif_pair_matched" if matched else "atif_pair_rejected"] += 1
    data = matched or _decoded(content, reader._payload)
    if data and ("pages" in data) == search:
        counts["reply_schema_ok"] += 1
        if not search and data["asset_id"] != call.arguments.get("asset_id"):
            counts["asset_page_mismatch"] += 1
    else:
        counts[_failed_reply(content) or "reply_shape_rejected"] += 1
    return data, frame


def _arguments(args, search):
    if not isinstance(args, dict):
        return False
    if not search:
        return (args.keys() == {"asset_id", "asset_type"} and args["asset_type"] == "knowledge_page"
                and isinstance(args["asset_id"], str) and re.fullmatch(r"pages/[^\s/]+", args["asset_id"]) is not None)
    limit = args.get("max_results", 1)
    return (not args.keys() - {"user_question", "search_query", "max_results"} and type(limit) is int and 1 <= limit <= 20
            and all(isinstance(args.get(k), str) and args[k].strip() for k in ("user_question", "search_query")))


def _steps(raw, counts):
    # A broken root or dangling reply reference need not hide independently valid steps.
    from harbor.models.trajectories import Step, Trajectory

    try:
        yield from Trajectory.model_validate(raw, strict=True).steps
    except _BAD:
        counts["atif_model_rejected"] = 1
        if isinstance(raw.get("steps"), list):
            for step in raw["steps"]:
                try:
                    yield Step.model_validate(step, strict=True)
                except _BAD:
                    counts["atif_step_rejected"] += 1


def _calls(steps, session, counts, wrappers):
    calls, seen = {}, set()
    current = False
    for step in steps:
        extra = step.extra or {}
        fresh = not step.is_copied_context and reader._fresh(extra) and extra.get("session_id", session) == session
        if not fresh:
            counts["stale_steps"] += 1
        elif step.source == "user":
            counts["fresh_users"] += 1
            counts["outside_current_turn"] += len(calls)
            calls.clear()
            current = True
        elif step.source == "agent":
            counts["fresh_assistants"] += 1
        if step.source == "agent" and step.llm_call_count != 1:
            counts["llm_count_missing" if step.llm_call_count is None else "llm_count_rejected"] += 1

        results = step.observation.results if step.observation else []
        replies = {r.source_call_id: r for r in results}
        if len(replies) != len(results) or None in replies:
            counts["reply_ambiguous"] += 1
        for call in step.tool_calls or ():
            name, cid, args = call.function_name, call.tool_call_id, call.arguments
            if not reader._ID.fullmatch(cid) or cid in seen:
                counts["call_id_rejected"] += 1
                continue
            seen.add(cid)
            if name == "exec":
                counts["atif_exec"] += 1
                detail = (extra.get("tool_call_details") or {}).get(cid, {})
                wrappers[cid] = (extra.get("codex_turn_id"), args.get("input"), getattr(replies.get(cid), "content", None),
                                 "status" in detail, detail.get("status", "completed") == "completed")
                continue
            if name not in reader._CODEX:
                counts["other_calls"] += 1
                continue
            search = reader._CODEX[name] == reader._TOOLS["ontology_search"]
            counts["bare_names" if name in reader._TOOLS else "qualified_names"] += 1
            details = extra.get("tool_call_details")
            detail = details.get(cid) if isinstance(details, dict) else None
            if isinstance(detail, dict) and detail.get("item_type") == "function_call":
                counts["search_calls" if search else "asset_calls"] += 1
                if _decoded(detail.get("raw_arguments")) != args:
                    counts["request_mismatch"] += 1
            else:
                counts["request_missing"] += 1
            if not _arguments(args, search):
                counts["arguments_rejected"] += 1
            result = replies.get(cid)
            if result:
                data, frame = _reply(extra, call, result, search, counts)
            else:
                counts["reply_missing"] += 1
                data = frame = None
            calls[cid] = (name, args, data, frame)
    if not current:
        counts["outside_current_turn"] += len(calls)
    return calls


def _nested_item(p, session, pending, counts):
    item = p["item"]
    counts["nested_mcp"] += 1
    if not pending:
        counts["nested_outside_exec"] += 1
    if p.get("thread_id") != session or len(pending) != 1 or p.get("turn_id") != next(iter(pending.values())):
        counts["nested_binding_mismatch"] += 1
    if item.get("server") != reader._SERVER:
        counts["nested_other_server"] += 1
        return
    tool = item.get("tool")
    if tool not in reader._TOOLS:
        counts["nested_domains" if tool == "ontology_list_domains" else "nested_other_tool"] += 1
        return
    search = tool == "ontology_search"
    counts["nested_search" if search else "nested_asset"] += 1
    reply = item.get("result")
    if not _arguments(item.get("arguments"), search):
        counts["nested_arguments_rejected"] += 1
    if (item.get("status") != "completed" or not reader._ok(item)
            or not isinstance(reply, dict) or not reader._ok(reply)):
        counts["nested_failed"] += 1
        counts[_failed_reply(item.get("error") or reply) or "reply_error"] += 1
    elif reader._nested_reply(item):
        counts["nested_search_reply" if search else "nested_asset_reply"] += 1
    else:
        counts["nested_reply_rejected"] += 1
        counts[_failed_reply(reply) or "reply_shape_rejected"] += 1


def _exec_request(item, declared, wrappers, pending, seen_exec, counts):
    counts["native_exec"] += 1
    cid = item.get("call_id")
    turn = (item.get(reader._TURN_META) or {}).get("turn_id")
    if "namespace" not in item:
        counts["exec_namespace_absent"] += 1
    elif item["namespace"] == "":
        counts["exec_namespace_empty"] += 1
    if "status" not in item:
        counts["exec_status_absent"] += 1
    errors = []
    if not reader._exec_source(item, declared):
        errors.append("exec_namespace_rejected")
    if not turn:
        errors.append("exec_turn_absent")
    if cid in seen_exec:
        errors.append("exec_id_reused")
    seen_exec.add(cid)
    if cid not in wrappers:
        errors.append("exec_unlinked")
    else:
        expected_turn, code, _, has_status, ok = wrappers[cid]
        if turn != expected_turn:
            errors.append("exec_turn_mismatch")
        if item.get("input") != code:
            errors.append("exec_input_mismatch")
        if (not ok or ("status" in item) != has_status or (not has_status and not declared)
                or item.get("status", "completed") != "completed"):
            errors.append("exec_status_rejected")
    if errors:
        counts.update(errors)
        counts["exec_request_mismatch"] += 1
    pending[cid] = turn


def _native(agent, session, calls, counts, wrappers):
    """One bounded scan of the original for the ATIF session, even if another check failed."""
    requests, outputs, pending = {}, set(), {}
    current = declared = catalog_closed = False
    active_turn = None
    seen_exec = set()
    for index, event in enumerate(reader._events(agent / "sessions", session)):
        counts["native_present"] = 1
        kind, item = event["type"], event["payload"]
        if not isinstance(kind, str) or not isinstance(item, dict):
            raise ValueError
        if not all(reader._fresh(m) for m in (event, item)):
            counts["native_history"] = 1
        if any(m.get("session_id", session) != session for m in (event, item)):
            counts["native_metadata_rejected"] = 1
        if index == 0 or kind == "session_meta":
            if (index or kind != "session_meta" or item.get("id") != session
                    or item.get("thread_source", "user") != "user" or item.get("source", "exec") not in ("exec", "cli")):
                counts["native_metadata_rejected"] = 1
        if kind == "event_msg" and item.get("type") == "task_started":
            active_turn = item.get("turn_id")
        if kind == "turn_context" or (kind == "response_item" and item.get("type") != "additional_tools"):
            catalog_closed = True
        if kind == "event_msg" and item.get("type") in ("task_complete", "turn_complete", "turn_aborted"):
            active_turn = None
        if (kind == "event_msg" and item.get("type") == "item_completed"
                and (item.get("item") or {}).get("type") == "McpToolCall"):
            _nested_item(item, session, pending, counts)
        if kind != "response_item":
            continue
        op = item["type"]
        if op == "additional_tools":
            declared = (not catalog_closed and not declared and not counts["exec_declaration_rejected"]
                        and reader._declares_exec(event, session, active_turn))
            if declared:
                counts["exec_declaration"] = 1
            else:
                counts["exec_declaration_rejected"] += 1 + counts.pop("exec_declaration", 0)
        if op == "message" and item.get("role") == "user":
            if requests:
                counts["native_history"] = 1
            current = True
        cid = item.get("call_id")
        named, ns = item.get("name"), item.get("namespace")
        if op == "custom_tool_call" and named == "exec":
            _exec_request(item, declared, wrappers, pending, seen_exec, counts)
        elif op == "custom_tool_call_output" and cid in pending:
            turn = pending.pop(cid)
            text = _decoded(item.get("output"), reader._wrapped_text)
            matched = (cid in wrappers and text and text == wrappers[cid][2]
                       and (item.get(reader._TURN_META) or {}).get("turn_id") == turn)
            counts["exec_output_matched" if matched else "exec_output_mismatch"] += 1
        if op == "function_call" and isinstance(named, str) and named in reader._CODEX:
            search = reader._CODEX[named] == reader._TOOLS["ontology_search"]
            counts["native_search_requests" if search else "native_asset_requests"] += 1
            valid = (isinstance(ns, str) and ns in reader._CODEX_NS) if named in reader._TOOLS else ns is None
            counts["native_namespace_ok" if valid else "native_namespace_rejected"] += 1
            native_args = _decoded(item.get("arguments"))
            if not _arguments(native_args, search):
                counts["native_arguments_rejected"] += 1
            if not isinstance(cid, str) or cid not in calls:
                counts["native_request_unlinked"] += 1
        else:
            native_args = None
        if not isinstance(cid, str) or cid not in calls:
            continue
        name, args, data, frame = calls[cid]
        ok = current and reader._ok(event) and reader._ok(item) and item.get("role", "assistant") == "assistant"
        if op == "function_call":
            if not ok or cid in requests or named != name or native_args != args:
                counts["native_request_mismatch"] += 1
            requests[cid] = ns
        elif op == "function_call_output":
            ns = requests.get(cid)
            output = item.get("output")
            same = output == frame if frame else data is not None and _decoded(output, reader._payload) == data
            if (ok and same and cid in requests and cid not in outputs and item.get("name", name) == name
                    and item.get("namespace", ns) == ns):
                counts["native_output_matched"] += 1
            else:
                counts["native_output_rejected"] += 1
            outputs.add(cid)
        else:
            counts["native_unexpected_event"] += 1
    counts["native_request_missing"] += len(calls.keys() - requests.keys())
    counts["native_output_missing"] += len(calls.keys() - outputs)


def inspect_observations(trial: Path) -> dict[str, int]:
    """Return sparse independent stage counts. Attempt counts include failed requests, never orphan replies."""
    counts = Counter()
    agent = trial / "agent"
    try:
        if trial.is_symlink() or agent.is_symlink():
            return {"atif_unreadable": 1}
        verified = set() if (agent / "sessions").is_symlink() else reader.lookup_tools(trial, "codex")
        if verified:
            counts["verified"] = 1
            if reader._TOOLS["ontology_search"] in verified:
                counts["verified_search_trials"] = 1
            if reader._TOOLS["ontology_get_asset_info"] in verified:
                counts["verified_asset_trials"] = 1
        text = reader._read(agent / "trajectory.json")
        if text.count(",") > 100_000:
            raise ValueError
        raw = reader._parse(text)
        if not isinstance(raw, dict):
            raise ValueError
    except _BAD:
        return {**counts, "atif_unreadable": 1, "native_session_unknown": 1}
    if raw.get("schema_version") != "ATIF-v1.7":
        counts["atif_schema_rejected"] = 1
    session = raw.get("session_id")
    valid_id = isinstance(session, str) and reader._ID.fullmatch(session)
    if not valid_id or raw.get("trajectory_id") not in (None, session):
        counts["atif_session_rejected"] = 1
    agent_info = raw.get("agent")
    if not isinstance(agent_info, dict) or agent_info.get("name") != "codex":
        counts["atif_agent_rejected"] = 1
    if raw.get("continued_trajectory_ref") is not None or any(
        not reader._fresh(m["extra"]) for m in (raw, agent_info) if isinstance(m, dict) and isinstance(m.get("extra"), dict)
    ):
        counts["atif_history"] = 1
    wrappers = {}
    try:
        calls = _calls(_steps(raw, counts), session, counts, wrappers)
    except _BAD:
        counts["inspection_incomplete"] = 1
        calls = {}
    if valid_id:
        try:
            _native(agent, session, calls, counts, wrappers)
        except _BAD:
            counts["native_malformed" if counts["native_present"] else "native_unavailable"] = 1
    else:
        counts["native_session_unknown"] = 1
    return {key: counts[key] for key in OBSERVATION_CODES if counts[key]}
