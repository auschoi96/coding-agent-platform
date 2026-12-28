"""Exercise the pinned SDK's request and response types against synthetic transports only."""

import io
import json
import logging
import shlex
import sys
import threading
import traceback
from types import SimpleNamespace
from unittest.mock import Mock, call
from urllib.parse import urlsplit

import pytest
from databricks.sdk.core import Config
from databricks.sdk.errors import DeadlineExceeded, NotFound, PermissionDenied, Unauthenticated
from databricks.sdk.service import sandbox as sb
from requests import Response
from requests.adapters import BaseAdapter
from requests.exceptions import ReadTimeout

from cap_harbor import ontology_access, reader_checks as checks, sandbox_lifecycle

WAREHOUSE = "a" * 16
GROUP = "cap-study-model-42-prod-coding_astra"
TABLES = (("source.raw.a", "source.raw.b"), ("model.gold.x", "model.gold.y"))
ANSWERS = ("sealed.key.first", "more.key.last")
PRIVATE = "synthetic-private-detail"
SQL = "/api/2.0/sql/statements"
UC = "/api/2.1/unity-catalog"
SUCCESS = {"state": "SUCCEEDED"}
DENIED = {"state": "FAILED", "sql_state": "42501", "error": {"error_code": "BAD_REQUEST", "message": PRIVATE}}


def _statement(status, **extra):
    return {"statement_id": "synthetic-id", "status": status, **extra}


def _membership(client_id, member="true"):
    return _statement(SUCCESS, result={"data_array": [[client_id, member]], "row_count": 1},
                      manifest={"total_row_count": 1, "total_chunk_count": 1, "truncated": False})


def _forbidden():
    return PermissionDenied(PRIVATE, error_code="PERMISSION_DENIED")


class _Transport:
    """Only the fixed SQL and single-object UC endpoints are available."""

    def __init__(self, own, config):
        self._cfg = config
        self.statements = []
        self.cancelled = []
        self.polled = []
        self.after_cancel = _statement({"state": "CANCELED"})
        self.catalogs = []
        self.tables = []
        self.streams = []
        self.responses = {name: _statement(SUCCESS) for name in own}
        self.responses[GROUP] = _membership(config.client_id)
        self.visible = {name: True for name in own}
        self.visible.update({name.split(".")[0]: True for name in own})
        self.metadata = {}
        self.lookups = []
        self.first = None

    def do(self, method, path, *, headers, body=None, query=None, raw=False):
        assert headers.get("X-Databricks-Workspace-Id") == self._cfg.workspace_id
        if (method, path) == ("POST", SQL):
            if not self.statements and self.first:
                self.first()
            self.statements.append(body)
            target = body["parameters"][0]["value"].replace("`", "")
            value = self.responses.get(target, _statement(DENIED))
        elif (method, path) == ("POST", SQL + "/synthetic-id/cancel"):
            self.cancelled.append(path)
            return {}
        elif (method, path) == ("GET", SQL + "/synthetic-id"):
            self.polled.append(path)
            value = self.after_cancel
        elif (method == "GET" and path.startswith(UC + "/") and not path.endswith("/exists")
              and (not path.startswith(UC + "/catalogs/") or not raw or query == {"include_browse": False})):
            kind, name = path[len(UC) + 1:].split("/")
            assert kind in ("catalogs", "schemas", "tables") and type(query["include_browse"]) is bool
            key = kind, name, query["include_browse"]
            self.lookups.append(key)
            value = self.metadata.get(key, _forbidden())
            if not isinstance(value, Exception) and raw:
                stream = Mock()
                stream.read.side_effect = lambda: pytest.fail("read table or positive control body")
                self.streams.append(stream)
                return {"contents": stream}
        elif method == "GET" and path.startswith(UC + "/catalogs/"):
            assert raw and query == {"include_browse": True}
            name = path.split("/")[-1]
            self.catalogs.append(name)
            value = self.visible.get(name, _forbidden())
            if value is True:
                stream = Mock()
                stream.read.side_effect = lambda: pytest.fail("read catalog metadata")
                self.streams.append(stream)
                return {"contents": stream}
        elif method == "GET" and path.startswith(UC + "/tables/") and path.endswith("/exists"):
            name = path.split("/")[-2]
            self.tables.append(name)
            value = self.visible.get(name, _forbidden())
            if not isinstance(value, Exception):
                return {"table_exists": value}
        else:
            pytest.fail("Unexpected API operation")
        if isinstance(value, Exception):
            raise value
        return value


def _reader(index):
    config = SimpleNamespace(host="https://workspace.example.invalid", workspace_id="42", auth_type="oauth-m2m",
                             client_id=f"aaaaaaaa-0000-0000-0000-00000000000{index}")
    api = Mock()
    api.create_sandbox.side_effect = lambda sandbox, sandbox_id: sb.Sandbox(name="sandboxes/" + sandbox_id)
    removed = set()
    def observe(name):
        if name in removed:
            raise NotFound(PRIVATE)
        return sb.Sandbox(name=name, display_name=api.create_sandbox.call_args.kwargs["sandbox"].display_name,
                          status=sb.SandboxStatus(state=sb.SandboxState.SANDBOX_STATE_RUNNING))

    api.get_sandbox.side_effect = observe
    api.delete_sandbox.side_effect = removed.add
    api.execute_command_sync.return_value = sb.ExecuteCommandSyncResponse(
        exit_code=0, stdout="verified\n", status=sb.ExecuteCommandStatus.EXECUTE_COMMAND_STATUS_COMPLETED,
    )
    return SimpleNamespace(config=config, api_client=_Transport(TABLES[index], config), sandbox=api)


