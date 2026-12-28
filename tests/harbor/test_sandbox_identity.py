"""Offline wire, ownership and startup checks for restricted Studio readers."""

import asyncio
import base64
import json
import logging
import time
import traceback
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import requests
from databricks.sdk.core import ApiClient
from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import sandbox as sb
from google.protobuf.duration_pb2 import Duration
from harbor.environments.base import SandboxBuildFailedError
from harbor.environments.snowflake.dockerfile_replay import ReplayPlan
from harbor.models.task.config import EnvironmentConfig
from harbor.models.trial.paths import TrialPaths

from cap_harbor import arms, databricks_sandbox as provider, sandbox_lifecycle as lifecycle
from cap_harbor.reader_policy import ReaderError
from cap_harbor.sandbox_identity import CONTROLLED_SCOPES, DRIVER_SCOPES, TRIAL_SCOPES, require_identity, restricted_spec

HOST = "https://workspace.example.invalid"
MARKER = "CAP_STUDIO_RESTRICTED_SANDBOX"
SOURCE = '{"catalog":"assigned","warehouse":"0123456789abcdef"}'
INCLUDED = "databricks_access_token_included"
AGENT = {INCLUDED: True, "api_scopes": ["ai-gateway", "sql:restricted-query"]}
VERIFIER = {INCLUDED: False}
RUNNING = {"state": "SANDBOX_STATE_RUNNING"}
CREATED = "2026-01-01T00:00:00Z"


@pytest.mark.parametrize("verifier", [False, True])
def test_sdk_serializes_identity_and_reads_it_back_on_the_wire(monkeypatch, caplog, verifier):
    assert TRIAL_SCOPES == ("sql:restricted-query", "ai-gateway")
    assert DRIVER_SCOPES == ("sandbox", *TRIAL_SCOPES)
    cfg = SimpleNamespace(host=HOST, workspace_id=None, debug_truncate_bytes=96, retry_timeout_seconds=1,
                          http_timeout_seconds=60, user_agent="test", authenticate=dict, _custom_headers={},
                          max_connection_pools=1, max_connections_per_pool=1, clock=time,
                          http_adapter=lifecycle.SandboxTransport())
    client = SimpleNamespace(api_client=ApiClient(cfg))
    lease = lifecycle.TrialSandbox(sb.SandboxAPI(client.api_client))
    base = sb.SandboxSpec(compute=sb.ComputeSpec(inactivity_timeout=Duration(seconds=300)),
                          environment=sb.EnvironmentSpec(image_uri="example"))
    spec = restricted_spec(base, verifier=verifier)
    expected = {} if verifier else {"api_scopes": list(TRIAL_SCOPES)}
    assert isinstance(spec, sb.SandboxSpec) and "identity" not in base.as_dict()
    spec.as_dict()["identity"].clear()  # A serialized copy must not alter subsequent creates.
    sent = []

    def reply(self, request, **kwargs):
        sent.append((request.method, request.path_url, kwargs["timeout"]))
        if request.method == "POST":
            assert json.loads(request.body) == {"display_name": lease.label, "spec": {**base.as_dict(), "identity": expected}}
        response = requests.Response()
        response.status_code = 200
        response.request, response.url = request, request.url
        response.headers["Content-Type"] = "application/json"
        response._content = json.dumps({
            "name": lease.name, "display_name": lease.label, "create_time": CREATED, "status": RUNNING,
            "spec": {"storage": {}, "identity": VERIFIER if verifier else AGENT},
        }).encode()
        return response

    monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", reply)
    lease.create(spec)
    with caplog.at_level(logging.DEBUG, logger="databricks.sdk"):
        assert require_identity(client, lease, verifier=verifier) is None
        logging.getLogger("databricks.sdk").debug("after identity check")
    assert lease.name not in caplog.text and "after identity check" in caplog.text
    assert sent == [("POST", f"/api/2.0/sandboxes?sandbox_id={lease.name.split('/')[-1]}", 10),
                    ("GET", f"/api/2.0/{lease.name}", 10)]


