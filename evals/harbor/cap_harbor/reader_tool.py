"""Per-trial SQL channel. Only Harbor's verified reader can submit warehouse statements."""

from __future__ import annotations

import base64
import json
import os
import re
import shlex
import stat
import time
from pathlib import Path

from databricks.sdk.service import sql

from cap_harbor import reader_policy as policy
from cap_harbor.reader_policy import ReaderError, require
from cap_harbor.sandbox_identity import DRIVER_SCOPES, private_sdk_call

VERSION = "controlled_query_v1"
# The original Studio helper is the only starter that may receive this explicitly
# approved substitution. Originals, verifier and reference are never modified.
ORIGINAL = "4eca8147870f4c37b9b9670814dde7d753a292699027af8bad77da534727464f"
CLIENT = Path(__file__).with_name("query_client.py")
DIGEST = policy.sha(CLIENT.read_bytes())
MAX_REPLY = 60 * 1024
MAX_REQUEST = 16384
CONTROL_FILE = "controlled-query"
DIRECTORY = "/tmp/studio-query"
MAX_QUERIES = 128
QUERY_SECONDS = 45  # The reviewed starter waits this long too.
PROBE_SECONDS = 10
# Asset details can describe the other setup's objects to a reader that inherits
# metadata access. Each setup gets its own columns from this tool instead.
MCP_TOOLS = ("ontology_list_domains", "ontology_search")
# Codex records its own resource helpers as MCP calls. They aren't server tools.
CODEX_HELPERS = ("list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource")
DENIED = "Use one supported SELECT against the assigned objects. See query.py --tables and --columns."


def binding(reader, tables, expires):
    return policy.encode({"reader": reader, "tables": tables, "expires": expires, "tool": DIGEST})


def load_binding(leases, source, actor):
    """Authenticate the controller's table list without placing names in arguments or the process environment."""
    digest = source.get("controlled_query")
    require(isinstance(digest, str) and policy.PIN.fullmatch(digest), "sandbox_scope")
    try:
        fd = os.open(leases.parent / CONTROL_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                    and stat.S_IMODE(info.st_mode) == 0o600 and 0 < info.st_size <= 32768, "sandbox_scope")
            raw = f.read(32769)
        require(policy.sha(raw) == digest, "sandbox_scope")
        doc = policy.decode(raw)
        tables, expires = doc["tables"], doc["expires"]
        require(policy.is_uuid(actor) and raw == binding(actor, tables, expires)
                and type(expires) is int and expires > time.time()
                and type(tables) is list and 1 <= len(tables) < 64 and len(set(tables)) == len(tables)
                and all(t.count(".") == 2 and t.partition(".")[0] == source["catalog"]
                        and all(policy.IDENT.fullmatch(part) for part in t.split(".")) for t in tables), "sandbox_scope")
        return tuple(tables), expires
    except Exception:
        pass
    raise ReaderError("sandbox_scope")


def select_query(statement: str, tables: tuple[str, ...]) -> str:
    from cap_harbor.controlled_sql import compile_query

    return compile_query(statement, tables)


def _columns(name, tables):
    if name not in tables:
        raise ValueError
    # The name is a literal member of the controller's validated scope. Even
    # this route cannot take an arbitrary DESCRIBE or return a view definition.
    return "DESCRIBE TABLE " + ".".join(f"`{part}`" for part in name.split("."))


def check_policy(own, forbidden):
    """Run the same compiler as the dispatcher, including negative controls from the approved inventory."""
    from importlib.metadata import version

    require(version("sqlglot") == "30.41.0", "sandbox_scope")
    for name in own:
        require(select_query(f"SELECT 1 FROM {name} LIMIT 0", own), "sandbox_scope")
    for name in forbidden:
        try:
            _columns(name, own)
        except ValueError:
            pass
        else:
            raise ReaderError("isolation")
        for statement in (f"SELECT 1 FROM {name}", f"DESCRIBE TABLE {name}"):
            try:
                select_query(statement, own)
            except ValueError:
                continue
            raise ReaderError("isolation")