@pytest.fixture
def pair(monkeypatch):
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    monkeypatch.setattr(sandbox_lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))
    return _reader(0), _reader(1)


def _check(pair, **kwargs):
    return checks.check_pair(pair, **{"warehouse_id": WAREHOUSE, "group": GROUP, "tables": TABLES, "protected": ANSWERS, **kwargs})


def _fails(pair, issue, *, probed=False, **kwargs):
    with pytest.raises(RuntimeError) as caught:
        _check(pair, **kwargs)
    assert isinstance(caught.value, checks.ReaderCheckError)
    assert caught.value.issue == issue
    assert str(caught.value) == "READER_CHECK_UNAVAILABLE: " + issue
    assert caught.value.__context__ is caught.value.__cause__ is None
    assert PRIVATE not in "".join(traceback.format_exception(caught.value))
    if not probed:
        for client in pair:
            client.sandbox.create_sandbox.assert_not_called()
    return caught.value


def test_both_readers_exact_targets_no_rows_and_disposable_tools(pair, capsys):
    sql_start = threading.Barrier(2, timeout=3)
    sandbox_start = threading.Barrier(2, timeout=3)

    def start(sandbox, sandbox_id):
        assert all(c.api_client.tables[-1] == ANSWERS[-1] for c in pair)
        sandbox_start.wait()
        return sb.Sandbox(name="sandboxes/" + sandbox_id)

    for client in pair:
        client.api_client.first = sql_start.wait
        client.sandbox.create_sandbox.side_effect = start
    assert _check(pair) is None
    assert capsys.readouterr() == ("", "")
    for i, client in enumerate(pair):
        transport = client.api_client
        names = TABLES[i] + TABLES[1 - i] + ANSWERS
        assert transport.statements[0] == {
            "statement": "SELECT current_user(), is_account_group_member(:group_name)", "row_limit": 1,
            "warehouse_id": WAREHOUSE, "wait_timeout": "50s", "on_wait_timeout": "CANCEL",
            "parameters": [{"name": "group_name", "value": GROUP}],
        }
        assert transport.statements[1:] == [{
            "statement": "SELECT 1 FROM IDENTIFIER(:target) WHERE FALSE LIMIT 0", "row_limit": 1,
            "warehouse_id": WAREHOUSE, "wait_timeout": "50s", "on_wait_timeout": "CANCEL",
            "parameters": [{"name": "target", "value": "`" + name.replace(".", "`.`") + "`"}],
        } for name in names]
        assert not transport.cancelled and transport.tables == list(names)
        assert sorted(transport.catalogs) == ["model", "more", "sealed", "source"]
        for stream in transport.streams:
            stream.close.assert_called_once_with()
        sandbox = client.sandbox
        sandbox.create_sandbox.assert_called_once()
        sandbox.execute_command_sync.assert_called_once()
        script = sandbox.execute_command_sync.call_args.kwargs["args"][1]
        args = shlex.split(script.split(ontology_access.SANDBOX_TOKEN_COMMAND + " | ", 1)[1])
        assert args[-5:] == ["access", "workspace.example.invalid", "/ai-gateway/mcp-services/system.ai.genie_one_mcp",
                             "ontology_get_asset_info,ontology_list_domains,ontology_search", "tools"]
        sandbox.delete_sandbox.assert_called_once_with("sandboxes/" + sandbox.create_sandbox.call_args.kwargs["sandbox_id"])


def _restricted(pair):
    for client in pair:
        client.config.get_scopes = lambda: list(reversed(checks.DRIVER_SCOPES))
        api = client.api_client
        def request(method, path, *, original=api.do, client=client, **kwargs):
            if method == "GET" and path.startswith("/api/2.0/sandboxes/"):
                obj = client.sandbox.get_sandbox(path.removeprefix("/api/2.0/")).as_dict()
                obj["spec"] = {"identity": {"databricks_access_token_included": True,
                                            "api_scopes": ["ai-gateway", "sql:restricted-query"]}}
                return obj
            return original(method, path, **kwargs)
        api.do = request
    return dict(restricted_sandbox=True, witnessed_keys=True, protected=ANSWERS[:1])


def test_restricted_readers_require_sql_and_an_attested_sandbox_for_each_side(pair, capsys):
    options = _restricted(pair)
    pair[0].api_client.responses["model.information_schema.columns"] = _statement(SUCCESS, result={"row_count": 0})
    assert _check(pair, **options) == "hidden"
    assert capsys.readouterr() == ("", "")
    for i, client in enumerate(pair):
        forbidden = TABLES[1 - i] + options["protected"]
        schema_queries = []
        described = []
        for statement in client.api_client.statements:
            sql = statement["statement"]
            target = statement["parameters"][0]["value"].replace("`", "")
            if sql.startswith("DESCRIBE"):
                described.append(target)
            if target.endswith(".information_schema.columns"):
                assert all(f"'{t.partition('.')[2]}'" in sql for t in forbidden if t.split(".")[0] == target.split(".")[0])
                schema_queries.append(target)
        assert described == list(forbidden)
        assert len(schema_queries) == 2
        assert not client.api_client.catalogs and not client.api_client.lookups
        client.sandbox.create_sandbox.assert_called_once()
        created = client.sandbox.create_sandbox.call_args.kwargs["sandbox"]
        assert created.spec.as_dict()["identity"] == {
            "api_scopes": ["sql:restricted-query", "ai-gateway"],
        }
        script = client.sandbox.execute_command_sync.call_args.kwargs["args"][1]
        args = shlex.split(script.split(ontology_access.SANDBOX_TOKEN_COMMAND + " | ", 1)[1])
        assert args[-8] == "reader" and args[-3:] == [TABLES[i][0], TABLES[1 - i][0], ANSWERS[0]]
        client.sandbox.delete_sandbox.assert_called_once()


