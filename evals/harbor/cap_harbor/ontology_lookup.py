"""Invocation evidence for the isolated Studio Ontology study, never a score or an answer check."""

from __future__ import annotations

import json
import os
import re
import stat
from pathlib import Path

from cap_harbor.arms import ONTOLOGY_SERVER

_SERVER = ONTOLOGY_SERVER.replace(".", "-")
_NAMESPACE = f"mcp__{_SERVER}"
_NORMALIZED = _NAMESPACE.replace("-", "_")
_CODEX_NS = {base + suffix for base in (_NAMESPACE, _NORMALIZED) for suffix in ("", "__")}
_TOOLS = {name: f"{_NAMESPACE}__{name}" for name in ("ontology_search", "ontology_get_asset_info")}
_CANONICAL = {tool: tool for tool in _TOOLS.values()}
_CODEX = _CANONICAL | _TOOLS | {f"{_NORMALIZED}__{name}": tool for name, tool in _TOOLS.items()}
# Codex 0.166.0 emits this exact prefix on a successful MCP output. Harbor
# 0.26 retains the whole string. Never search arbitrary prose for JSON.
_CODEX_OUTPUT = re.compile(r"\AWall time: [0-9]{1,6}\.[0-9]{4} seconds\nOutput:\n(?=[{\[])")
_WRAPPERS = ("structuredContent", "content", "output", "result")
_MAX_BYTES = 8 * 1024 * 1024
_ID = re.compile(r"[A-Za-z0-9_:-]{1,256}")
_ERROR = re.compile(
    r"(?im)^[ \t]*(?:\[error\]|(?:mcp |tool call |tool |server )?error\b|failed\b|failure\b|exception\b|"
    r"(?:mcp )?tool (?:call |execution )?failed\b|mcp tool error\b|permission_denied\b|"
    r"rejected\b|invalid arguments\b|traceback\b|unauthorized\b|forbidden\b|access denied\b|permission denied\b|"
    r"you (?:do not|don't) have permission\b|timed? out\b|timeout\b|"
    r"(?:http\S* )?[45][0-9]{2}\b|tool_use_error|<tool_use_error>)"
)


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _invalid(_):
    raise ValueError


def _parse(text):
    return json.loads(text, object_pairs_hook=_unique, parse_constant=_invalid)


def _read(path: Path) -> str:
    # Never follow a task-provided link or block on a pipe. Check the opened file too.
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1 or not 0 < info.st_size <= _MAX_BYTES:
            raise ValueError
        data = stream.read(_MAX_BYTES + 1)
        if len(data) != info.st_size:
            raise ValueError
        return data.decode("utf-8")


def _fresh(meta: dict) -> bool:
    return all(meta.get(key, False) is False for key in (
        "is_sidechain", "isSidechain", "is_copied_context", "is_past", "is_past_context",
        "is_preexisting_context", "is_continuation", "is_history", "is_subagent", "is_replay",
        "past", "continuation", "copied_context",
    )) and not any(meta.get(key) is not None for key in (
        "agent_id", "agentId", "agent_path", "parent_thread_id", "subagent_history_start_ordinal",
        "forked_from_id", "continued_trajectory_ref", "continuation_index", "load_trajectory", "source_trial",
        "past_steps", "past_context", "continued_from", "parent_session_id",
    ))


def _ok(meta: dict) -> bool:
    return (
        _fresh(meta)
        and all(meta.get(key, False) is False for key in (
            "tool_use_is_error", "tool_result_is_error", "is_error", "isError", "interrupted", "failed", "rejected",
        ))
        and not any(key in meta for key in ("error", "error_code", "error_message"))
        and not any(meta.get(key) for key in ("stderr", "exit_code", "exitCode"))
        and meta.get("errors", []) == []
        and meta.get("ok", True) is True
        and meta.get("success", True) is True
        and meta.get("status", "completed") in ("completed", "success", "ok", "succeeded")
        and not any(re.fullmatch("[45][0-9]{2}", str(meta.get(k))) for k in ("code", "status_code", "statusCode"))
    )