@pytest.mark.parametrize("verifier,identity", [
    (False, None), (False, []), (False, {}), (False, VERIFIER), (False, {INCLUDED: True}),
    (False, {**AGENT, INCLUDED: 1}), (False, {**AGENT, INCLUDED: "true"}), (False, {**AGENT, INCLUDED: False}),
    (False, {"api_scopes": list(TRIAL_SCOPES)}), (False, {**AGENT, "unexpected": None}),
    *[(False, {**AGENT, "api_scopes": scopes}) for scopes in (
        None, [], TRIAL_SCOPES, " ".join(TRIAL_SCOPES), list(DRIVER_SCOPES), ["ai-gateway"], ["ai-gateway"] * 2,
        [*TRIAL_SCOPES, "ai-gateway"], ["all-apis", "ai-gateway"], [{}, "ai-gateway"],
    )],
    (True, AGENT), (True, {}), (True, {INCLUDED: 0}), (True, {INCLUDED: "false"}), (True, {INCLUDED: True}),
    (True, {**VERIFIER, "api_scopes": []}), (True, {**VERIFIER, "api_scopes": None}), (True, {**VERIFIER, "other": {}}),
])
def test_only_the_exact_observed_identity_is_accepted(verifier, identity):
    client = Mock()
    lease = lifecycle.TrialSandbox(client.sandbox)
    client.api_client.do.return_value = dict(name=lease.name, display_name=lease.label, status=RUNNING,
                                            spec={"identity": identity})
    with pytest.raises(ReaderError):
        require_identity(client, lease, verifier=verifier)
    client.api_client.do.assert_called_once_with("GET", f"/api/2.0/{lease.name}")
    client.sandbox.get_sandbox.assert_not_called()


@pytest.mark.parametrize("change", [
    {"name": "sandboxes/other"}, {"display_name": "other"}, {"create_time": None},
    {"create_time": "2026-01-01T00:00:01Z"}, {"create_time": "private-detail"},
    {"status": None}, {"status": {"state": "NOT_RUNNING"}}, {"status": {"state": "SANDBOX_STATE_STOPPED"}},
    {"spec": None}, {"spec": {"storage": {"identity": AGENT}}}, {"spec": {}}, None,
])
def test_no_fallback_or_private_exception_for_denied_malformed_or_replaced_sandbox(change, caplog, capsys):
    client = Mock()
    lease = lifecycle.TrialSandbox(client.sandbox)
    raw = dict(name=lease.name, display_name=lease.label, create_time=CREATED, status=RUNNING,
               spec={"identity": AGENT}, metadata={"custom_tags": {"example": "private-detail"}})
    assert lease.matches(sb.Sandbox.from_dict(raw))
    if change is None:
        client.api_client.do.side_effect = PermissionDenied("private-detail")
    else:
        client.api_client.do.return_value = {**raw, **change}
    with pytest.raises(ReaderError) as error:
        require_identity(client, lease)
    assert error.value.__context__ is None and error.value.__cause__ is None
    assert "private-detail" not in "".join(traceback.format_exception(error.value)) + caplog.text + str(capsys.readouterr())
    client.api_client.do.assert_called_once()
    client.sandbox.get_sandbox.assert_not_called()


@pytest.fixture
def driver(tmp_path, monkeypatch):
    private = tmp_path / "auth"
    private.mkdir(mode=0o700)
    leases = private / "leases"
    lifecycle.ReaderJournal(leases, HOST, "trial", create=True)
    binding = private / "restricted-sandbox"
    binding.write_bytes(SOURCE.encode())
    binding.chmod(0o600)
    for key, value in {"CAP_TRIAL_CLIENT_ID": "trial", "DATABRICKS_HOST": HOST, lifecycle.READER_LEASE_DIR: str(leases),
                       "CAP_TRIAL_CLIENT_SECRET_FILE": str(private / "unused"), MARKER: "1", "CAP_STUDIO_SOURCE": SOURCE}.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))
    monkeypatch.setattr(provider, "_read_secret_file", Mock(return_value=object()))
    # Preserve the pinned SDK's real scope parsing. Disable all credential and host discovery.
    for method in ("_load_from_env", "_known_file_config_loader", "_resolve_host_metadata", "init_auth"):
        monkeypatch.setattr(provider.Config, method, lambda self: None)
    monkeypatch.setattr(provider, "plan_from_dockerfile", lambda _: ReplayPlan("ubuntu:24.04"))
    api = Mock()
    client = SimpleNamespace(sandbox=api, api_client=Mock(), binding=binding, leases=leases)
    monkeypatch.setattr(provider, "WorkspaceClient", Mock(return_value=client))
    live = dict(create_time=CREATED, status=RUNNING, spec={})

    def create(sandbox, sandbox_id):
        live.update(name=f"sandboxes/{sandbox_id}", display_name=sandbox.display_name)
        return sb.Sandbox.from_dict(live)

    def get(name):
        assert name == live["name"]
        if api.delete_sandbox.called:
            raise NotFound("gone")
        return sb.Sandbox.from_dict(live)

    api.create_sandbox.side_effect = create
    api.get_sandbox.side_effect = get
    client.api_client.do.side_effect = lambda *_: {**live, "spec": {"identity": client.identity}}
    return client