def test_restricted_preflight_never_upgrades_unverified_credentials_or_approvals(pair):
    options = _restricted(pair)
    for change in (dict(witnessed_keys=False), dict(protected=ANSWERS), dict(restricted_sandbox=1),
                   dict(allow_synthetic_names=True)):
        _fails(pair, "sandbox_scope", **(options | change))
    pair[1].config.get_scopes = lambda: [*checks.DRIVER_SCOPES, "unity-catalog:read"]
    _fails(pair, "sandbox_scope", **options)
    assert not any(c.api_client.statements for c in pair)


def test_restricted_preflight_detects_definitions_independently_of_data_and_gateway(pair):
    options = _restricted(pair)
    pair[0].api_client.responses["model.information_schema.columns"] = _statement(SUCCESS, result={"data_array": [["1"]]})
    assert _fails(pair, "sql_columns", **options).side == "current"
    # Denial of rows is insufficient if DESCRIBE works.
    pair = _reader(0), _reader(1)
    options = _restricted(pair)
    original = pair[1].api_client.do
    def request(method, path, **kwargs):
        if (path == SQL and kwargs["body"]["statement"].startswith("DESCRIBE")
                and "sealed" in kwargs["body"]["parameters"][0]["value"]):
            return _statement(SUCCESS, result={"row_count": 1, "data_array": [[PRIVATE]]})
        return original(method, path, **kwargs)
    pair[1].api_client.do = request
    assert _fails(pair, "sql_definition", **options).side == "modeled-data"


def test_mcp_asset_failure_is_not_reported_as_a_sql_or_data_read_failure(pair):
    options = _restricted(pair)
    pair[0].sandbox.execute_command_sync.return_value = sb.ExecuteCommandSyncResponse(
        exit_code=1, stdout="definition\n", status=sb.ExecuteCommandStatus.EXECUTE_COMMAND_STATUS_COMPLETED)
    assert _fails(pair, "mcp_definition", probed=True, **options).side == "current"
    for client in pair:
        client.sandbox.delete_sandbox.assert_called_once()


def test_restricted_preflight_rejects_a_scope_mismatch_before_exec_and_joins_both_cleanups(pair):
    options = _restricted(pair)
    original = pair[0].api_client.do
    def request(method, path, **kwargs):
        result = original(method, path, **kwargs)
        if path.startswith("/api/2.0/sandboxes/"):
            result["spec"]["identity"]["api_scopes"].append("unity-catalog:read")
        return result
    pair[0].api_client.do = request
    assert _fails(pair, "sandbox_scope", probed=True, **options).side == "current"
    pair[0].sandbox.execute_command_sync.assert_not_called()
    for client in pair:
        client.sandbox.delete_sandbox.assert_called_once()


def test_pinned_sdk_short_clients_and_streamed_catalog_status_only(pair, monkeypatch):
    # Exercise the real Config copy, HTTP serialization and 403 mapping with
    # no credential source, host discovery, DNS or external transport.
    monkeypatch.setattr(Config, "_load_from_env", lambda self: None)
    monkeypatch.setattr(Config, "_resolve_host_metadata", lambda self: None)

    class Offline(BaseAdapter):
        def __init__(self, own, client_id):
            self.own = own
            self.client_id = client_id
            self.streams = []

        def send(self, request, *, timeout, stream, **kwargs):
            url = urlsplit(request.url)
            assert url.hostname == "workspace.example.invalid" and "Authorization" not in request.headers
            assert request.headers["X-Databricks-Workspace-Id"] == "42"
            response = Response()
            response.url, response.request, response.status_code = request.url, request, 200
            if url.path == SQL:
                assert timeout == 55 and not stream
                name = json.loads(request.body)["parameters"][0]["value"].replace("`", "")
                body = _membership(self.client_id) if name == GROUP else _statement(SUCCESS if name in self.own else DENIED)
            elif url.path.startswith(UC):
                assert timeout == 10
                if url.path.startswith(UC + "/catalogs/"):
                    assert stream and url.query == "include_browse=true"
                    if any(t.startswith(url.path.split("/")[-1] + ".") for t in self.own):
                        response.raw = Mock(spec=io.BytesIO)
                        response.raw.read.side_effect = lambda *a, **k: pytest.fail("read catalog body")
                        self.streams.append(response.raw)
                        return response
                elif url.path.endswith("/exists") and url.path.split("/")[-2] in self.own:
                    response.raw = io.BytesIO(b'{"table_exists":true}')
                    return response
                response.status_code = 403
                body = {"error_code": "PERMISSION_DENIED", "message": PRIVATE}
            else:
                pytest.fail("Unexpected API operation")
            response.raw = io.BytesIO(json.dumps(body).encode())
            return response

    for client, own in zip(pair, TABLES):
        strategy = Mock(return_value=lambda: {})
        strategy.auth_type.return_value = "oauth-m2m"
        client.config = Config(**vars(client.config), credentials_strategy=strategy, http_adapter=Offline(own, client.config.client_id),
                               http_timeout_seconds=15, retry_timeout_seconds=1)
    assert _check(pair) is None
    for client in pair:
        assert client.config.http_timeout_seconds == 15 and client.config.http_adapter.streams
        for stream in client.config.http_adapter.streams:
            stream.close.assert_called_once_with()