def _payload(value, depth=0, *, completion_only=False):
    """Unwrap only JSON MCP replies. Diagnostics and metadata never supply the data."""
    if depth > 8 or not value:
        return None
    if isinstance(value, str):
        text = value.strip()
        return _payload(_parse(text), depth + 1, completion_only=completion_only) if text.startswith(("{", "[")) else None
    if isinstance(value, list):
        return _payload(value[0], depth + 1, completion_only=completion_only) if len(value) == 1 else None
    if not isinstance(value, dict) or not _ok(value) or not _ok(value.get("metadata", {})) or "message" in value:
        return None
    fields = [key for key in _WRAPPERS if key in value]
    if "type" in value:
        if fields or value["type"] not in ("text", "output_text", "input_text") or not isinstance(value.get("text"), str):
            return None
        return _payload(value["text"], depth + 1, completion_only=completion_only)
    if fields:
        parts = [_payload(value[key], depth + 1, completion_only=completion_only) for key in fields]
        return parts[0] if all(part == parts[0] for part in parts) else None
    # Managed structuredContent may retain null optional fields that its text
    # copy omits. Validate both, then compare the fields identifying the reply.
    if "pages" in value:
        pages = value["pages"]
        # A controlled comparison may deliberately have no modeled page on
        # one side. Carry an exact, completed no-match through all native
        # consistency checks. It can never stand for a successful retrieval.
        if completion_only and value == {"pages": [], "errors": [], "snippets": []}:
            return {"pages": []}
        if (value.get("errors") != [] or not isinstance(value.get("snippets"), list)
                or not all(isinstance(s, dict) and _ok(s) for s in value["snippets"])
                or not isinstance(pages, list) or not pages or "asset_id" in value):
            return None
        for page in pages:
            description = page.get("description")
            if (not _ok(page) or not re.fullmatch(r"pages/[^\s/]+", page["name"]) or not _text(page.get("display_name"))
                    or (description is not None and (not isinstance(description, str) or _ERROR.search(description)))):
                return None
        return {"pages": [(p["name"], p["display_name"], p.get("description")) for p in pages]}
    page = value.get("knowledge_page")
    # The request enum is lower case. Gateway responses can use the wire enum.
    if (value.get("asset_type") in ("knowledge_page", "KNOWLEDGE_PAGE") and re.fullmatch(r"pages/[^\s/]+", value["asset_id"])
            and isinstance(page, dict) and _ok(page) and _text(page.get("body"))):
        return {"asset_id": value["asset_id"], "body": page["body"]}
    return None


def _consistent(meta, data):
    """An optional native copy of the reply must agree. Metadata alone is never evidence."""
    if isinstance(meta, dict) and not any(key in meta for key in _WRAPPERS):
        return _ok(meta) and meta.get("type") != "error" and "message" not in meta
    return _payload(meta, completion_only=data == {"pages": []}) == data


def _text(value):
    return isinstance(value, str) and value.strip().lower() not in ("", "null", "none", "false") and not _ERROR.search(value)


def _events(sessions: Path, session: str, *, claude=False):
    """Read one bounded lead transcript, never a sibling session or a subagent."""
    layout = ("projects", ".+") if claude else (r"\d{4}", r"\d{2}", r"\d{2}")
    found = None
    pending = [(sessions, 0)]
    entries = 0
    while pending:
        directory, depth = pending.pop()
        if directory.is_symlink():
            raise ValueError
        with os.scandir(directory) as children:
            for item in children:
                entries += 1
                if entries > 128 or item.is_symlink():
                    raise ValueError
                if depth < len(layout):
                    if re.fullmatch(layout[depth], item.name):
                        pending.append((Path(item.path), depth + 1))
                    continue
                matched = item.name == f"{session}.jsonl" if claude else (
                    item.name.startswith("rollout-") and item.name.endswith(f"-{session}.jsonl"))
                if matched:
                    if found is not None:
                        raise ValueError
                    found = Path(item.path)
    if found is None:
        raise ValueError
    lines = _read(found).split("\n", 32768)
    if len(lines) > 32768 or not lines[0]:
        raise ValueError
    for line in lines:
        if line:
            yield _parse(line)


