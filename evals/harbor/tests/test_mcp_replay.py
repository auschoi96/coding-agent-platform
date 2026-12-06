"""Unit tests for the stdlib-only MCP JSON-RPC 2.0 stdio replay server and Sandbox/Codex wiring (Release Y Slice 3)."""

from __future__ import annotations

import asyncio
import io
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

tomllib = pytest.importorskip("tomllib")

from harbor.environments.base import ExecResult, SandboxBuildFailedError  # noqa: E402

from cap_harbor import databricks_sandbox, mcp_extract, mcp_replay  # noqa: E402

EVALS_DIR = Path(__file__).resolve().parents[1]
if str(EVALS_DIR) not in sys.path:
    sys.path.insert(0, str(EVALS_DIR))
import harbor_job  # noqa: E402


def _make_cassette(
    *,
    expires_at: str = "2099-01-01T00:00:00Z",
    source: str = "gateway_span",
    recordings: list[dict] | None = None,
) -> dict:
    return {
        "schema": "cap_mcp_cassette/1",
        "created_at": "2026-12-06T00:00:00Z",
        "expires_at": expires_at,
        "source": source,
        "servers": ["system-ai-genie-one-mcp"],
        "recordings": recordings
        if recordings is not None
        else [
            {
                "server": "system-ai-genie-one-mcp",
                "tool": "query_tables",
                "args_sha": mcp_replay.canonical_args_sha256({"sql": "SELECT 1", "limit": 10}),
                "arguments": {"limit": 10, "sql": "SELECT 1"},
                "result": "row_1",
                "is_error": False,
                "response_source": "gateway_span",
            },
            {
                "server": "system-ai-genie-one-mcp",
                "tool": "query_tables",
                "args_sha": mcp_replay.canonical_args_sha256({"sql": "SELECT 1", "limit": 10}),
                "arguments": {"limit": 10, "sql": "SELECT 1"},
                "result": "row_2_final",
                "is_error": False,
                "response_source": "gateway_span",
            },
        ],
    }


def test_canonicalize_args_normalizes_key_order_whitespace_and_whole_floats() -> None:
    a = {"b": "  hello  ", "a": 10.0, "nested": {"z": -0.0, "y": [1.0, " x "]}}
    b = {"nested": {"y": [1, "x"], "z": 0}, "a": 10, "b": "hello"}
    assert mcp_replay.canonicalize_args(a) == mcp_replay.canonicalize_args(b)
    assert mcp_replay.canonical_args_sha256(a) == mcp_replay.canonical_args_sha256(b)


def test_replay_engine_fifo_hold_last_unmatched_is_error_and_logs(tmp_path: Path) -> None:
    log_path = tmp_path / "cap-mcp-replay.jsonl"
    engine = mcp_replay.ReplayEngine(
        _make_cassette(),
        server="system-ai-genie-one-mcp",
        cassette_sha256="a" * 64,
        log_path=log_path,
    )

    init = engine.handle_request({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    assert init["result"]["serverInfo"]["name"] == "cap-mcp-replay"
    assert engine.handle_request({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None

    tools = engine.handle_request({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    assert [t["name"] for t in tools["result"]["tools"]] == ["query_tables"]

    # 1st call -> matched (row_1), 2nd call -> repeated (row_2_final), 3rd call -> holds last (row_2_final)
    r1 = engine.handle_request(
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "query_tables", "arguments": {"limit": 10.0, "sql": " SELECT 1 "}}}
    )
    r2 = engine.handle_request(
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "query_tables", "arguments": {"sql": "SELECT 1", "limit": 10}}}
    )
    r3 = engine.handle_request(
        {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "query_tables", "arguments": {"sql": "SELECT 1", "limit": 10}}}
    )
    assert r1["result"] == {"content": [{"type": "text", "text": "row_1"}], "isError": False}
    assert r2["result"] == {"content": [{"type": "text", "text": "row_2_final"}], "isError": False}
    assert r3["result"] == {"content": [{"type": "text", "text": "row_2_final"}], "isError": False}

    # Unmatched arguments -> explicit MCP isError: true, never guessed
    miss = engine.handle_request(
        {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "query_tables", "arguments": {"sql": "SELECT 2"}}}
    )
    assert miss["result"]["isError"] is True
    assert "MCP replay miss" in miss["result"]["content"][0]["text"]

    entries = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert [e["status"] for e in entries] == ["matched", "repeated", "repeated", "unmatched"]
    assert [e["response_source"] for e in entries] == ["gateway_span", "gateway_span", "gateway_span", "none"]


def test_replay_engine_expired_cassette_fails_closed(tmp_path: Path) -> None:
    log_path = tmp_path / "expired.jsonl"
    now = datetime(2026, 12, 6, 12, 0, tzinfo=timezone.utc)
    expired = (now - timedelta(seconds=1)).isoformat().replace("+00:00", "Z")
    engine = mcp_replay.ReplayEngine(
        _make_cassette(expires_at=expired),
        server="system-ai-genie-one-mcp",
        cassette_sha256="b" * 64,
        log_path=log_path,
        now_fn=lambda: now,
    )
    res = engine.call_tool("query_tables", {"sql": "SELECT 1", "limit": 10})
    assert res["isError"] is True
    assert "cassette_expired" in res["content"][0]["text"]
    entry = json.loads(log_path.read_text(encoding="utf-8").strip())
    assert entry["status"] == "cassette_expired"