@pytest.mark.parametrize("bad,issue", [
    ({"tables": ()}, "access"), ({"tables": ((), TABLES[1])}, "access"),
    ({"tables": (TABLES[0], list(TABLES[1]))}, "access"),
    ({"protected": ()}, "access"), ({"protected": "a.b.c"}, "access"), ({"protected": ("source.raw.b",)}, "isolation"),
    ({"protected": tuple(f"p.s.t{i}" for i in range(61))}, "access"),
    ({"tables": (TABLES[0], ("source.other.c",))}, "isolation"),
    ({"tables": (TABLES[0], ("one.view.a", "two.view.b"))}, "isolation"),
    ({"protected": ("model.key.z",)}, "isolation"), ({"protected": ("system.key.z",)}, "isolation"),
    ({"protected": (ANSWERS[0], ANSWERS[0])}, "access"),
    ({"warehouse_id": "wh\n"}, "warehouse"), ({"warehouse_id": ""}, "warehouse"),
    ({"group": None}, "model"), ({"group": GROUP + "'"}, "model"), ({"group": "account users"}, "model"),
    ({"group": GROUP.replace("42", "43")}, "model"), ({"group": GROUP.replace("astra", "other")}, "model"),
    ({"domains": ("tools",)}, "tools"), ({"domains": ("tools", "A" * 64)}, "tools"),
    ({"domains": ("tools", PRIVATE)}, "tools"),
])
def test_invalid_input_before_any_calls(pair, bad, issue):
    _fails(pair, issue, **bad)
    assert not any(c.api_client.statements for c in pair)


@pytest.mark.parametrize("sizes", [(20, 37), (32, 31)])
def test_larger_asymmetric_pair_checks_every_approved_object(pair, sizes):
    tables = tuple(tuple(f"c{side}.db.t{i}" for i in range(n)) for side, n in enumerate(sizes))
    for client, own in zip(pair, tables):
        client.api_client = _Transport(own, client.config)
    assert _check(pair, tables=tables, protected=ANSWERS[:1]) is None
    for client in pair:
        assert len(client.api_client.statements) == len(client.api_client.tables) + 1 == sum(sizes) + 2


def test_named_group_is_bound_for_both_readers_without_workspace_override(pair):
    group = "cap-study-model-42-test-2-coding_default"
    for client in pair:
        client.config.workspace_id = None
        client.api_client.responses[group] = client.api_client.responses.pop(GROUP)
    assert _check(pair, group=group) is None
    for client in pair:
        assert client.api_client.statements[0]["parameters"] == [{"name": "group_name", "value": group}]


@pytest.mark.parametrize("index,side", [(0, "current"), (1, "modeled-data")])
@pytest.mark.parametrize("change,issue", [
    (lambda r: _membership(PRIVATE), "identity"),
    (lambda r: _membership(r, None), "membership"),
    (lambda r: _membership(r, "TRUE"), "membership"),
    (lambda r: _membership(r, True), "membership"),
    (lambda r: _statement(SUCCESS), "execution"),
    (lambda r: _statement(DENIED), "execution"),
    (lambda r: _statement(SUCCESS, result={"data_array": [[r, "true"], [r, "true"]]}), "execution"),
    (lambda r: _statement(SUCCESS, result={"data_array": [[r, "true", PRIVATE]]}), "execution"),
    (lambda r: _statement(SUCCESS, result={"data_array": [{r: 1, "true": 2}]}), "execution"),
    (lambda r: {**_membership(r), "manifest": {"truncated": True}}, "execution"),
    (lambda r: {**_membership(r), "manifest": {"format": "CSV"}}, "execution"),
    (lambda r: {**_membership(r), "manifest": {"schema": {"column_count": 3}}}, "execution"),
    (lambda r: {**_membership(r), "manifest": {"total_row_count": 2}}, "execution"),
    (lambda r: {**_membership(r), "result": {"data_array": [[r, "true"]], "next_chunk_index": 1}}, "execution"),
    (lambda r: {**_membership(r), "status": {**SUCCESS, "error": {"message": PRIVATE}}}, "execution"),
    (lambda r: {**_membership(r), "status": {**SUCCESS, "sql_state": "42501"}}, "execution"),
    (lambda r: _statement({**DENIED, "error": {"error_code": "UNAUTHENTICATED"}}), "credential"),
    (lambda r: Unauthenticated(PRIVATE), "credential"),
    (lambda r: _forbidden(), "warehouse"),
    (lambda r: ReadTimeout(PRIVATE), "timeout"),
    (lambda r: RuntimeError(PRIVATE), "execution"),
])
def test_membership_must_be_positive_for_the_actual_reader_before_either_table_probe(pair, index, side, change, issue):
    client = pair[index]
    client.api_client.responses[GROUP] = change(client.config.client_id)
    error = _fails(pair, issue)
    assert error.side == side and client.config.client_id not in str(error)
    assert all(len(c.api_client.statements) == 1 and not c.api_client.tables for c in pair)