def _claude_names(agent: Path, session: str, calls: dict) -> set[str]:
    # Harbor merges project and subagent transcripts by call ID. ATIF keeps
    # the request's identity but drops the replying event's identity.
    seen, answered = set(), set()
    for event in _events(agent / "sessions", session, claude=True):
        message = event.get("message", {})
        blocks = message.get("content")
        if not isinstance(blocks, list):
            continue
        for block in blocks:
            if not isinstance(block, dict) or block.get("type") not in ("tool_use", "tool_result"):
                continue
            request = block["type"] == "tool_use"
            cid = block.get("id") if request else block.get("tool_use_id")
            if cid not in calls:
                continue
            name, args, data = calls[cid]
            role = "assistant" if request else "user"
            if (event["type"] != role or message["role"] != role or event["sessionId"] != session
                    or event["isSidechain"] is not False or not all(_ok(m) for m in (event, message, block))):
                raise ValueError
            if request:
                if cid in seen or block["name"] != name or block["input"] != args:
                    raise ValueError
                seen.add(cid)
            else:
                if (cid not in seen or cid in answered or block.get("name", name) != name
                        or _payload(block["content"], completion_only=data == {"pages": []}) != data
                        or not _consistent(event.get("toolUseResult", {}), data)):
                    raise ValueError
                answered.add(cid)
    return {name for name, _, _ in calls.values()} if answered == calls.keys() else set()


_TURN_META = "internal_chat_message_metadata_passthrough"


def _belongs(record, session, turn):
    return (_fresh(record) and record.get("session_id", session) == session and record.get("thread_id", session) == session
            and record.get("turn_id", turn) == turn and record.get("root_turn_id", turn) == turn)


def _match_prompt(payload, step, session, turn):
    """Match Codex user messages to Harbor, including the separate setup context."""
    blocks = payload["content"]
    meta = payload[_TURN_META]
    extra = step.extra or {}
    if (step.is_copied_context or not _ok(extra) or not _belongs(extra, session, turn)
            or meta["turn_id"] != turn or not _ok(meta) or not _belongs(meta, session, turn)
            or not isinstance(blocks, list) or not all(b["type"] == "input_text" and _ok(b) for b in blocks)):
        raise ValueError
    prompt = "".join(b["text"] for b in blocks)
    if prompt != step.message or not prompt.strip():
        raise ValueError
    return not prompt.lstrip().startswith("<environment_context>")


