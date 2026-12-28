"""Controlled query channel. Real client and Sandbox commands in a temporary folder, synthetic warehouse replies only."""

import asyncio
import base64
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from databricks.sdk.service import sql

from cap_harbor import native_probe, reader_tool as tool
from cap_harbor.reader_policy import ReaderError, encode, sha
from cap_harbor.sandbox_identity import DRIVER_SCOPES
from test_results_rows import result, write

READER = "00000000-0000-4000-8000-00000000000a"
TABLES = ("original.sales.orders", "original.sales.items")
OTHER = ("modeled.gold.orders", "sealed.key.answers")
SOURCE = {"catalog": "original", "warehouse": "a" * 16}
STATE = sql.StatementState


def _reply(rows=(), columns=("n",), state=STATE.SUCCEEDED, sql_state=None, truncated=False, **result):
    return sql.StatementResponse(
        status=sql.StatementStatus(state=state, sql_state=sql_state),
        manifest=sql.ResultManifest(schema=sql.ResultSchema(columns=[sql.ColumnInfo(name=c) for c in columns]), truncated=truncated),
        result=sql.ResultData(data_array=[list(r) for r in rows], **result))


IDENTITY = _reply([(READER, "original")], ("user", "catalog"))


class Warehouse:
    def __init__(self, *replies):
        self.replies, self.calls = list(replies), []

    def execute_statement(self, **kwargs):
        self.calls.append(kwargs)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def _tool(*replies, verified=True, scopes=DRIVER_SCOPES, expires=600):
    warehouse = Warehouse(*replies)
    config = SimpleNamespace(auth_type="oauth-m2m", client_id=READER, get_scopes=lambda: list(scopes))
    served = tool.ReaderTool(SimpleNamespace(config=config, statement_execution=warehouse), (TABLES, int(time.time()) + expires), SOURCE)
    served.verified = verified
    return served, warehouse


def _ask(served, op, text, key="0" * 32):
    raw = json.dumps({"id": key, "op": op, "text": text}).encode()
    return json.loads(base64.b64decode(served.reply(base64.b64encode(raw).decode())))