def _environment(tmp_path, *, verifier=False, arm=arms.CURRENT):
    directory = tmp_path / "environment"
    directory.mkdir(exist_ok=True)
    (directory / "Dockerfile").write_text("FROM ubuntu:24.04\n")
    targets = ["/logs/verifier"] if verifier else ["/logs/verifier", "/logs/agent"]
    server = arms.ONTOLOGY_SERVER
    native = dict(reader_pair="d" * 64, trial_run_id="job-42", trial_arm=arm, claude_settings_dirs="policy",
                  mcp_tools=arms.ONTOLOGY_TOOLS,
                  mcp_servers=[{"name": server.replace(".", "-"), "url": f"{HOST}/ai-gateway/mcp-services/{server}"}])
    env = provider.DatabricksSandboxEnvironment(
        directory, "local", "trial__verifier" if verifier else "trial__env",
        TrialPaths(tmp_path / "trial"), EnvironmentConfig(),
        auto_mounts=[{"type": "bind", "source": "/tmp", "target": t} for t in targets], **(native if arm else {}),
    )
    env._raw = AsyncMock(return_value=(0, "", ""))
    env.exec = AsyncMock()
    env.ensure_dirs = AsyncMock()
    env._upload_environment_dir_after_start = AsyncMock()
    env._install_claude_settings = AsyncMock()
    env._install_managed_mcp = AsyncMock()
    env._verify_native = AsyncMock()
    return env


@pytest.mark.parametrize("arm", [arms.CURRENT, arms.MODELED_DATA])
@pytest.mark.parametrize("verifier", [False, True])
def test_provider_checks_each_role_before_commands_and_keeps_source_agent_only(tmp_path, driver, arm, verifier):
    driver.identity = VERIFIER if verifier else AGENT
    env = _environment(tmp_path, verifier=verifier, arm=arm)
    config = provider.WorkspaceClient.call_args.kwargs["config"]
    assert config.auth_type == "oauth-m2m" and config.get_scopes() == sorted(DRIVER_SCOPES)

    def verify(method, path):
        assert env._sandbox_name is None and driver.sandbox.get_sandbox.called
        assert method == "GET" and path == f"/api/2.0/{env._lease.name}"
        env._raw.assert_not_called()
        env._upload_environment_dir_after_start.assert_not_called()
        return dict(name=env._lease.name, display_name=env._lease.label, create_time=CREATED, status=RUNNING,
                    spec={"identity": driver.identity})

    driver.api_client.do.side_effect = verify
    asyncio.run(env.start(True))
    driver.api_client.do.assert_called_once()
    spec = driver.sandbox.create_sandbox.call_args.kwargs["sandbox"].spec.as_dict()
    assert spec["identity"] == ({} if verifier else {"api_scopes": list(TRIAL_SCOPES)})
    assert (SOURCE in str(env._raw.call_args_list)) == (not verifier)
    assert env._verify_native.await_count == env._install_managed_mcp.await_count == int(not verifier)
    name = env._sandbox_name
    asyncio.run(env.stop(False))
    driver.sandbox.delete_sandbox.assert_called_once_with(name)
    assert not list(driver.leases.iterdir())


@pytest.mark.parametrize("verifier", [False, True])
@pytest.mark.parametrize("denied", [False, True])
def test_rejection_cleans_up_without_commands_or_uploads(tmp_path, driver, verifier, denied):
    driver.identity = AGENT if verifier else VERIFIER
    if denied:
        driver.api_client.do.side_effect = PermissionDenied("private-detail")
    env = _environment(tmp_path, verifier=verifier)
    with pytest.raises(SandboxBuildFailedError) as error:
        asyncio.run(env.start(True))
    assert "private-detail" not in "".join(traceback.format_exception(error.value))
    for action in (env._raw, env.exec, env.ensure_dirs, env._upload_environment_dir_after_start, env._verify_native):
        action.assert_not_called()
    driver.sandbox.create_sandbox.assert_called_once()
    driver.api_client.do.assert_called_once()
    driver.sandbox.delete_sandbox.assert_called_once()
    assert env._sandbox_name is env._lease is None and not list(driver.leases.iterdir())