def _check_tools(log):
    """Codex refuses a disabled tool when it is called (codex-mcp connection_manager.rs, 0.166.0). Confirm it from its event log.

    Every dispatched MCP call is one mcp_tool_call item there, whatever it
    returned. A missing or unreadable log proves nothing, so it stops too.
    """
    require(log.is_file() and not log.is_symlink(), "handoff")
    events = 0
    for line in log.read_bytes().splitlines():
        if not line.startswith(b"{"):
            continue  # Codex's own stderr shares this file.
        try:
            event = json.loads(line)
        except ValueError:
            require(b"mcp_tool_call" not in line, "handoff")
            continue
        events += 1
        item = event.get("item") if isinstance(event, dict) else None
        if isinstance(item, dict) and item.get("type") == "mcp_tool_call" and event.get("type") != "item.started":
            require(item.get("tool") in MCP_TOOLS + CODEX_HELPERS or item.get("status") == "failed", "sandbox_scope")
    require(events, "handoff")


def check_transcripts(roots, profile):
    """Search ranks what a reader may see, so check what each setup was actually shown before anything is scored.

    The catalogs are disjoint. A name from the other setup or the reference in
    an agent's own log means the comparison was not isolated.
    """
    from harbor.models.trial.result import TrialResult

    sides = [{t.partition(".")[0] for t in reader["tables"]} for reader in profile["readers"]]
    reference = {t.partition(".")[0] for t in profile["protected"]}
    for root, hidden in zip(roots, (sides[1] | reference, sides[0] | reference), strict=True):
        pattern = re.compile(rb"(?<![a-z0-9_])(?:" + b"|".join(re.escape(c.encode()) for c in sorted(hidden)) + rb")(?![a-z0-9_])", re.I)
        logs = [p for p in root.glob("*/*/agent/**/*") if p.is_file() and not p.is_symlink()]
        require(logs, "handoff")
        for path in logs:
            require(not pattern.search(path.read_bytes()), "isolation")
        for path in root.glob("*/*/result.json"):
            if TrialResult.model_validate_json(path.read_bytes()).reward_valid:
                _check_tools(path.parent / "agent/codex.txt")


# These short commands run as the ordinary Sandbox user. No request text is
# interpolated into a command. The model can neither select nor change the
# identity, database endpoint, inventory or client used by the Job.
_TAKE = """
import os, stat, base64
d = os.open('/tmp/studio-query', os.O_DIRECTORY | os.O_NOFOLLOW)
f = os.open('request', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d)
s = os.fstat(f)
if not stat.S_ISREG(s.st_mode) or s.st_size > 16384:
    raise ValueError()
raw = os.read(f, 16385)
if len(raw) != s.st_size:
    raise ValueError()
os.unlink('request', dir_fd=d)
print(base64.b64encode(raw).decode())
"""
_PUT = """
import os, json, base64, re, uuid
d = os.open('/tmp/studio-query', os.O_DIRECTORY | os.O_NOFOLLOW)
data = base64.b64decode(os.environ['STUDIO_REPLY'], validate=True)
name = json.loads(data)['id']
if not re.fullmatch('[a-f0-9]{32}', name):
    raise ValueError()
tmp = uuid.uuid4().hex
with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=d), 'wb') as f:
    f.write(data)
os.link(tmp, name, src_dir_fd=d, dst_dir_fd=d, follow_symlinks=False)
os.unlink(tmp, dir_fd=d)
"""
TAKE = shlex.join(["/usr/bin/python3", "-I", "-S", "-c", _TAKE])
PUT = shlex.join(["/usr/bin/python3", "-I", "-S", "-c", _PUT])