@pytest.fixture
def mailbox(tmp_path):
    """The same client file and one-line commands a trial uses, with only the folder moved."""
    folder = tmp_path / "query"
    folder.mkdir(mode=0o700)
    info = tmp_path / "source.json"
    info.write_text(json.dumps({**SOURCE, "tables": list(TABLES)}))
    client = tmp_path / "query.py"
    client.write_text(tool.CLIENT.read_text().replace("/tmp/studio-query", str(folder)).replace("/tmp/studio-source.json", str(info)))

    async def raw(script, envs=None):
        script = script.replace("/tmp/studio-query", str(folder)).replace("/usr/bin/python3", sys.executable)
        done = await asyncio.to_thread(subprocess.run, ["/bin/bash", "-c", script], capture_output=True, text=True, env=envs or {})
        return done.returncode, done.stdout, done.stderr

    def run(served, *args):
        async def serve():
            process = subprocess.Popen([sys.executable, "-I", str(client), *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                while process.poll() is None:
                    if (folder / "request").exists():
                        await served.poll(raw)
                    await asyncio.sleep(0.02)
                out, err = process.communicate()
                return process.returncode, out, err
            finally:
                if process.poll() is None:
                    process.kill()
                    process.communicate()
        return asyncio.run(serve())
    return SimpleNamespace(folder=folder, run=run, raw=raw)


def test_agent_commands_round_trip_through_the_trusted_reader(mailbox):
    served, warehouse = _tool(IDENTITY, _reply([("id", "bigint", None), ("day", "date", None), ("# Partition Information", "", "")]),
                              _reply([("3",)], truncated=True), verified=False)
    assert mailbox.run(served, "--check") == (0, "verified\n", "")
    code, out, _ = mailbox.run(served, "--columns", TABLES[0])
    assert code == 0 and json.loads(out) == {"columns": ["name", "type"], "rows": [["id", "bigint"], ["day", "date"]], "truncated": False}
    code, out, _ = mailbox.run(served, "SELECT COUNT(*) AS n FROM orders")
    assert code == 0 and json.loads(out) == {"columns": ["n"], "rows": [["3"]], "truncated": True}
    assert [c["statement"] for c in warehouse.calls] == [
        "SELECT current_user(), current_catalog()", "DESCRIBE TABLE `original`.`sales`.`orders`",
        "SELECT COUNT(*) AS `n` FROM `original`.`sales`.`orders`"]
    assert all(c["warehouse_id"] == SOURCE["warehouse"] and c["row_limit"] == 100 for c in warehouse.calls)
    # Local options and refused queries never reach the warehouse.
    assert json.loads(mailbox.run(served, "--tables")[1]) == list(TABLES)
    for args in ([f"SELECT * FROM {OTHER[0]}"], [f"DESCRIBE TABLE {TABLES[0]}"], ["--columns", OTHER[1]], ["--check"], ["x" * 13000]):
        code, out, err = mailbox.run(served, *args)
        assert code == 1 and not out and err and "modeled" not in err
    assert len(warehouse.calls) == 3
    assert {p.name for p in mailbox.folder.iterdir()} == {"client.lock"}


def test_mailbox_commands_refuse_links_and_never_overwrite(mailbox, tmp_path):
    async def attempt(script, envs=None):
        return await mailbox.raw(script, envs)
    secret = tmp_path / "secret"
    secret.write_text("private")
    (mailbox.folder / "request").symlink_to(secret)
    assert asyncio.run(attempt(tool.TAKE))[0] != 0
    (mailbox.folder / "request").unlink()
    (mailbox.folder / "request").write_bytes(b"x" * (tool.MAX_REQUEST + 1))
    assert asyncio.run(attempt(tool.TAKE))[0] != 0
    key = "b" * 32
    (mailbox.folder / key).symlink_to(secret)
    body = base64.b64encode(json.dumps({"id": key, "data": 1}).encode()).decode()
    assert asyncio.run(attempt(tool.PUT, {"STUDIO_REPLY": body}))[0] != 0
    bad = base64.b64encode(json.dumps({"id": "../escape"}).encode()).decode()
    assert asyncio.run(attempt(tool.PUT, {"STUDIO_REPLY": bad}))[0] != 0
    assert secret.read_text() == "private"


@pytest.mark.parametrize("reply,expected", [
    (_reply(state=STATE.FAILED, sql_state="42703"), "Check column names"), (_reply(state=STATE.FAILED, sql_state="22012"), "Check column names"),
    (_reply(state=STATE.FAILED, sql_state="21000"), "Check column names"),
    (_reply([("x" * tool.MAX_REPLY,)]), "fewer columns"),
])
def test_query_mistakes_return_guidance_to_the_agent(reply, expected):
    served, _ = _tool(reply)
    assert expected in _ask(served, "select", "SELECT id FROM orders")["error"]


def test_only_a_responsive_warehouse_makes_a_timeout_the_agents_mistake():
    slow, alive = _reply(state=STATE.CANCELED), _reply([("1",)])
    served, warehouse = _tool(slow, alive, slow)
    assert "too long" in _ask(served, "select", "SELECT id FROM orders")["error"]
    assert [c["wait_timeout"] for c in warehouse.calls] == ["45s", "10s", "45s"] and warehouse.calls[1]["statement"] == "SELECT 1"
    # It was only queued: the second attempt answers, or reports its real error.
    served, _ = _tool(slow, alive, _reply([("7",)]))
    assert _ask(served, "select", "SELECT id FROM orders")["data"]["rows"] == [["7"]] and served.queries == 1
    served, _ = _tool(slow, alive, _reply(state=STATE.FAILED, sql_state="42703"))
    assert "Check column names" in _ask(served, "select", "SELECT id FROM orders")["error"]
    for busy in (_reply(state=STATE.CANCELED), _reply(state=STATE.FAILED), RuntimeError("private-detail")):
        served, _ = _tool(_reply(state=STATE.CANCELED), busy)
        with pytest.raises(ReaderError) as error:
            _ask(served, "select", "SELECT id FROM orders")
        assert "private-detail" not in str(error.value)


def test_the_client_outlasts_the_job_and_the_lease_covers_a_full_query():
    waits = int(tool.CLIENT.read_text().split("for _ in range(")[1].split(")")[0]) * 0.2
    longest = 2 * tool.QUERY_SECONDS + tool.PROBE_SECONDS
    assert waits > longest + 20 and tool.QUERY_SECONDS <= 50
    served, warehouse = _tool(_reply(), expires=longest + 5)
    with pytest.raises(ReaderError):
        _ask(served, "select", "SELECT id FROM orders")
    assert not warehouse.calls


@pytest.mark.parametrize("reply", [
    _reply(state=STATE.FAILED, sql_state="42501"), _reply(state=STATE.FAILED, sql_state="XX000"), _reply(state=STATE.FAILED),
    _reply(state=STATE.RUNNING), _reply([("1",)], next_chunk_index=1), RuntimeError("private-detail"),
])
def test_access_and_service_failures_stop_the_trial_without_details(reply):
    served, _ = _tool(reply)
    with pytest.raises(ReaderError) as error:
        _ask(served, "select", "SELECT id FROM orders")
    assert error.value.__context__ is None and "private-detail" not in str(error.value)


@pytest.mark.parametrize("reply", [
    _reply([("someone-else", "original")]), _reply([(READER, "modeled")]), _reply([(READER, "original")], truncated=True), _reply(),
])
def test_only_the_assigned_reader_and_catalog_open_the_channel(reply):
    served, _ = _tool(reply, verified=False)
    with pytest.raises(ReaderError):
        _ask(served, "check", "")
    assert not served.verified
    served, warehouse = _tool(verified=False)
    with pytest.raises(ReaderError):
        _ask(served, "select", "SELECT id FROM orders")
    assert not warehouse.calls


def test_scope_expiry_replay_and_budget(monkeypatch):
    for options in (dict(scopes=("ai-gateway",)), dict(expires=20)):
        served, warehouse = _tool(_reply(), **options)
        with pytest.raises(ReaderError):
            _ask(served, "select", "SELECT id FROM orders")
        assert not warehouse.calls
    served, warehouse = _tool(_reply([("1",)]), _reply([("2",)]))
    _ask(served, "select", "SELECT id FROM orders")
    with pytest.raises(ReaderError):
        _ask(served, "select", "SELECT id FROM orders")
    monkeypatch.setattr(tool, "MAX_QUERIES", 1)
    assert "all of its queries" in _ask(served, "select", "SELECT id FROM orders", "1" * 32)["error"]
    served.closed = True
    with pytest.raises(ReaderError):
        _ask(served, "select", "SELECT id FROM orders", "2" * 32)
    assert len(warehouse.calls) == 1


@pytest.mark.parametrize("raw", [b"{}", b"[]", b"not json", b'{"id":"' + b"0" * 32 + b'","id":"x","op":"check","text":""}',
                                 json.dumps({"id": "0" * 32, "op": "drop", "text": ""}).encode(),
                                 json.dumps({"id": "0" * 32, "op": "select", "text": "", "warehouse": "b"}).encode()])
def test_malformed_requests_are_never_interpreted(raw):
    served, warehouse = _tool()
    with pytest.raises(ReaderError):
        served.reply(base64.b64encode(raw).decode())
    assert not warehouse.calls


def _bound(tmp_path, **change):
    leases = tmp_path / "leases"
    leases.mkdir(exist_ok=True)
    fields = {"reader": READER, "tables": list(TABLES), "expires": int(time.time()) + 600, **change}
    body = tool.binding(fields["reader"], fields["tables"], fields["expires"])
    path = tmp_path / tool.CONTROL_FILE
    path.unlink(missing_ok=True)
    path.write_bytes(body)
    path.chmod(0o600)
    return leases, {**SOURCE, "controlled_query": sha(body)}


def test_binding_needs_the_exact_private_file_reader_and_scope(tmp_path):
    leases, source = _bound(tmp_path)
    assert tool.load_binding(leases, source, READER)[0] == TABLES
    refused = [(source, "00000000-0000-4000-8000-00000000000b"), (SOURCE, READER), ({**source, "controlled_query": "0" * 64}, READER),
               ({**source, "catalog": "modeled"}, READER)]
    for candidate, actor in refused:
        with pytest.raises(ReaderError):
            tool.load_binding(leases, candidate, actor)
    path = tmp_path / tool.CONTROL_FILE
    path.chmod(0o644)
    with pytest.raises(ReaderError):
        tool.load_binding(leases, source, READER)
    path.chmod(0o600)
    os.link(path, tmp_path / "second")
    with pytest.raises(ReaderError):
        tool.load_binding(leases, source, READER)
    (tmp_path / "second").unlink()
    path.rename(tmp_path / "moved")
    path.symlink_to(tmp_path / "moved")
    with pytest.raises(ReaderError):
        tool.load_binding(leases, source, READER)
    for change in (dict(expires=int(time.time()) - 1), dict(tables=[]), dict(tables=[TABLES[0]] * 2), dict(tables=[*TABLES, OTHER[0]]),
                   dict(tables=["original.sales.orders; DROP"])):
        leases, source = _bound(tmp_path, **change)
        with pytest.raises(ReaderError):
            tool.load_binding(leases, source, READER)


def test_policy_check_covers_every_registered_object(monkeypatch):
    assert tool.check_policy(TABLES, OTHER) is None
    with pytest.raises(ReaderError, match="isolation"):
        tool.check_policy(TABLES, (*OTHER, TABLES[1]))
    monkeypatch.setattr("importlib.metadata.version", lambda name: "0.0.0")
    with pytest.raises(ReaderError, match="sandbox_scope"):
        tool.check_policy(TABLES, OTHER)


def test_transcripts_must_not_name_the_other_setup_or_the_reference(tmp_path):
    profile = {"readers": [{"tables": ["shop.raw.a"]}, {"tables": ["shop_modeled.gold.a"]}], "protected": ["shop_key.x.y"]}
    roots = [tmp_path / "current", tmp_path / "modeled"]
    with pytest.raises(ReaderError):
        tool.check_transcripts(roots, profile)
    for root, own in zip(roots, ("shop", "shop_modeled"), strict=True):
        log = root / "round-01/trial/agent/sessions/log.jsonl"
        log.parent.mkdir(parents=True)
        log.write_text(json.dumps({"text": f"SELECT 1 FROM `{own}`.x"}))
    assert tool.check_transcripts(roots, profile) is None  # A shared prefix is not the other catalog.
    for index, leaked in ((0, "SHOP_MODELED.gold"), (1, "shop.raw"), (0, "shop_key"), (1, "`shop_key`")):
        extra = roots[index] / "round-01/trial/agent/extra.txt"
        extra.write_text(leaked)
        with pytest.raises(ReaderError, match="isolation"):
            tool.check_transcripts(roots, profile)
        extra.unlink()


def _event(tool_name, status="completed", kind="item.completed", item="mcp_tool_call"):
    return json.dumps({"type": kind, "item": {"id": "1", "type": item, "server": "ontology", "tool": tool_name, "status": status}})


ASSET = "ontology_get_asset_info"


@pytest.mark.parametrize("log,issue", [
    ([_event("ontology_search"), _event("ontology_list_domains")], None),
    # Codex refused it, or the agent only printed the words.
    ([_event("ontology_search"), _event(ASSET, "in_progress", "item.started"), _event(ASSET, "failed")], None),
    ([json.dumps({"type": "item.completed", "item": {"type": "command_execution", "output": _event(ASSET)}})], None),
    (["warning: mcp_tool_call", _event("ontology_search")], None),
    ([_event(name) for name in tool.CODEX_HELPERS], None),
    # The reply shape and log size never matter.
    ([_event("ontology_search"), _event(ASSET)], "sandbox_scope"),
    (["{" + "," * 200_000, _event(ASSET)], "sandbox_scope"),
    ([_event("another_tool")], "sandbox_scope"),
    ([_event(ASSET)[:-9], _event("ontology_search")], "handoff"),
    (["no events"], "handoff"), ([], "handoff"), (None, "handoff"),
])
def test_only_the_enabled_tools_may_have_run(tmp_path, log, issue):
    profile = {"readers": [{"tables": ["shop.raw.a"]}, {"tables": ["shop_modeled.gold.a"]}], "protected": ["shop_key.x.y"]}
    roots = [tmp_path / "current", tmp_path / "modeled"]
    for root in roots:
        write(root / "round-01" / "trial", result("trial", "work", "aa", reward=0))
        agent = root / "round-01/trial/agent"
        agent.mkdir()
        (agent / "session.jsonl").write_text("{}")
        lines = [_event("ontology_search")] if root == roots[0] else log
        if lines is not None:
            (agent / "codex.txt").write_text("\n".join(lines))
    if issue is None:
        assert tool.check_transcripts(roots, profile) is None
    else:
        with pytest.raises(ReaderError, match=issue):
            tool.check_transcripts(roots, profile)


NAMES = (TABLES[0], *OTHER)
FOUND = {"isError": False, "content": [{"type": "text", "text": "{}"}], "structuredContent": {"snippets": [], "pages": [], "errors": []}}


@pytest.mark.parametrize("change,expected", [
    ({}, "verified"),
    ({"structuredContent": {"snippets": [{"text": "original only"}], "pages": []}}, "verified"),
    ({"structuredContent": {"snippets": [{"referenced_tables": ["modeled.gold.orders"]}], "pages": []}}, "definition"),
    ({"content": [{"type": "text", "text": "see SEALED.key"}]}, "definition"),
    ({"structuredContent": {"snippets": [], "pages": [], "errors": [{"code": "X"}]}}, "tools_unavailable"),
    ({"structuredContent": {"pages": []}}, "tools_unavailable"), ({"isError": True}, "tools_unavailable"),
    ({"unexpected": 1}, "tools_unavailable"),
])
def test_search_control_needs_a_complete_reply_without_the_other_setup(change, expected):
    calls = []

    def post(method, params, request_id):
        calls.append((method, params["name"], request_id))
        return {**FOUND, **change}
    assert native_probe._search_controls((post, 7), NAMES) == expected
    assert calls[0] == ("tools/call", "ontology_search", 7) and all(c[1] == "ontology_search" for c in calls)
    assert expected != "verified" or [c[2] for c in calls] == [7, 8, 9]


@pytest.mark.parametrize("status,expected", [(403, "searched"), (200, "sandbox_scope"), (404, "sandbox_scope"), (429, "sandbox_scope")])
def test_controlled_sandbox_must_have_no_sql(monkeypatch, status, expected):
    sent = []

    class Connection:
        def __init__(self, host, timeout):
            assert host == "workspace.example"

        def request(self, method, path, *args, **kwargs):
            self.sql = method == "POST"
            sent.append((method, path))

        def getresponse(self):
            return _Response(status if self.sql else 403)

        def close(self):
            pass

    class _Response:
        def __init__(self, code):
            self.status = code

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

    monkeypatch.setattr(native_probe.http.client, "HTTPSConnection", Connection)
    monkeypatch.setattr(native_probe, "_search_controls", lambda *_: "searched")
    assert native_probe._reader_controls("workspace.example", "x", (None, 1), NAMES, warehouse="a" * 16) == expected
    assert sent[-1] == ("POST", "/api/2.0/sql/statements") and len(sent) == 10
    with pytest.raises(ValueError):
        native_probe._reader_controls("workspace.example", "x", (None, 1), NAMES, warehouse="../a")


def test_reviewed_starter_and_client_are_pinned():
    assert tool.DIGEST == sha(tool.CLIENT.read_bytes()) and len(tool.ORIGINAL) == 64
    assert tool.binding(READER, list(TABLES), 1) == encode({"reader": READER, "tables": list(TABLES), "expires": 1, "tool": tool.DIGEST})
    imports = [line for line in Path(tool.CLIENT).read_text().splitlines() if line.startswith(("import", "from"))]
    assert not any("databricks" in line for line in imports)