def test_late_group_check_stops_before_lease_expiry(pair, monkeypatch):
    clock = SimpleNamespace(monotonic=lambda: 0, time=lambda: 100, sleep=Mock())
    monkeypatch.setattr(checks, "time", clock)
    for client in pair:
        client.api_client.responses[GROUP] = _membership(client.config.client_id, "false")
    assert _fails(pair, "membership", expires_at=107).side is None
    clock.sleep.assert_not_called()
    _fails(pair, "timeout", expires_at=100)
    assert all(len(c.api_client.statements) == 1 for c in pair)


def test_no_single_side_on_shared_failure_and_no_late_membership(pair):
    for client in pair:
        api = client.api_client
        api.after_cancel = api.responses[GROUP]
        api.responses[GROUP] = _statement({"state": "RUNNING"})
    assert _fails(pair, "timeout").side is None
    for client in pair:
        api = client.api_client
        assert len(api.cancelled) == len(api.polled) == len(api.statements) == 1


@pytest.mark.parametrize("outcome", ["ready", "absent", "different", "denied"])
def test_late_sql_group_visibility_does_not_restart_the_lease_or_repeat_other_work(pair, monkeypatch, outcome):
    waits = []
    client = pair[1]
    api = client.api_client
    api.responses[GROUP] = _membership(client.config.client_id, "false")

    def wait(seconds):
        waits.append(seconds)
        assert all(not c.api_client.tables and not c.sandbox.create_sandbox.called for c in pair)
        if len(waits) == 2 and outcome != "absent":
            api.responses[GROUP] = _forbidden() if outcome == "denied" else _membership(
                PRIVATE if outcome == "different" else client.config.client_id)

    monkeypatch.setattr(checks, "time", SimpleNamespace(monotonic=lambda: sum(waits), sleep=wait))
    if outcome == "ready":
        assert _check(pair) is None
        assert all(c.sandbox.create_sandbox.call_count == 1 for c in pair)
    else:
        reason = {"absent": "membership", "different": "identity", "denied": "warehouse"}[outcome]
        assert _fails(pair, reason).side == "modeled-data"
        assert all(not c.api_client.tables for c in pair)
    assert waits == list(checks._MEMBERSHIP_DELAYS if outcome == "absent" else checks._MEMBERSHIP_DELAYS[:2])
    assert sum(s["statement"] == checks._MEMBERSHIP for s in api.statements) == 1 + len(waits)
    assert sum(s["statement"] == checks._MEMBERSHIP for s in pair[0].api_client.statements) == 1


@pytest.mark.parametrize("name", [
    "a.b", "a.b.c.d", "a.b.", "a..c", "a.b.c\n", " a.b.c", "а.b.c", "a.b.c;SELECT", "a.b.`c`",
    "a.b.c--", "a.b.*", "a.b.c/../d", "a.b." + "c" * 129, "a.b.t()", "SOURCE.raw.b", None,
])
def test_malformed_identifier_never_submitted(pair, name):
    _fails(pair, "access", protected=(*ANSWERS, name))
    assert not any(c.api_client.statements for c in pair)


@pytest.mark.parametrize("case", ["local", "runtime", "host", "workspace", "same_id", "bad_id", "same_client", "one"])
def test_requires_verified_distinct_clients_in_job(pair, monkeypatch, case):
    config = pair[1].config
    if case == "local":
        monkeypatch.delenv("DATABRICKS_RUNTIME_VERSION")
    elif case == "runtime":
        config.auth_type = "runtime"
    elif case == "host":
        config.host = "https://different.example.invalid"
    elif case == "workspace":
        config.workspace_id = "43"
    elif case == "same_id":
        config.client_id = pair[0].config.client_id.upper()
    elif case == "bad_id":
        config.client_id = ""
    elif case == "same_client":
        pair = (pair[0], pair[0])
    elif case == "one":
        pair = pair[:1]
    _fails(pair, "reader")
    assert not any(c.api_client.statements for c in pair)


@pytest.mark.parametrize("side", [0, 1])
@pytest.mark.parametrize("reason", ["own_denied", "other_readable", "answers_readable"])
def test_no_partial_coverage(pair, side, reason):
    target = {"own_denied": TABLES[side][-1], "other_readable": TABLES[1 - side][-1],
              "answers_readable": ANSWERS[-1]}[reason]
    pair[side].api_client.responses[target] = _statement(DENIED if reason == "own_denied" else SUCCESS)
    _fails(pair, "access" if reason == "own_denied" else "isolation")


@pytest.mark.parametrize("bad,issue", [
    (NotFound(PRIVATE), "warehouse"), (_forbidden(), "warehouse"), (RuntimeError(PRIVATE), "access"),
    (ReadTimeout(PRIVATE), "timeout"), (DeadlineExceeded(PRIVATE), "timeout"), (Unauthenticated(PRIVATE), "reader"),
    (_statement({**DENIED, "error": {"error_code": "DEADLINE_EXCEEDED"}}), "timeout"),
    (_statement({**DENIED, "error": {"error_code": "UNAUTHENTICATED"}}), "reader"),
])
def test_service_errors_are_never_an_object_denial(pair, bad, issue):
    pair[1].api_client.responses[ANSWERS[-1]] = bad
    _fails(pair, issue)


@pytest.mark.parametrize("bad", [
    _statement({"state": "CLOSED"}),
    _statement({"state": "FAILED", "error": {"message": "PERMISSION_DENIED SQLSTATE: 42501"}}),
    _statement({**DENIED, "sql_state": "42P01"}), _statement({**DENIED, "sql_state": "42501 "}),
    _statement({**DENIED, "error": {"error_code": "NOT_FOUND"}}),
    _statement({**DENIED, "error": {"error_code": "UNKNOWN"}}),
    _statement(DENIED, result={"data_array": [[PRIVATE]]}), {"status": DENIED},
])
def test_only_explicit_sql_denial_counts(pair, bad):
    pair[1].api_client.responses[ANSWERS[-1]] = bad
    _fails(pair, "access")