def _codex_session(agent: Path, doc):
    """The one fresh lead rollout. Validate the entire stream, even after a match."""
    session = doc.session_id
    prompts = [step for step in doc.steps if step.source == "user"]
    user_index = 0
    turn = None
    ended = called = context = current = False
    for index, event in enumerate(_events(agent / "sessions", session)):
        kind, payload = event["type"], event["payload"]
        if (not isinstance(kind, str) or not isinstance(payload, dict)
                or any(not _fresh(m) or m.get("session_id", session) != session for m in (event, payload))):
            raise ValueError
        if index == 0:
            if (kind != "session_meta" or payload["id"] != session
                    or payload.get("thread_source", "user") != "user"
                    or payload.get("source", "exec") not in ("exec", "cli")):
                raise ValueError
        elif kind == "session_meta":
            raise ValueError
        # Older direct-call rollouts lack turn markers. Once the native
        # stream declares them, neither path can cross or ignore them.
        op = payload.get("type")
        if kind == "event_msg" and op in ("task_started", "turn_started"):
            if turn or called or not _ID.fullmatch(payload["turn_id"]) or not _ok(payload) or not _ok(event):
                raise ValueError
            turn = payload["turn_id"]
            attr = payload.get("turn_attribution", {})
            if (not _belongs(attr, session, turn) or attr.get("parent_turn_id") is not None
                    or attr.get("initiating_agent_path") is not None
                    or any((s.extra or {}).get("codex_turn_id") != turn for s in doc.steps if s.tool_calls)):
                raise ValueError
        elif kind == "event_msg" and op in ("task_complete", "turn_complete", "turn_aborted"):
            if (ended or not turn or op == "turn_aborted" or payload["turn_id"] != turn
                    or not _ok(payload) or not _ok(event)):
                raise ValueError
            ended = True
        elif kind == "turn_context":
            if not turn or context or ended or payload["turn_id"] != turn or not _ok(payload):
                raise ValueError
            context = True
        elif turn and kind == "response_item" and op == "message" and payload.get("role") == "user":
            if called or ended or user_index >= len(prompts) or not _ok(event) or not _ok(payload):
                raise ValueError
            task = _match_prompt(payload, prompts[user_index], session, turn)
            user_index += 1
            current = context and task
        if kind == "response_item" and op in (
            "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output",
        ):
            if ended or (turn and not current):
                raise ValueError
            called = True
            meta = payload.get(_TURN_META, {})
            if not _ok(meta) or not _belongs(meta, session, turn):
                raise ValueError
        if not all(_belongs(m, session, turn) for m in (event, payload)):
            raise ValueError
        yield event, payload, turn
    if turn and (not ended or user_index != len(prompts) or not current):
        raise ValueError


def _codex_names(agent: Path, doc, calls: dict, *, requests_only: bool = False,
                 frames: dict[str, str] | None = None) -> set[str]:
    """Reattach the namespace dropped by Codex._convert_session_events in Harbor 0.26."""
    sessions = agent / "sessions"
    # A fully qualified ATIF name needs no reconstruction. If the native
    # session was retained, still reject contradictions in the original.
    if not sessions.exists() and not sessions.is_symlink():
        if requests_only or frames:
            raise ValueError
        return {name for name, _, _ in calls.values() if name in _CANONICAL}
    seen, answered = {}, set()
    current = False
    for event, payload, _ in _codex_session(agent, doc):
        kind = event["type"]
        if kind != "response_item":
            continue
        item = payload["type"]
        if item == "message" and payload.get("role") == "user":
            if seen:
                raise ValueError  # Never bridge a prior request across a later prompt.
            current = True
            continue
        cid = payload.get("call_id")
        if cid not in calls:
            continue
        if requests_only and item != "function_call":
            continue
        name, args, data = calls[cid]
        if not current or not _ok(event) or not _ok(payload) or payload.get("role", "assistant") != "assistant":
            raise ValueError
        if item == "function_call":
            namespace = payload.get("namespace")
            if (cid in seen or payload["name"] != name
                    or (namespace not in _CODEX_NS if name in _TOOLS or requests_only else namespace is not None)
                    or _parse(payload["arguments"]) != args):
                raise ValueError
            seen[cid] = namespace
        elif item == "function_call_output" and cid in seen and cid not in answered:
            if payload.get("name", name) != name or payload.get("namespace", seen[cid]) != seen[cid]:
                raise ValueError
            # Framed replies require the exact original output of the same
            # native call. The ATIF copy was already decoded and validated.
            if frames and cid in frames:
                if payload["output"] != frames[cid]:
                    raise ValueError
            elif _payload(payload["output"], completion_only=data == {"pages": []}) != data:
                raise ValueError
            answered.add(cid)
        else:
            raise ValueError
    if requests_only:
        if seen.keys() != calls.keys():
            raise ValueError
        return {f"{_NAMESPACE}__{name}" for name, _, _ in calls.values()}
    return {_CODEX[name] for name, _, _ in calls.values()} if answered == calls.keys() else set()