def test_stdio_server_supports_both_jsonl_and_content_length_and_stdlib_only(tmp_path: Path) -> None:
    # Verify standalone stdlib-only invocation via subprocess with python3 -I (isolated mode)
    cassette_path = tmp_path / "cassette.json"
    log_path = tmp_path / "replay.jsonl"
    cassette_path.write_text(json.dumps(_make_cassette()), encoding="utf-8")

    # 1. JSONL over real subprocess stdin/stdout
    req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "query_tables", "arguments": {"sql": "SELECT 1", "limit": 10}}}) + "\n"
    proc = subprocess.run(
        [sys.executable, "-I", str(Path(mcp_replay.__file__)), "--cassette", str(cassette_path), "--server", "system-ai-genie-one-mcp", "--log", str(log_path)],
        input=req,
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    reply = json.loads(proc.stdout.strip())
    assert reply["result"]["content"][0]["text"] == "row_1"

    # 2. Content-Length LSP framing in-process
    engine = mcp_replay.ReplayEngine(_make_cassette(), server="system-ai-genie-one-mcp")
    body = json.dumps({"jsonrpc": "2.0", "id": 9, "method": "ping"}).encode("utf-8")
    in_buf = io.BytesIO(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body)
    out_buf = io.BytesIO()
    mcp_replay.serve_stdio(engine, stdin=in_buf, stdout=out_buf)
    raw_out = out_buf.getvalue().decode("utf-8")
    assert raw_out.startswith("Content-Length:")
    assert json.loads(raw_out.split("\r\n\r\n", 1)[1]) == {"jsonrpc": "2.0", "id": 9, "result": {}}


def test_sandbox_managed_mcp_and_codex_configs_support_stdio_replay(tmp_path: Path) -> None:
    live = [
        {"name": "system-ai-genie_one_mcp", "url": "https://ws.invalid/api/2.0/mcp/system.ai.genie_one_mcp"},
        {"name": "other-srv", "url": "https://ws.invalid/api/2.0/mcp/other"},
    ]
    # Dotted UC service name normalizes to hyphenated slug for both Claude and Codex TOML
    merged = databricks_sandbox.merge_replay_mcp_servers(live, ["system.ai.genie_one_mcp"])
    cfg = databricks_sandbox.managed_mcp(merged)
    assert cfg["mcpServers"]["system-ai-genie_one_mcp"]["type"] == "stdio"
    assert cfg["mcpServers"]["system-ai-genie_one_mcp"]["command"] == "/usr/bin/python3"
    assert cfg["mcpServers"]["system-ai-genie_one_mcp"]["args"][0] == "/etc/cap-mcp-replay/mcp_replay.py"
    assert "url" not in cfg["mcpServers"]["system-ai-genie_one_mcp"]
    assert cfg["mcpServers"]["other-srv"]["type"] == "http"

    # Codex managed_config.toml and requirements.toml both accept normalized stdio replay servers cleanly
    codex_cfg = harbor_job.codex_managed_config("https://ws.invalid", "echo tok", merged)
    parsed_cfg = tomllib.loads(codex_cfg)
    assert parsed_cfg["mcp_servers"]["system-ai-genie_one_mcp"]["command"] == "/usr/bin/python3"
    assert parsed_cfg["mcp_servers"]["other-srv"]["url"] == "https://ws.invalid/api/2.0/mcp/other"

    tier = tmp_path / "requirements.toml"
    tier.write_text('allowed_sandbox_modes = ["workspace-write"]\n\n[mcp_servers.old.identity]\nurl = "https://old"\n', encoding="utf-8")
    codex_req = harbor_job.codex_trial_requirements(tier, merged)
    parsed_req = tomllib.loads(codex_req)
    assert parsed_req["mcp_servers"]["system-ai-genie_one_mcp"] == {"identity": {"command": "/usr/bin/python3"}}
    assert parsed_req["mcp_servers"]["other-srv"] == {"identity": {"url": "https://ws.invalid/api/2.0/mcp/other"}}


def test_extract_and_replay_hash_symmetry_with_pii_and_dotted_server(tmp_path: Path) -> None:
    now = datetime(2026, 12, 6, 10, 0, tzinfo=timezone.utc)
    raw_args = {"query": "find tickets for alice.lee@example.com", "phone": "415-555-0132"}
    res = mcp_extract.extract_cassette(
        [
            {
                "requester": "dev@example.invalid",
                "requester_type": "USER",
                "mcp_server": "system.ai.genie_one_mcp",
                "mcp_tool": "search_tickets",
                "tool_arguments": json.dumps(raw_args),
                "tool_result": '{"tickets": ["T-101"]}',
                "match_status": "unique",
                "response_source": "gateway_span",
                "sensitive": False,
                "echo_error": False,
            }
        ],
        tmp_path,
        allowed_services=["system.ai.genie_one_mcp"],
        read_only_tools=["system-ai-genie_one_mcp.search_tickets"],
        allowed_requesters=["dev@example.invalid"],
        now=now,
        secret_scanner=lambda _s: [],
    )
    assert res.servers == ("system-ai-genie_one_mcp",)
    doc, status = mcp_extract.load_cassette_for_task(tmp_path, res.cassette_sha256, now=now)
    assert status == "ok" and doc is not None
    log_path = tmp_path / "replay.jsonl"
    engine = mcp_replay.ReplayEngine(
        doc,
        server="system.ai.genie_one_mcp",
        cassette_sha256=res.cassette_sha256,
        log_path=log_path,
        now_fn=lambda: now,
    )
    # Replaying with the raw unredacted email + phone MUST match the redacted recorded hash!
    out = engine.call_tool("search_tickets", raw_args)
    assert out["isError"] is False
    assert out["content"][0]["text"] == '{"tickets": ["T-101"]}'
    entry = json.loads(log_path.read_text(encoding="utf-8").strip())
    assert entry["status"] == "matched"
    assert entry["server"] == "system-ai-genie_one_mcp"


def test_install_mcp_replay_checks_python3_and_records_fail_closed_log_meta(tmp_path: Path) -> None:
    now = datetime(2026, 12, 6, 10, 0, tzinfo=timezone.utc)
    cdir = tmp_path / "cassettes"
    res = mcp_extract.extract_cassette(
        [
            {
                "requester": "dev@example.invalid",
                "requester_type": "USER",
                "mcp_server": "system.ai.genie_one_mcp",
                "mcp_tool": "list_tables",
                "tool_arguments": "{}",
                "tool_result": "[]",
                "match_status": "unique",
                "response_source": "gateway_span",
                "sensitive": False,
                "echo_error": False,
            }
        ],
        cdir,
        allowed_services=["system.ai.genie_one_mcp"],
        read_only_tools=["system-ai-genie_one_mcp.list_tables"],
        allowed_requesters=["dev@example.invalid"],
        now=now,
        secret_scanner=lambda _s: [],
    )
    task_dir = tmp_path / "task"
    env_dir = task_dir / "environment"
    env_dir.mkdir(parents=True)
    (task_dir / "task.toml").write_text(
        f'[metadata]\nmcp_cassette_sha256 = "{res.cassette_sha256}"\n',
        encoding="utf-8",
    )
    verifier_dir = tmp_path / "verifier"

    class _FakeEnv(databricks_sandbox.DatabricksSandboxEnvironment):
        def __init__(self, has_python3: bool, download_fails: bool = False):
            self.environment_dir = env_dir
            self._mcp_cassettes_dir = cdir
            self._mcp_servers = []
            self._mcp_replay_active = False
            self._mcp_replay_meta = None
            self._sandbox_name = "sandboxes/fake"
            self._keep_sandbox = True
            self.trial_paths = SimpleNamespace(verifier_dir=verifier_dir)
            self.logger = SimpleNamespace(info=lambda *_a: None, warning=lambda *_a: None, error=lambda *_a: None)
            self._has_python3 = has_python3
            self._download_fails = download_fails
            self.uploads: list[tuple[Path, str]] = []
            self.execs: list[str] = []

        async def upload_file(self, source_path, target_path: str) -> None:
            self.uploads.append((Path(source_path), target_path))

        async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None) -> ExecResult:
            self.execs.append(command)
            if "test -x /usr/bin/python3" in command:
                return ExecResult(stdout="", stderr="", return_code=0 if self._has_python3 else 1)
            return ExecResult(stdout="", stderr="", return_code=0)

        async def download_file(self, source_path: str, target_path) -> None:
            if self._download_fails:
                raise RuntimeError("missing log")
            Path(target_path).write_text("", encoding="utf-8")

    # 1. Missing /usr/bin/python3 fails closed with clear error
    env_no_py = _FakeEnv(has_python3=False)
    with pytest.raises(SandboxBuildFailedError, match="requires /usr/bin/python3"):
        asyncio.run(env_no_py._install_mcp_replay())

    # 2. Present python3 installs into root-owned /etc/cap-mcp-replay and records log_present=False when download fails
    env_ok = _FakeEnv(has_python3=True, download_fails=True)
    asyncio.run(env_ok._install_mcp_replay())
    assert [dst for _, dst in env_ok.uploads] == [
        "/etc/cap-mcp-replay/mcp_replay.py",
        "/etc/cap-mcp-replay/mcp_cassette.json",
    ]
    assert any("chown -R root:root /etc/cap-mcp-replay && chmod 0755 /etc/cap-mcp-replay" in cmd for cmd in env_ok.execs)
    asyncio.run(env_ok.stop(delete=False))
    meta = json.loads((verifier_dir / "mcp-replay-meta.json").read_text(encoding="utf-8"))
    assert meta["replay_active"] is True
    assert meta["log_present"] is False
    assert "RuntimeError: missing log" in meta["log_error"]