def test_replacement_keeps_recovery_marker_and_is_never_targeted(tmp_path, driver, caplog):
    env = _environment(tmp_path)

    def replaced(method, path):
        raw = dict(name=env._lease.name, display_name="private-replacement", status=RUNNING,
                   create_time=CREATED, spec={"identity": AGENT})
        driver.sandbox.get_sandbox.side_effect = None
        driver.sandbox.get_sandbox.return_value = sb.Sandbox.from_dict(raw)
        return raw

    driver.api_client.do.side_effect = replaced
    with pytest.raises(SandboxBuildFailedError):
        asyncio.run(env.start(True))
    assert env._sandbox_name is None and env._lease is not None
    assert len(list(driver.leases.iterdir())) == 1 and "private-replacement" not in caplog.text
    env._raw.assert_not_called()
    env._upload_environment_dir_after_start.assert_not_called()
    driver.sandbox.delete_sandbox.assert_not_called()
    driver.sandbox.stop_sandbox.assert_not_called()


@pytest.mark.parametrize("key,value", [
    (MARKER, None), (MARKER, ""), (MARKER, "0"), (MARKER, "true"), (MARKER, "1\n"),
    ("CAP_STUDIO_SOURCE", None), ("CAP_STUDIO_SOURCE", ""), ("CAP_STUDIO_SOURCE", "{}"),
    ("CAP_STUDIO_SOURCE", SOURCE + "\n"), ("CAP_STUDIO_SOURCE", SOURCE.replace("assigned", "other")),
    ("CAP_STUDIO_SOURCE", SOURCE.replace("assigned", "wrong.catalog")), ("CAP_TRIAL_CLIENT_ID", None),
    ("CAP_TRIAL_CLIENT_ID", " "), ("DATABRICKS_HOST", None), ("DATABRICKS_HOST", "http://workspace.example.invalid"),
    (lifecycle.READER_LEASE_DIR, None),
])
def test_invalid_or_incomplete_inputs_stop_before_client(tmp_path, driver, monkeypatch, key, value):
    if value is None:
        monkeypatch.delenv(key)
    else:
        monkeypatch.setenv(key, value)
    with pytest.raises(ValueError):
        _environment(tmp_path)
    provider.WorkspaceClient.assert_not_called()


def test_sdk_scope_default_cannot_silently_broaden_the_driver(tmp_path, driver, monkeypatch):
    monkeypatch.setattr(provider.Config, "get_scopes", lambda self: ["all-apis"])
    with pytest.raises(ValueError, match="Restricted reader client unavailable"):
        _environment(tmp_path)
    provider.WorkspaceClient.assert_not_called()


def test_dropped_markers_and_changed_binding_never_downgrade(tmp_path, driver, monkeypatch):
    env = _environment(tmp_path)
    monkeypatch.delenv(MARKER)
    monkeypatch.delenv("CAP_STUDIO_SOURCE")
    with pytest.raises(ValueError):
        _environment(tmp_path)
    driver.binding.unlink()
    with pytest.raises(SandboxBuildFailedError):
        asyncio.run(env.start(True))
    driver.sandbox.create_sandbox.assert_not_called()


@pytest.mark.parametrize("issue", ["missing", "public", "symlink", "unpaired"])
def test_requires_private_reader_binding(tmp_path, driver, monkeypatch, issue):
    if issue == "missing":
        driver.binding.unlink()
    elif issue == "public":
        driver.binding.chmod(0o644)
    elif issue == "symlink":
        driver.binding.symlink_to(driver.binding.rename(tmp_path / "other"))
    else:
        monkeypatch.delenv(lifecycle.READER_LEASE_DIR)
    with pytest.raises(ValueError):
        _environment(tmp_path, arm=None if issue == "unpaired" else arms.CURRENT)
    provider.WorkspaceClient.assert_not_called()