def codex_call_names(trial_dir: Path, trajectory: dict) -> set[str] | None:
    """Restore bare MCP request names for reporting. A failed call is still an attempt.

    No matching request record means unknown attribution, never proof of disuse.
    This projection cannot satisfy the spend guard.
    """
    try:
        calls = {}
        for step in trajectory["steps"]:
            for call in step.get("tool_calls") or []:
                name = call["function_name"]
                if name not in _TOOLS and name != "ontology_list_domains":
                    continue
                cid = call["tool_call_id"]
                if (not _ID.fullmatch(cid) or cid in calls or step.get("source") != "agent"
                        or not _fresh(step) or not _fresh(step.get("extra") or {})):
                    return None
                calls[cid] = (name, call["arguments"], None)
        wrapped = any(call.get("function_name") == "exec" for step in trajectory["steps"] for call in step.get("tool_calls") or [])
        if not calls and not wrapped:
            return set()
        agent = trial_dir / "agent"
        session = trajectory["session_id"]
        if (trial_dir.is_symlink() or agent.is_symlink() or not _ID.fullmatch(session)
                or trajectory.get("continued_trajectory_ref")):
            return None
        doc = _document(trajectory, "codex")
        names = _codex_names(agent, doc, calls, requests_only=True) if calls else set()
        if wrapped:
            names.update(_nested_names(agent, doc, requests_only=True))
        return names
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        return None


def _matched(harness, extra, call, result, frames, *, completion_only=False):
    """Both converters can synthesize a call for an orphan reply. Require request metadata."""
    if not result or not result.content or result.subagent_trajectory_ref:
        return None
    request, response = call.extra or {}, result.extra or {}
    if not all(_ok(m) for m in (extra, request, response)):
        return None
    if harness == "codex":
        detail = extra.get("tool_call_details", {}).get(call.tool_call_id, {})
        if (detail.get("item_type") != "function_call" or not _ok(detail)
                or not _ok(detail.get("metadata", {})) or _parse(detail["raw_arguments"]) != call.arguments):
            return None
    elif (extra.get("is_sidechain") is not False or request.get("tool_use_name") != call.function_name
            or request.get("raw_arguments") != call.arguments):
        return None

    meta = response.get("tool_result_metadata", {})
    raw = meta.get("raw_tool_result", {})
    if not _ok(meta) or not _ok(raw):
        return None
    # Claude can append diagnostic metadata to the serialized block.
    content = result.content
    frame = None
    if isinstance(content, list):
        content = [part.text if part.type == "text" else None for part in content]
    elif harness == "codex" and isinstance(content, str) and (header := _CODEX_OUTPUT.match(content)):
        if raw:
            return None
        frame, content = content, content[header.end():]
    elif raw:
        content = content.partition("\n\n[metadata] ")[0]
    data = _payload(content, completion_only=completion_only)
    if raw and (raw.get("tool_use_id") != call.tool_call_id or raw.get("name", call.function_name) != call.function_name
                or _payload(raw.get("content"), completion_only=completion_only) != data):
        return None
    if not data or not _consistent(meta.get("tool_use_result", {}), data):
        return None
    if not _valid_reply(call.function_name, call.arguments, data, completion_only=completion_only):
        return None
    if frame is not None:
        frames[call.tool_call_id] = frame
    return data


def _valid_reply(name, args, data, *, completion_only=False):
    """The same argument and return-value contract for every supported wire format."""
    if not isinstance(args, dict) or not data:
        return False
    if _CODEX[name] == _TOOLS["ontology_search"]:
        if ("pages" not in data or (not completion_only and not data["pages"])
                or args.keys() - {"user_question", "search_query", "max_results"}):
            return False
        if not all(isinstance(args.get(k), str) and args[k].strip() for k in ("user_question", "search_query")):
            return False
        limit = args.get("max_results")
        return "max_results" not in args or (type(limit) is int and 1 <= limit <= 20)
    return "asset_id" in data and args == {"asset_type": "knowledge_page", "asset_id": data["asset_id"]}