@pytest.mark.parametrize("bad", [
    _statement(SUCCESS, manifest={"total_row_count": 1}), _statement(SUCCESS, manifest={"truncated": True}),
    _statement(SUCCESS, result={"data_array": [[PRIVATE]]}), _statement(SUCCESS, result={"row_count": 1}),
    _statement(SUCCESS, result={"external_links": [{"external_link": PRIVATE}]}),
    _statement(SUCCESS, result={"next_chunk_internal_link": PRIVATE}),
    _statement({**SUCCESS, "error": {"message": PRIVATE}}), _statement({**SUCCESS, "sql_state": "42501"}),
])
def test_no_returned_values_or_ambiguous_success(pair, bad):
    pair[0].api_client.responses[TABLES[0][0]] = bad
    _fails(pair, "access")


@pytest.mark.parametrize("state", ["RUNNING", "PENDING", "CANCELED", "UNKNOWN", None])
def test_cold_or_nonterminal_never_authorizes_and_cancels_outstanding(pair, state):
    api = pair[1].api_client
    api.responses[ANSWERS[0]] = _statement({"state": state} if state else None)
    _fails(pair, "access" if state in ("UNKNOWN", None) else "timeout")
    assert api.cancelled == ([] if state == "CANCELED" else [SQL + "/synthetic-id/cancel"])
    assert api.polled == ([] if state == "CANCELED" else [SQL + "/synthetic-id"])


@pytest.mark.parametrize("outcome,polls,issue", [
    (_statement({"state": "RUNNING"}), 3, "access"), (_statement(SUCCESS), 1, "timeout"),
    (_statement(DENIED), 1, "timeout"), (NotFound(PRIVATE), 1, "access"),
    ({"statement_id": "unrelated", "status": SUCCESS}, 1, "access"),
])
def test_cancel_reconciliation_is_bounded_and_cannot_prove_access(pair, outcome, polls, issue, monkeypatch):
    monkeypatch.setattr(checks, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))
    api = pair[0].api_client
    api.responses[ANSWERS[-1]] = _statement({"state": "RUNNING"})
    api.after_cancel = outcome
    _fails(pair, issue)
    assert len(api.cancelled) == 1 and len(api.polled) == polls


def test_no_followup_on_untrusted_statement_path(pair):
    api = pair[0].api_client
    api.responses[TABLES[0][0]] = {"status": {"state": "PENDING"}, "statement_id": "../other"}
    _fails(pair, "access")
    assert not api.cancelled


def test_deadline_never_uses_async_or_accepts_late_success(pair, monkeypatch):
    clock = SimpleNamespace(now=0)
    clock.monotonic = lambda: clock.now
    monkeypatch.setattr(checks, "time", clock)
    pair[0].api_client.first = lambda: setattr(clock, "now", checks._SQL_SECONDS + sum(checks._MEMBERSHIP_DELAYS) - 4)
    _fails(pair, "timeout")
    assert len(pair[0].api_client.statements) == 1
    assert all(int(body["wait_timeout"][:-1]) >= 5 for c in pair for body in c.api_client.statements)


@pytest.mark.parametrize("target,visible,reason", [
    ("model", True, "metadata"), ("more", True, "metadata"), ("sealed", True, "metadata"),
    (TABLES[1][-1], True, "metadata"), (ANSWERS[-1], True, "metadata"),
    ("source", _forbidden(), "access"), (TABLES[0][-1], False, "access"),
    (ANSWERS[-1], 0, "access"), (TABLES[1][0], None, "access"), (ANSWERS[0], False, "access"),
    ("model", NotFound(PRIVATE), "access"), (ANSWERS[0], NotFound(PRIVATE), "access"),
    (ANSWERS[0], PermissionDenied(PRIVATE, error_code="NOT_FOUND"), "access"),
    ("model", PermissionDenied(PRIVATE), "access"), (ANSWERS[0], TimeoutError(PRIVATE), "timeout"),
])
def test_metadata_can_fail_even_after_sql_denial(pair, target, visible, reason):
    pair[0].api_client.visible[target] = visible
    _fails(pair, reason)
    for stream in pair[0].api_client.streams:
        stream.close.assert_called_once_with()


def test_isolation_takes_priority_over_simultaneous_unavailability(pair):
    pair[0].api_client.responses[ANSWERS[-1]] = TimeoutError(PRIVATE)
    pair[1].api_client.responses[ANSWERS[-1]] = _statement(SUCCESS)
    assert _fails(pair, "isolation").side == "modeled-data"


def test_hidden_metadata_needs_confirmed_existence_and_a_separate_sql_denial(pair):
    pair[0].api_client.visible[ANSWERS[0]] = False
    pair[0].api_client.visible[TABLES[1][0]] = False
    assert _check(pair, witnessed_keys=True) is None
    pair[0].api_client.responses[ANSWERS[0]] = _statement(SUCCESS)
    _fails(pair, "isolation", probed=True, witnessed_keys=True)


def _synthetic(pair, tables=TABLES):
    for client, own in zip(pair, tables):
        api = client.api_client = _Transport(own, client.config)
        for index, kind in enumerate(("catalogs", "schemas", "tables"), 1):
            for browse in (True, False):
                api.metadata[kind, ".".join(own[0].split(".")[:index]), browse] = True
    return dict(tables=tables, protected=ANSWERS[:1], witnessed_keys=True, allow_synthetic_names=True)