@pytest.mark.parametrize("source", [True, False])
def test_legacy_reader_keeps_existing_scope_and_no_raw_get(tmp_path, driver, monkeypatch, source):
    driver.binding.unlink()
    monkeypatch.delenv(MARKER)
    if not source:
        monkeypatch.delenv("CAP_STUDIO_SOURCE")
    env = _environment(tmp_path)
    asyncio.run(env.start(True))
    assert provider.WorkspaceClient.call_args.kwargs["config"].scopes == ["sandbox"]
    assert "identity" not in driver.sandbox.create_sandbox.call_args.kwargs["sandbox"].spec.as_dict()
    assert (SOURCE in str(env._raw.call_args_list)) == source
    driver.api_client.do.assert_not_called()
    asyncio.run(env.stop(True))


def test_ordinary_trial_keeps_job_auth_and_default_spec(tmp_path, driver, monkeypatch):
    for key in (MARKER, "CAP_STUDIO_SOURCE", lifecycle.READER_LEASE_DIR):
        monkeypatch.delenv(key)
    env = _environment(tmp_path, arm=None)
    asyncio.run(env.start(True))
    assert provider.WorkspaceClient.call_args.kwargs["config"].scopes is None
    assert "identity" not in driver.sandbox.create_sandbox.call_args.kwargs["sandbox"].spec.as_dict()
    driver.api_client.do.assert_not_called()
    asyncio.run(env.stop(True))


GATEWAY = {INCLUDED: True, "api_scopes": list(CONTROLLED_SCOPES)}


def test_controlled_trial_requests_and_accepts_the_gateway_only():
    assert CONTROLLED_SCOPES == ("ai-gateway",)
    base = sb.SandboxSpec()
    assert restricted_spec(base, controlled=True).as_dict()["identity"] == {"api_scopes": ["ai-gateway"]}
    assert restricted_spec(base, verifier=True, controlled=True).as_dict()["identity"] == {}
    client = Mock()
    lease = lifecycle.TrialSandbox(client.sandbox)
    for identity, controlled, accepted in ((GATEWAY, True, True), (AGENT, True, False), (GATEWAY, False, False), (VERIFIER, True, False)):
        client.api_client.do.return_value = dict(name=lease.name, display_name=lease.label, status=RUNNING, spec={"identity": identity})
        if accepted:
            assert require_identity(client, lease, controlled=controlled) is None
        else:
            with pytest.raises(ReaderError):
                require_identity(client, lease, controlled=controlled)
    with pytest.raises(ReaderError):
        restricted_spec(base, controlled=1)


@pytest.fixture
def controlled(driver, monkeypatch):
    from cap_harbor import reader_tool

    monkeypatch.setattr(reader_tool.policy, "is_uuid", lambda value: value == "trial")
    raw = reader_tool.binding("trial", ["assigned.sales.orders"], int(time.time()) + 600)
    source = reader_tool.policy.encode({"catalog": "assigned", "controlled_query": reader_tool.policy.sha(raw),
                                        "warehouse": "0123456789abcdef"}).decode()
    path = driver.binding.with_name(reader_tool.CONTROL_FILE)
    path.write_bytes(raw)
    path.chmod(0o600)
    driver.binding.write_bytes(source.encode())
    monkeypatch.setenv("CAP_STUDIO_SOURCE", source)
    driver.identity = GATEWAY
    driver.control = path
    driver.config = SimpleNamespace(client_id="trial", host=HOST)
    return driver


def _prepared(env, before=None):
    from cap_harbor import reader_tool

    env._replay = AsyncMock(side_effect=lambda plan: setattr(env, "_workdir", "/app"))
    env.upload_file = AsyncMock()
    replies = iter([before or reader_tool.ORIGINAL, reader_tool.DIGEST])
    async def execute(command, **kwargs):
        text = next(replies) + "  -\n" if "sha256sum" in command else ""
        return provider.ExecResult(stdout=text, stderr="", return_code=0)
    env.exec = AsyncMock(side_effect=execute)
    return env


def test_controlled_start_swaps_only_the_reviewed_helper_and_tells_the_agent_its_tables(tmp_path, controlled):
    from cap_harbor import reader_tool

    env = _prepared(_environment(tmp_path))
    asyncio.run(env.start(True))
    assert controlled.sandbox.create_sandbox.call_args.kwargs["sandbox"].spec.as_dict()["identity"] == {"api_scopes": ["ai-gateway"]}
    env.upload_file.assert_awaited_once_with(reader_tool.CLIENT, "/app/query.py")
    info = next(c.kwargs["envs"]["STUDIO_INFO"] for c in env._raw.call_args_list if c.kwargs.get("envs"))
    assert json.loads(info) == {"catalog": "assigned", "tables": ["assigned.sales.orders"], "warehouse": "0123456789abcdef"}
    served = env._reader_tool
    assert served.tables == ("assigned.sales.orders",) and not served.verified and not served.closed
    asyncio.run(env.stop(False))
    assert served.closed