def _exec_wrappers(doc):
    """Harbor 0.26 retains the exec request and observation, but omits nested MCP items."""
    wrappers, seen = {}, set()
    current = False
    for step in doc.steps:
        extra = step.extra or {}
        fresh = not step.is_copied_context and _ok(extra) and extra.get("session_id", doc.session_id) == doc.session_id
        if step.source == "user":
            if not fresh or wrappers:
                raise ValueError
            current = True
        results = step.observation.results if step.observation else []
        replies = {r.source_call_id: r for r in results}
        if len(replies) != len(results) or None in replies:
            raise ValueError
        for call in step.tool_calls or ():
            cid = call.tool_call_id
            if not _ID.fullmatch(cid) or cid in seen:
                raise ValueError
            seen.add(cid)
            if call.function_name != "exec":
                continue
            details = extra["tool_call_details"][cid]
            reply = replies.get(cid)
            turn = extra["codex_turn_id"]
            code = details["raw_arguments"]
            if (not current or not fresh or step.source != "agent" or step.llm_call_count != 1
                    or not _ID.fullmatch(turn) or not isinstance(code, str) or not code.strip()
                    or details.get("item_type") != "custom_tool_call" or details.get("status", "completed") != "completed"
                    or not all(_ok(m) for m in (call.extra or {}, details, details.get("metadata", {})))
                    or call.arguments != {"input": code} or not reply or not _ok(reply.extra or {})
                    or reply.subagent_trajectory_ref or not reply.content):
                raise ValueError
            # Harbor stores images separately. Do not verify any receipt
            # against a lossy rendering of that wrapper.
            wrappers[cid] = (turn, code, reply.content if isinstance(reply.content, str) else None, "status" in details)
    return wrappers, seen


def _wrapped_text(output):
    # Codex._tool_output_content joins text blocks this way. Never interpret
    # wrapper input or output as an MCP result, even if it looks like one.
    if not isinstance(output, list) or not output:
        raise ValueError
    if any(not _ok(b) or b["type"] not in ("text", "input_text") or not isinstance(b["text"], str) for b in output):
        raise ValueError
    return "\n".join(b["text"] for b in output)


def _mcp_metadata(record):
    return all(isinstance(m, dict) and _ok(m) and m.get("type") != "error" and "message" not in m
               for m in (record.get("_meta", {}), record.get("metadata", {})))


def _nested_reply(item, *, completion_only=False):
    """A real MCP result envelope, independently checked for each sibling call."""
    result = item.get("result")
    if (item.get("status") != "completed" or not _ok(item) or not _mcp_metadata(item) or not isinstance(result, dict)
            or result.keys() - {"content", "structuredContent", "isError", "_meta", "metadata"}
            or not _ok(result) or not _mcp_metadata(result)):
        return False
    try:
        # The generic decoder also accepts direct CLI serializations. An
        # MCP completion must instead carry actual typed MCP content.
        bodies = []
        if "content" in result:
            if not isinstance(result["content"], list):
                return False
            block, = result["content"]
            if (not isinstance(block, dict) or block.get("type") != "text" or not isinstance(block.get("text"), str)
                    or block.keys() - {"type", "text", "annotations", "_meta", "metadata"} or not _mcp_metadata(block)):
                return False
            bodies.append(_parse(block["text"]))
        if "structuredContent" in result:
            bodies.append(result["structuredContent"])
        if not bodies or any(not isinstance(b, dict) or "type" in b or not _mcp_metadata(b)
                             or any(key in b for key in _WRAPPERS) for b in bodies):
            return False
        data = [_payload(b, completion_only=completion_only) for b in bodies]
        return all(d == data[0] for d in data) and _valid_reply(
            item["tool"], item.get("arguments"), data[0], completion_only=completion_only)
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        return False