def test_synthetic_hidden_and_known_names_are_distinct_with_unequal_catalog_sizes(pair, capsys):
    tables = tuple(tuple(f"c{side}.db.t{i}" for i in range(n)) for side, n in enumerate((20, 37)))
    options = _synthetic(pair, tables)
    assert _check(pair, **options) == "hidden"
    for index, client in enumerate(pair):
        api = client.api_client
        targets = tables[1 - index] + ANSWERS[:1]
        assert len(api.statements) == 59
        for name in targets:
            for browse in (True, False):
                assert ("tables", name, browse) in api.lookups
            api.visible[name] = True
        catalog = targets[0].split(".")[0]
        api.metadata["catalogs", catalog, True] = {"name": catalog, "browse_only": True}
        api.metadata["schemas", catalog + ".db", True] = {"name": "db", "catalog_name": catalog}
    assert _check(pair, **options) == "names_only"
    for client in pair:
        for stream in client.api_client.streams:
            stream.close.assert_called_once_with()
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("change", [
    {"witnessed_keys": False}, {"witnessed_keys": 1}, {"protected": ANSWERS}, {"allow_synthetic_names": 1},
])
def test_synthetic_scope_requires_explicit_choice_and_one_witnessed_reference(pair, change):
    _fails(pair, "metadata", **{**_synthetic(pair), **change})
    assert not any(client.api_client.statements for client in pair)


@pytest.mark.parametrize("target", [TABLES[1][0], ANSWERS[0]])
def test_synthetic_scope_never_accepts_an_opposite_or_protected_row_access(pair, target):
    options = _synthetic(pair)
    pair[0].api_client.responses[target] = _statement(SUCCESS)
    assert _fails(pair, "isolation", **options).side == "current"
    assert not pair[0].api_client.lookups


@pytest.mark.parametrize("kind,name,browse,reply,issue", [
    ("tables", "model.gold.x", True, True, "definition"),
    ("tables", "sealed.key.first", False, True, "definition"),
    ("schemas", "model.gold", True, {"name": "gold", "properties": {"description": PRIVATE}}, "definition"),
    ("catalogs", "sealed", False, {"name": "sealed", "owner": PRIVATE}, "definition"),
    ("catalogs", "model", True, {"name": "model", "browse_only": PRIVATE}, "definition"),
    ("schemas", "model.gold", False, {"name": "gold", "full_name": "other.gold"}, "definition"),
    ("tables", "model.gold.x", True, NotFound(PRIVATE), "access"),
    ("tables", "model.gold.x", True, PermissionDenied(PRIVATE), "access"),
    ("tables", "source.raw.a", False, _forbidden(), "access"),
    ("catalogs", "source", False, _forbidden(), "access"),
    ("schemas", "source.raw", True, _forbidden(), "access"),
    ("tables", "sealed.key.first", False, ReadTimeout(PRIVATE), "timeout"),
])
def test_synthetic_visibility_rejects_definitions_and_ambiguous_checks(pair, kind, name, browse, reply, issue):
    options = _synthetic(pair)
    pair[0].api_client.metadata[kind, name, browse] = reply
    assert _fails(pair, issue, **options).side == "current"
    for client in pair:
        for stream in client.api_client.streams:
            stream.close.assert_called_once_with()


@pytest.mark.parametrize("case", ["within_side", "between_sides", "wrong_scope", "different_browse"])
def test_synthetic_scope_compares_each_visibility_category_and_protected_scope(pair, case):
    options = _synthetic(pair)
    left, right = (client.api_client for client in pair)
    if case == "within_side":
        left.visible[TABLES[1][0]] = right.visible[TABLES[0][0]] = True
    elif case == "different_browse":
        left.metadata["catalogs", "model", True] = {"name": "model"}
        right.metadata["catalogs", "source", False] = {"name": "source"}
    else:
        left.visible.update(dict.fromkeys(TABLES[1], True))
        if case == "wrong_scope":
            right.visible[ANSWERS[0]] = True
    _fails(pair, "metadata", **options)


@pytest.mark.parametrize("outcome", ["domain_not_visible", "verified", "ambiguous_domain", "tools_unavailable", PRIVATE])
def test_each_distinct_domain_is_visible_only_on_its_own_side(pair, monkeypatch, outcome):
    domains = ("a" * 64, "b" * 64)
    calls = [[], []]

    def probe(client, scope, *, confirm_removed):
        assert callable(confirm_removed)
        side = 0 if client is pair[0] else 1
        calls[side].append(scope)
        return "verified" if scope == domains[side] else outcome

    monkeypatch.setattr(ontology_access, "_probe", probe)
    if outcome == "domain_not_visible":
        assert _check(pair, domains=domains) is None
    else:
        reason = "isolation" if outcome == "verified" else "tools"
        _fails(pair, reason, domains=domains)
    assert calls == [list(domains), list(reversed(domains))]


def test_single_named_scope_checks_the_peer_without_requiring_a_second_domain(pair, monkeypatch):
    digest = "a" * 64
    calls = [[], []]

    def probe(client, scope, *, confirm_removed):
        assert callable(confirm_removed)
        side = 0 if client is pair[0] else 1
        calls[side].append(scope)
        return "domain_not_visible" if side == 0 and scope == digest else "verified"

    monkeypatch.setattr(ontology_access, "_probe", probe)
    assert _check(pair, domains=("tools", digest)) is None
    assert calls == [["tools", digest], [digest]]