@pytest.mark.parametrize("issue,reason", [
    ("helper", "not the reviewed starter"), ("missing", "ReaderError"), ("changed", "ReaderError"), ("reader", "ReaderError"),
    ("sql_scope", "ReaderError"), ("upload", "could not be installed"),
])
def test_controlled_start_fails_closed(tmp_path, controlled, issue, reason):
    if issue == "missing":
        controlled.control.unlink()
    elif issue == "changed":
        controlled.control.write_bytes(controlled.control.read_bytes().replace(b"orders", b"others"))
    elif issue == "sql_scope":
        controlled.identity = AGENT
    elif issue == "reader":
        controlled.config.client_id = "other"
    env = _prepared(_environment(tmp_path), before="0" * 64 if issue == "helper" else None)
    if issue == "upload":
        env._raw = AsyncMock(side_effect=lambda script, **kw: (int("studio-query" in script), "", ""))
    with pytest.raises(SandboxBuildFailedError, match=reason):
        asyncio.run(env.start(True))
    assert env._reader_tool is None and env.upload_file.await_count == int(issue == "upload")
    env._verify_native.assert_not_called()
    controlled.sandbox.delete_sandbox.assert_called_once()


def test_controlled_verifier_has_no_credential_or_query_tool(tmp_path, controlled):
    controlled.identity = VERIFIER
    env = _prepared(_environment(tmp_path, verifier=True))
    asyncio.run(env.start(True))
    assert controlled.sandbox.create_sandbox.call_args.kwargs["sandbox"].spec.as_dict()["identity"] == {}
    assert env._reader_tool is None
    env.upload_file.assert_not_called()


@pytest.mark.parametrize("fails", [False, True])
def test_running_command_is_served_and_a_broken_channel_is_never_an_answer(tmp_path, controlled, fails):
    env = _environment(tmp_path)
    served = SimpleNamespace(folder="/tmp/studio-query", polls=0)

    async def poll(raw):
        assert raw == env._raw
        served.polls += 1
        if fails:
            raise ReaderError("handoff")
    served.poll = poll
    env._reader_tool = served
    states = iter(["query\n", "", "query\n", "7\nquery\n"])

    async def raw(script, **kwargs):
        if ".rc 2>/dev/null" in script:
            assert script.endswith("; test ! -e /tmp/studio-query/request || echo query")
            return 0, next(states), ""
        return 0, base64.b64encode(b"").decode(), ""
    env._raw = raw
    env._write_text = AsyncMock()
    env._read_bytes = AsyncMock(return_value=b"done")
    call = provider.DatabricksSandboxEnvironment.exec(env, "codex exec")
    if fails:
        with pytest.raises(provider.HealthcheckError) as error:
            asyncio.run(call)
        assert error.value.__cause__ is None and "handoff" not in str(error.value)
    else:
        result = asyncio.run(call)
        assert (result.return_code, result.stdout, served.polls) == (7, "done", 2)


def test_endless_queries_cannot_outlive_the_command_timeout(tmp_path, controlled, monkeypatch):
    env = _environment(tmp_path)
    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(provider, "time", SimpleNamespace(monotonic=lambda: clock.now))
    served = SimpleNamespace(folder="/tmp/studio-query", polls=0)

    async def poll(raw):
        served.polls += 1
        clock.now += 20
    served.poll = poll
    env._reader_tool = served
    stopped = []

    async def raw(script, **kwargs):
        if script.startswith("kill"):
            stopped.append(script)
        return 0, "query\n" if ".rc 2>/dev/null" in script else base64.b64encode(b"").decode(), ""
    env._raw = raw
    env._write_text = AsyncMock()
    env._read_bytes = AsyncMock(return_value=b"")
    result = asyncio.run(provider.DatabricksSandboxEnvironment.exec(env, "loop", timeout_sec=60))
    assert result.return_code == 124 and len(stopped) == 1 and served.polls == 4