def _declares_exec(event: dict, session: str, turn: str) -> bool:
    """Resolve an unqualified exec only from the native developer tool catalog."""
    def trusted(record):
        if not isinstance(record, dict):
            return False
        meta = record.get(_TURN_META, {})
        return all(isinstance(m, dict) and _ok(m) and _belongs(m, session, turn) and _mcp_metadata(m)
                   for m in (record, meta))

    message = event["payload"]
    if (not turn or not trusted(event) or not trusted(message) or message.get("role") != "developer"
            or not isinstance(message.get("tools"), list)):
        return False
    matches = []
    for namespace in message["tools"]:
        if not trusted(namespace) or namespace.get("name") == "exec":
            return False
        if namespace.get("type") != "namespace":
            continue
        if not isinstance(namespace.get("tools"), list):
            return False
        for tool in namespace["tools"]:
            if not trusted(tool):
                return False
            if tool.get("name") == "exec":
                matches.append((namespace.get("name"), tool.get("type")))
    return matches == [("functions", "custom")]


def _exec_source(p: dict, declared: bool) -> bool:
    # Codex 0.166.0 resolves an omitted or empty namespace. It does not
    # execute an arbitrary alternate namespace. The MCP server, tool,
    # completion status and reply all remain mandatory on the nested item.
    return p.get("namespace") == "functions" or (declared and p.get("namespace", "") == "")