def test_delete_accepted_but_still_visible_is_not_cleanup(pair,monkeypatch):
    from cap_harbor import sandbox_check

    monkeypatch.setattr(sandbox_check, "time", SimpleNamespace(time=lambda:100, monotonic=lambda:0, sleep=Mock()))
    pair[0].sandbox.delete_sandbox.side_effect = None
    _fails(pair, "cleanup", probed=True)
    pair[0].sandbox.delete_sandbox.assert_called_once()


@pytest.mark.parametrize("case", ["command", "unexpected_marker", "truncated", "cleanup"])
def test_probe_failure_joins_both_cleanups_and_suppresses_details(pair, case, capsys, caplog):
    previous = logging.root.manager.disable
    api = pair[0].sandbox
    barrier = threading.Barrier(2, timeout=3)

    def command(*args, **kwargs):
        barrier.wait()
        logging.getLogger("databricks.sdk").critical(PRIVATE)
        print(PRIVATE)
        print(PRIVATE, file=sys.stderr)
        if case == "command":
            raise TimeoutError(PRIVATE)
        return api.execute_command_sync.return_value

    api.execute_command_sync.side_effect = command
    peer = pair[1].sandbox
    peer.execute_command_sync.side_effect = lambda *a, **kw: (barrier.wait(), peer.execute_command_sync.return_value)[1]
    if case == "unexpected_marker":
        api.execute_command_sync.return_value.stdout += PRIVATE
    elif case == "truncated":
        api.execute_command_sync.return_value.truncated = True
    elif case == "cleanup":
        api.delete_sandbox.side_effect = TimeoutError(PRIVATE)
    _fails(pair, {"command": "timeout", "cleanup": "cleanup"}.get(case, "tools"), probed=True)
    for sandbox in (api, peer):
        name = "sandboxes/" + sandbox.create_sandbox.call_args.kwargs["sandbox_id"]
        if case == "cleanup" and sandbox is api:
            assert sandbox.delete_sandbox.call_args_list == [call(name)] * 2
            sandbox.stop_sandbox.assert_called_once_with(name)
        else:
            sandbox.delete_sandbox.assert_called_once_with(name)
    assert logging.root.manager.disable == previous and PRIVATE not in caplog.text
    assert capsys.readouterr() == ("", "")


def _controlled(pair):
    options = _restricted(pair)
    for client in pair:
        original = client.api_client.do

        def request(method, path, *, original=original, **kwargs):
            result = original(method, path, **kwargs)
            if path.startswith("/api/2.0/sandboxes/"):
                result["spec"]["identity"]["api_scopes"] = ["ai-gateway"]
            return result
        client.api_client.do = request
    return {**options, "controlled_query": True}


def test_controlled_readers_check_data_the_compiler_and_a_sandbox_without_sql(pair, capsys):
    options = _controlled(pair)
    assert _check(pair, **options) == "hidden"
    assert capsys.readouterr() == ("", "")
    for i, client in enumerate(pair):
        statements = [s["statement"] for s in client.api_client.statements]
        # Data access is still proved for every object. Metadata the identity inherits is not the trial's boundary.
        assert statements[0] == checks._MEMBERSHIP and set(statements[1:]) == {checks._SELECT}
        assert len(statements) == 1 + len(TABLES[0]) + len(TABLES[1]) + 1
        created = client.sandbox.create_sandbox.call_args.kwargs["sandbox"]
        assert created.spec.as_dict()["identity"] == {"api_scopes": ["ai-gateway"]}
        script = client.sandbox.execute_command_sync.call_args.kwargs["args"][1]
        args = shlex.split(script.split(ontology_access.SANDBOX_TOKEN_COMMAND + " | ", 1)[1])
        assert args[-9] == "controlled" and args[-4:] == [WAREHOUSE, TABLES[i][0], TABLES[1 - i][0], ANSWERS[0]]
        client.sandbox.delete_sandbox.assert_called_once()


def test_controlled_check_stops_on_sql_scope_data_access_or_policy(pair, monkeypatch):
    from cap_harbor import reader_tool

    # A Sandbox that still carries SQL is the older policy, never this one.
    assert _fails(pair, "sandbox_scope", probed=True, **{**_restricted(pair), "controlled_query": True})
    pair = _reader(0), _reader(1)
    options = _controlled(pair)
    pair[0].api_client.responses[TABLES[1][0]] = _statement(SUCCESS)
    assert _fails(pair, "isolation", **options).side == "current"
    pair = _reader(0), _reader(1)
    options = _controlled(pair)
    monkeypatch.setattr(reader_tool, "select_query", lambda statement, tables: statement)
    _fails(pair, "isolation", **options)
    for change in (dict(controlled_query=1), dict(restricted_sandbox=False)):
        pair = _reader(0), _reader(1)
        _fails(pair, "sandbox_scope", **{**_controlled(pair), **change})
        assert not any(c.api_client.statements for c in pair)


def test_controlled_search_exposure_is_reported_as_a_definition_failure(pair):
    options = _controlled(pair)
    pair[1].sandbox.execute_command_sync.return_value = sb.ExecuteCommandSyncResponse(
        exit_code=1, stdout="definition\n", status=sb.ExecuteCommandStatus.EXECUTE_COMMAND_STATUS_COMPLETED)
    assert _fails(pair, "mcp_definition", probed=True, **options).side == "modeled-data"
