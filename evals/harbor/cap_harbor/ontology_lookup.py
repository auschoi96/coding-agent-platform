"""Invocation evidence for the isolated Studio Ontology study, never a score or an answer check."""

from __future__ import annotations

import json
import os
import re
import stat
from pathlib import Path

_NAMESPACE = "mcp__system-ai-genie_one_mcp"
_NORMALIZED = "mcp__system_ai_genie_one_mcp"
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


def _payload(value, depth=0):
    """Unwrap only JSON MCP replies. Diagnostics and metadata never supply the data."""
    if depth > 8 or not value:
        return None
    if isinstance(value, str):
        text = value.strip()
        return _payload(_parse(text), depth + 1) if text.startswith(("{", "[")) else None
    if isinstance(value, list):
        return _payload(value[0], depth + 1) if len(value) == 1 else None
    if not isinstance(value, dict) or not _ok(value) or not _ok(value.get("metadata", {})) or "message" in value:
        return None
    fields = [key for key in _WRAPPERS if key in value]
    if "type" in value:
        if fields or value["type"] not in ("text", "output_text", "input_text") or not isinstance(value.get("text"), str):
            return None
        return _payload(value["text"], depth + 1)
    if fields:
        parts = [_payload(value[key], depth + 1) for key in fields]
        return parts[0] if all(part == parts[0] for part in parts) else None
    # Managed structuredContent may retain null optional fields that its text
    # copy omits. Validate both, then compare the fields identifying the reply.
    if "pages" in value:
        pages = value["pages"]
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
    return _payload(meta) == data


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
                        or _payload(block["content"]) != data or not _consistent(event.get("toolUseResult", {}), data)):
                    raise ValueError
                answered.add(cid)
    return {name for name, _, _ in calls.values()} if answered == calls.keys() else set()


def _codex_names(agent: Path, session: str, calls: dict, *, requests_only: bool = False,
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
    for index, event in enumerate(_events(sessions, session)):
        kind, payload = event["type"], event["payload"]
        if (not isinstance(kind, str) or not isinstance(payload, dict)
                or any(not _fresh(m) or m.get("session_id", session) != session for m in (event, payload))):
            raise ValueError
        if index == 0:
            if (kind != "session_meta" or payload["id"] != session
                    or payload.get("thread_source", "user") != "user"
                    or payload.get("source", "exec") not in ("exec", "cli")):
                raise ValueError
            continue
        if kind == "session_meta":
            raise ValueError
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
            elif _payload(payload["output"]) != data:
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
        if not calls:
            return set()
        agent = trial_dir / "agent"
        session = trajectory["session_id"]
        if (trial_dir.is_symlink() or agent.is_symlink() or not _ID.fullmatch(session)
                or trajectory.get("continued_trajectory_ref")):
            return None
        return _codex_names(agent, session, calls, requests_only=True)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        return None


def _matched(harness, extra, call, result, frames):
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
    data = _payload(content)
    if raw and (raw.get("tool_use_id") != call.tool_call_id or raw.get("name", call.function_name) != call.function_name
                or _payload(raw.get("content")) != data):
        return None
    if not data or not _consistent(meta.get("tool_use_result", {}), data):
        return None
    args = call.arguments
    if _CODEX[call.function_name] == _TOOLS["ontology_search"]:
        if "pages" not in data or args.keys() - {"user_question", "search_query", "max_results"}:
            return None
        if not all(isinstance(args.get(k), str) and args[k].strip() for k in ("user_question", "search_query")):
            return None
        limit = args.get("max_results")
        if "max_results" in args and (type(limit) is not int or not 1 <= limit <= 20):
            return None
    elif "asset_id" not in data or args != {"asset_type": "knowledge_page", "asset_id": data["asset_id"]}:
        return None
    if frame is not None:
        frames[call.tool_call_id] = frame
    return data


def _evidence(agent: Path, harness: str) -> set[str]:
    from harbor.models.trajectories import Trajectory

    text = _read(agent / "trajectory.json")
    # Bound schema validation work on malformed arrays before building model errors.
    if text.count(",") > 100_000:
        return set()
    doc = Trajectory.model_validate(_parse(text), strict=True)
    if (doc.schema_version != "ATIF-v1.7" or doc.agent.name != harness or not _ID.fullmatch(doc.session_id or "")
            or doc.trajectory_id not in (None, doc.session_id) or doc.continued_trajectory_ref is not None
            or not _fresh(doc.extra or {}) or not _fresh(doc.agent.extra or {})):
        return set()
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
            if data := _matched(harness, extra, call, replies.get(cid), frames):
                calls[cid] = (name, call.arguments, data)
    if not calls:
        return set()
    if harness == "codex":
        return _codex_names(agent, doc.session_id, calls, frames=frames)
    return _claude_names(agent, doc.session_id, calls)


def lookup_tools(trial_dir: Path, harness: str) -> set[str]:
    """Return canonical lookup calls with matching managed search hits or knowledge pages.

    The caller verifies the fresh trial, configuration and receipt. A reply
    establishes neither the page retrieved nor the correctness of an answer.
    """
    try:
        agent = trial_dir / "agent"
        if harness not in ("claude-code", "codex") or trial_dir.is_symlink() or agent.is_symlink():
            return set()
        return _evidence(agent, harness)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        return set()