def _nested_names(agent: Path, doc, *, requests_only: bool = False, completion_only=False) -> set[str]:
    """Bind native tool completions to one fresh, completed Codex turn.

    A nested item has its own ID, not the parent call ID. Require it inside
    one unambiguous exec interval, with matching ATIF input and output. A
    completion proves invocation only, never that the answer used the data.
    """
    if not any(c.function_name == "exec" for s in doc.steps for c in s.tool_calls or ()):
        return set()
    wrappers, ids = _exec_wrappers(doc)
    pending = None
    first = last = None
    finished = False
    declared = catalog_closed = False
    answered, receipts, names = set(), set(), set()
    for event, p, turn in _codex_session(agent, doc):
        kind, op = event["type"], p.get("type")
        if kind == "turn_context" or (kind == "response_item" and op != "additional_tools"):
            catalog_closed = True
        if kind == "session_meta":
            if p.get("source") != "exec" or p.get("cli_version") != doc.agent.version or not _ok(p):
                raise ValueError
            continue
        if kind == "event_msg" and op in ("task_started", "turn_started", "turn_aborted", "task_complete", "turn_complete"):
            if (not _ok(p) or not _ok(event) or p["root_turn_id"] != p["turn_id"] or not _ID.fullmatch(p["turn_id"])):
                raise ValueError
            if op == "task_started":
                first = p["started_at"]
                if type(first) is not int or first <= 0:
                    raise ValueError
                last = first
            elif (op == "task_complete" and turn and not finished and p["turn_id"] == turn
                  and p.get("started_at") == first and type(p["completed_at"]) is int and p["completed_at"] >= last):
                finished = True
            else:
                raise ValueError
            continue
        if kind == "response_item":
            if op == "additional_tools":
                if finished or catalog_closed or declared or not _declares_exec(event, doc.session_id, turn):
                    raise ValueError
                declared = True
                continue
            cid = p.get("call_id")
            if cid is not None:
                if cid in receipts:
                    raise ValueError
                ids.add(cid)
            if not (cid in wrappers or (p.get("name") == "exec" and op == "custom_tool_call")):
                continue
            meta = p[_TURN_META]
            if (not turn or finished or meta["turn_id"] != turn
                    or not all(_ok(m) and _belongs(m, doc.session_id, turn) for m in (event, p, meta))):
                raise ValueError
            expected_turn, code, text, has_status = wrappers[cid]
            if turn != expected_turn or cid in answered or p.get("role", "assistant") != "assistant":
                raise ValueError
            if op == "custom_tool_call":
                if (pending or p.get("name") != "exec" or not _exec_source(p, declared)
                        or ("status" in p) != has_status or (not has_status and not declared)
                        or p.get("status", "completed") != "completed" or p["input"] != code):
                    raise ValueError
                pending = cid
            elif (op == "custom_tool_call_output" and cid == pending and p.get("name", "exec") == "exec"
                  and ("namespace" not in p or _exec_source(p, declared))):
                if text is not None and _wrapped_text(p["output"]) != text:
                    raise ValueError
                answered.add(cid)
                pending = None
            else:
                raise ValueError
            continue
        if kind != "event_msg" or op != "item_completed":
            continue
        item = p["item"]
        if item["type"] != "McpToolCall":
            continue
        uid, start, end = item["id"], p["started_at_ms"], p["completed_at_ms"]
        if (not pending or finished or p["thread_id"] != doc.session_id or p["turn_id"] != turn
                or not _ID.fullmatch(uid) or uid in receipts or uid in ids
                or type(start) is not int or type(end) is not int or not first * 1000 <= start <= end
                or not _ok(event) or not _ok(p) or not all(_belongs(m, doc.session_id, turn) for m in (event, p, item))):
            raise ValueError
        receipts.add(uid)
        last = max(last, end // 1000)
        tool = item["tool"]
        if (wrappers[pending][2] is None or item["server"] != _SERVER
                or (tool not in _TOOLS and tool != "ontology_list_domains")):
            continue
        if requests_only:
            names.add(f"{_NAMESPACE}__{tool}")
        elif tool in _TOOLS and _nested_reply(item, completion_only=completion_only):
            names.add(_TOOLS[tool])
    if pending or not finished or answered != wrappers.keys():
        raise ValueError
    return names


def _document(raw, harness):
    from harbor.models.trajectories import Trajectory

    doc = Trajectory.model_validate(raw, strict=True)
    if (doc.schema_version != "ATIF-v1.7" or doc.agent.name != harness or not _ID.fullmatch(doc.session_id or "")
            or doc.trajectory_id not in (None, doc.session_id) or doc.continued_trajectory_ref is not None
            or not _fresh(doc.extra or {}) or not _fresh(doc.agent.extra or {})):
        raise ValueError
    return doc


def _evidence(agent: Path, harness: str, *, completion_only=False) -> set[str]:
    text = _read(agent / "trajectory.json")
    # Bound schema validation work on malformed arrays before building model errors.
    if text.count(",") > 100_000:
        return set()
    doc = _document(_parse(text), harness)
    calls, seen, frames = {}, set(), {}
    allowed = _CODEX if harness == "codex" else _CANONICAL
    current = False
    for step in doc.steps:
        extra = step.extra or {}
        results = step.observation.results if step.observation else []
        replies = {result.source_call_id: result for result in results}
        if len(replies) != len(results) or None in replies:
            raise ValueError
        fresh = not step.is_copied_context and _fresh(extra) and extra.get("session_id", doc.session_id) == doc.session_id
        if step.source == "user" and fresh:
            # The isolated study has one current prompt. Never credit a previous turn.
            current = True
            calls.clear()
            frames.clear()
        for call in step.tool_calls or ():
            cid, name = call.tool_call_id, call.function_name
            if not _ID.fullmatch(cid) or cid in seen:
                raise ValueError
            seen.add(cid)
            if not current or not fresh or step.source != "agent" or step.llm_call_count != 1 or name not in allowed:
                continue
            if data := _matched(harness, extra, call, replies.get(cid), frames, completion_only=completion_only):
                calls[cid] = (name, call.arguments, data)
    if harness == "codex":
        named = _codex_names(agent, doc, calls, frames=frames) if calls else set()
        return named | _nested_names(agent, doc, completion_only=completion_only)
    return _claude_names(agent, doc.session_id, calls) if calls else set()


def lookup_tools(trial_dir: Path, harness: str, *, completion_only=False) -> set[str]:
    """Return canonical lookup calls with matching managed search hits or knowledge pages.

    The caller verifies the fresh trial, configuration and receipt. A reply
    establishes neither the page retrieved nor the correctness of an answer.
    Only paired reader entry checks allow a verified search with no hits.
    """
    try:
        agent = trial_dir / "agent"
        if harness not in ("claude-code", "codex") or trial_dir.is_symlink() or agent.is_symlink():
            return set()
        return _evidence(agent, harness, completion_only=completion_only)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        return set()
