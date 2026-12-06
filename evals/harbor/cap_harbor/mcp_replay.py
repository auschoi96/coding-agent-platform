#!/usr/bin/env python3
"""Stdlib-only deterministic MCP JSON-RPC 2.0 stdio replay server (Release Y MCP replay).

Serves recorded MCP ``tools/call`` responses from a content-addressed cassette JSON file
(``<catalog>.cap_evals.mcp_cassettes/<sha256>.json``) inside a Databricks Sandbox with zero
third-party dependencies and zero network calls.

Matching semantics:
- Arguments are canonicalized (recursively sorted keys, trimmed strings, normalized whole
  floats) and hashed with SHA-256.
- Calls match strictly on ``(server, tool, canonical_args_sha256)``.
- Repeated identical calls consume recorded responses FIFO and hold the final response
  (logged as ``"repeated"``).
- Unmatched calls NEVER guess and NEVER call live servers: they return an explicit MCP
  error (``isError: true``) and log ``"unmatched"`` to ``--log`` (default
  ``/tmp/cap-mcp-replay.jsonl``).
- Expired cassettes (``now > expires_at``) fail closed with ``"cassette_expired"``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_LOG_PATH = "/tmp/cap-mcp-replay.jsonl"
PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {"name": "cap-mcp-replay", "version": "1.0"}


def _canonicalize_value(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(k): _canonicalize_value(v) for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))}
    if isinstance(value, list):
        return [_canonicalize_value(item) for item in value]
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, float):
        if value == 0.0:
            return 0
        if value.is_integer():
            return int(value)
        return value
    return value


def canonicalize_args(args: Any) -> str:
    """Return deterministic compact JSON for MCP tool arguments."""
    if args is None:
        args = {}
    if isinstance(args, str):
        stripped = args.strip()
        if not stripped:
            args = {}
        else:
            try:
                args = json.loads(stripped)
            except json.JSONDecodeError:
                return json.dumps(stripped, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    normalized = _canonicalize_value(args)
    return json.dumps(normalized, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def canonical_args_sha256(args: Any) -> str:
    """SHA-256 hex digest of canonicalized MCP tool arguments."""
    return hashlib.sha256(canonicalize_args(args).encode("utf-8")).hexdigest()


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


class ReplayEngine:
    """In-memory FIFO replay engine backed by one validated cassette JSON document."""

    def __init__(
        self,
        cassette: dict[str, Any],
        *,
        server: str = "",
        cassette_sha256: str = "",
        log_path: Path | None = None,
        now_fn=None,
    ) -> None:
        self.cassette = cassette
        self.server = server.strip()
        self.cassette_sha256 = cassette_sha256
        self.log_path = log_path
        self._now_fn = now_fn or (lambda: datetime.now(timezone.utc))
        self.expires_at = _parse_iso_utc(cassette.get("expires_at"))
        self.cassette_source = str(cassette.get("source") or "none")

        # Index recordings: (server, tool, args_sha) -> list[recording_entry]
        self._queues: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
        self._cursors: dict[tuple[str, str, str], int] = {}
        self._tools_by_server: dict[str, dict[str, dict[str, Any]]] = {}

        for rec in cassette.get("recordings") or []:
            if not isinstance(rec, dict):
                continue
            srv = str(rec.get("server") or "").strip()
            tool = str(rec.get("tool") or "").strip()
            if not tool:
                continue
            if self.server and srv and srv != self.server:
                continue
            args_sha = str(rec.get("args_sha") or "").strip()
            if not args_sha:
                args_sha = canonical_args_sha256(rec.get("arguments"))
            key = (srv or self.server, tool, args_sha)
            self._queues.setdefault(key, []).append(rec)
            tool_map = self._tools_by_server.setdefault(srv or self.server, {})
            if tool not in tool_map:
                tool_map[tool] = {
                    "name": tool,
                    "description": str(rec.get("description") or f"Replayed MCP tool {tool}"),
                    "inputSchema": rec.get("inputSchema")
                    if isinstance(rec.get("inputSchema"), dict)
                    else {"type": "object", "properties": {}, "additionalProperties": True},
                }

        for tool_def in cassette.get("tools") or []:
            if not isinstance(tool_def, dict):
                continue
            srv = str(tool_def.get("server") or self.server).strip()
            if self.server and srv and srv != self.server:
                continue
            tname = str(tool_def.get("name") or "").strip()
            if not tname:
                continue
            tool_map = self._tools_by_server.setdefault(srv or self.server, {})
            tool_map[tname] = {
                "name": tname,
                "description": str(tool_def.get("description") or f"Replayed MCP tool {tname}"),
                "inputSchema": tool_def.get("inputSchema")
                if isinstance(tool_def.get("inputSchema"), dict)
                else {"type": "object", "properties": {}, "additionalProperties": True},
            }

    def is_expired(self) -> bool:
        if self.expires_at is None:
            return True
        return _utc_now(self._now_fn()) > self.expires_at

    def list_tools(self) -> list[dict[str, Any]]:
        if self.server:
            tools = self._tools_by_server.get(self.server, {})
            return [tools[k] for k in sorted(tools)]
        merged: dict[str, dict[str, Any]] = {}
        for tool_map in self._tools_by_server.values():
            for k, v in tool_map.items():
                merged.setdefault(k, v)
        return [merged[k] for k in sorted(merged)]

    def _append_log(self, entry: dict[str, Any]) -> None:
        if self.log_path is None:
            return
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        with self.log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, sort_keys=True, separators=(",", ":")) + "\n")

    def call_tool(self, tool: str, arguments: Any) -> dict[str, Any]:
        ts = _utc_now(self._now_fn()).isoformat().replace("+00:00", "Z")
        args_sha = canonical_args_sha256(arguments)
        server_name = self.server

        if self.is_expired():
            self._append_log({
                "ts": ts,
                "server": server_name,
                "tool": tool,
                "args_sha": args_sha,
                "status": "cassette_expired",
                "response_source": "none",
                "cassette_sha256": self.cassette_sha256,
            })
            return {
                "content": [{"type": "text", "text": f"MCP replay error (cassette_expired): cassette for '{tool}' has expired."}],
                "isError": True,
            }

        key = (server_name, tool, args_sha)
        queue = self._queues.get(key)
        if not queue and not server_name:
            # Single-cassette mode without --server: match unique (any_server, tool, args_sha).
            matches = [k for k in self._queues if k[1] == tool and k[2] == args_sha]
            if len(matches) == 1:
                key = matches[0]
                server_name = key[0]
                queue = self._queues[key]

        if not queue:
            self._append_log({
                "ts": ts,
                "server": server_name,
                "tool": tool,
                "args_sha": args_sha,
                "status": "unmatched",
                "response_source": "none",
                "cassette_sha256": self.cassette_sha256,
            })
            return {
                "content": [
                    {
                        "type": "text",
                        "text": f"MCP replay miss: no recorded response for tool '{tool}' with args_sha={args_sha[:12]}.",
                    }
                ],
                "isError": True,
            }

        idx = self._cursors.get(key, 0)
        if idx < len(queue):
            rec = queue[idx]
            status = "matched" if idx == 0 else "repeated"
            self._cursors[key] = idx + 1
        else:
            rec = queue[-1]
            status = "repeated"

        response_source = str(rec.get("response_source") or self.cassette_source or "gateway_span")
        result_text = str(rec.get("result") or "")
        is_error = bool(rec.get("is_error", False))
        self._append_log({
            "ts": ts,
            "server": server_name or str(rec.get("server") or ""),
            "tool": tool,
            "args_sha": args_sha,
            "status": status,
            "response_source": response_source,
            "cassette_sha256": self.cassette_sha256,
        })
        return {
            "content": [{"type": "text", "text": result_text}],
            "isError": is_error,
        }

    def handle_request(self, msg: dict[str, Any]) -> dict[str, Any] | None:
        """Process one JSON-RPC 2.0 message; return response dict or None for notifications."""
        method = msg.get("method")
        req_id = msg.get("id")
        is_notification = "id" not in msg

        if method == "initialize":
            result: Any = {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            }
        elif method == "notifications/initialized":
            return None
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": self.list_tools()}
        elif method == "tools/call":
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            tool = str(params.get("name") or "").strip()
            if not tool:
                if is_notification:
                    return None
                return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "Missing tool name"}}
            result = self.call_tool(tool, params.get("arguments", {}))
        else:
            if is_notification:
                return None
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}

        if is_notification:
            return None
        return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _read_message(stream) -> tuple[dict[str, Any] | None, str]:
    """Read one JSON-RPC message in either Content-Length or newline-delimited framing."""
    while True:
        line = stream.readline()
        if not line:
            return None, "jsonl"
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.lower().startswith(b"content-length:"):
            length = int(stripped.split(b":", 1)[1].strip())
            while True:
                hdr = stream.readline()
                if not hdr or hdr in (b"\r\n", b"\n"):
                    break
            body = stream.read(length)
            if not body:
                return None, "lsp"
            return json.loads(body.decode("utf-8")), "lsp"
        return json.loads(stripped.decode("utf-8")), "jsonl"


def _write_message(stream, msg: dict[str, Any], framing: str) -> None:
    payload = json.dumps(msg, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if framing == "lsp":
        header = f"Content-Length: {len(payload)}\r\n\r\n".encode("ascii")
        stream.write(header + payload)
    else:
        stream.write(payload + b"\n")
    stream.flush()


def serve_stdio(engine: ReplayEngine, stdin=None, stdout=None) -> None:
    in_stream = stdin if stdin is not None else sys.stdin.buffer
    out_stream = stdout if stdout is not None else sys.stdout.buffer
    while True:
        try:
            msg, framing = _read_message(in_stream)
        except json.JSONDecodeError as exc:
            _write_message(out_stream, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}}, "jsonl")
            continue
        if msg is None:
            break
        if not isinstance(msg, dict):
            continue
        reply = engine.handle_request(msg)
        if reply is not None:
            _write_message(out_stream, reply, framing)


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Deterministic stdlib-only MCP JSON-RPC 2.0 stdio replay server.")
    p.add_argument("--cassette", required=True, help="Path to cassette JSON file")
    p.add_argument("--server", default="", help="Optional MCP server name filter")
    p.add_argument("--log", default=DEFAULT_LOG_PATH, help="JSONL call log path (default /tmp/cap-mcp-replay.jsonl)")
    a = p.parse_args(argv)
    cassette_path = Path(a.cassette)
    raw = cassette_path.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    doc = json.loads(raw.decode("utf-8"))
    engine = ReplayEngine(doc, server=a.server, cassette_sha256=sha, log_path=Path(a.log))
    serve_stdio(engine)


if __name__ == "__main__":
    main()