class ReaderTool:
    """Serve only the current command in its existing Sandbox polling loop."""

    folder = DIRECTORY

    def __init__(self, client, scope, source):
        self.tables, self.expires = scope
        self.warehouse, self.catalog = source["warehouse"], source["catalog"]
        self.client = client
        self.used = set()
        self.verified = False
        self.queries = 0
        self.closed = False

    def _submit(self, statement, seconds):
        # The restricted SQL scope can only submit statements, so wait inside this one request.
        return private_sdk_call(
            self.client.statement_execution.execute_statement, warehouse_id=self.warehouse, catalog=self.catalog,
            statement=statement, wait_timeout=f"{seconds}s", row_limit=100, byte_limit=MAX_REPLY,
            on_wait_timeout=sql.ExecuteStatementRequestOnWaitTimeout.CANCEL,
        )

    def _execute(self, statement, *, checking=False, columns=False):
        cfg = self.client.config
        require(not self.closed and time.time() + 2 * QUERY_SECONDS + PROBE_SECONDS + 10 < self.expires, "timeout")
        require(cfg.auth_type == "oauth-m2m" and sorted(cfg.get_scopes()) == sorted(DRIVER_SCOPES), "sandbox_scope")
        reply = self._submit(statement, QUERY_SECONDS)
        require(not self.closed and time.time() < self.expires, "timeout")
        status = reply.status
        # A mistake in the agent's query is the agent's to fix. A permission or
        # service failure is not, and must never be graded as a wrong answer.
        if not checking and status and status.state is sql.StatementState.CANCELED:
            # A queued statement ends the same way as a slow one. Blame the
            # query only if it times out again on a warehouse that just answered.
            probe = self._submit("SELECT 1", PROBE_SECONDS).status
            require(probe and probe.state is sql.StatementState.SUCCEEDED, "warehouse")
            reply = self._submit(statement, QUERY_SECONDS)
            require(not self.closed and time.time() < self.expires, "timeout")
            status = reply.status
            if status and status.state is sql.StatementState.CANCELED:
                return {"error": "The query took too long. Filter or aggregate it further."}
        if (not checking and status and status.state is sql.StatementState.FAILED and
                status.sql_state and status.sql_state.startswith(("42", "22", "21", "0A")) and status.sql_state != "42501"):
            return {"error": "Check column names, grouping and expressions. Use --columns for an assigned object."}
        require(status and status.state is sql.StatementState.SUCCEEDED and not status.error
                and reply.manifest and reply.manifest.schema and reply.result
                and not reply.result.external_links and not reply.result.next_chunk_internal_link
                and reply.result.next_chunk_index is None and reply.manifest.format in (None, sql.Format.JSON_ARRAY), "execution")
        rows = reply.result.data_array or []
        if checking:
            require(rows == [[cfg.client_id, self.catalog]] and not reply.manifest.truncated, "identity")
            self.verified = True
            return {"data": "verified"}
        if columns:
            fields = []
            for row in rows:
                if len(row) < 2 or not row[0] or row[0].startswith("#"):
                    break
                fields.append([row[0], row[1]])
            return {"data": {"columns": ["name", "type"], "rows": fields, "truncated": bool(reply.manifest.truncated)}}
        self.queries += 1
        return {"data": {"columns": [c.name for c in reply.manifest.schema.columns], "rows": rows,
                         "truncated": bool(reply.manifest.truncated)}}

    def reply(self, encoded):
        try:
            require(not self.closed and len(encoded) <= (MAX_REQUEST + 2) // 3 * 4, "handoff")
            raw = base64.b64decode(encoded, validate=True)
            require(len(raw) <= MAX_REQUEST, "handoff")
            request = policy.decode(raw)
            key, op, text = request["id"], request["op"], request["text"]
            require(set(request) == {"id", "op", "text"} and re.fullmatch("[a-f0-9]{32}", key)
                    and key not in self.used and isinstance(text, str) and op in ("check", "select", "columns"), "handoff")
            if len(self.used) < MAX_QUERIES:
                self.used.add(key)
                result = self._answer(op, text)
            else:
                result = {"error": "This trial has used all of its queries."}
            body = policy.encode({"id": key, **result})
            if len(body) > MAX_REPLY:
                body = policy.encode({"id": key, "error": "Select fewer columns or rows."})
            return base64.b64encode(body).decode("ascii")
        except Exception as exc:
            issue = exc.issue if isinstance(exc, ReaderError) else "execution"
        raise ReaderError(issue)

    def _answer(self, op, text):
        if not self.verified:
            require(op == "check" and not text, "sandbox_scope")
            return self._execute("SELECT current_user(), current_catalog()", checking=True)
        if op == "check":
            return {"error": "The assigned query tool is already verified."}
        try:
            statement = _columns(text, self.tables) if op == "columns" else select_query(text, self.tables)
        except ValueError:
            return {"error": DENIED}
        return self._execute(statement, columns=op == "columns")

    async def poll(self, raw):
        code, data, err = await raw(TAKE)
        require(code == 0 and data and not err, "handoff")
        import asyncio

        result = await asyncio.to_thread(self.reply, data.strip())
        require(not self.closed, "handoff")
        code, output, err = await raw(PUT, envs={"STUDIO_REPLY": result})
        require(code == 0 and not output and not err, "handoff")
