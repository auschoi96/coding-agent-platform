"""Run the pinned SDK and Requests against a synthetic HTTP adapter only."""

import io
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
import requests

SRC = Path(__file__).resolve().parents[2] / "clients" / "harnessops" / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from harnessops import cli, transport  # noqa: E402
from harnessops.errors import CliError  # noqa: E402
from harnessops.transport import Client, HttpError  # noqa: E402

WORKSPACE = "https://team.cloud.databricks.com"
APP = "https://cap-admin-12345.aws.databricksapps.com"
ME = "/api/2.0/preview/scim/v2/Me"
DEPLOYMENT = "/api/2.0/apps/cap-admin"
BUILD = "/api/cc/build"
CONTEXT = "/api/cc/context"
VERSION = "/api/cc/cli/version"
STUDIES = "/api/cc/studies"
STREAM = "/api/cc/assistant/chat"


@pytest.fixture
def service(monkeypatch):
    user = "reader@example.com"
    routes = {
        "/.well-known/databricks-config": {"workspace_id": "12345", "cloud": "aws"},
        ME: {
            "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
            "id": "789",
            "active": True,
            "userName": user,
        },
        DEPLOYMENT: {"name": "cap-admin", "url": APP},
        BUILD: {"buildId": "app-123"},
        CONTEXT: {
            "workspaceUrl": WORKSPACE + "/",
            "workspaceId": "12345",
            "user": user.upper(),
        },
        VERSION: {
            "version": 1,
            "features": ["studies"],
            "workspaceId": "12345",
            "user": user,
            "buildId": "app-123",
        },
        STUDIES: {"studies": [], "canEdit": True},
    }
    fixture = SimpleNamespace(
        profile={"host": WORKSPACE},
        login={"Authorization": "Bearer synthetic"},
        routes=routes,
        calls=[],
        profiles=[],
        oauth=[],
        responses=[],
    )

    def load(config):
        fixture.profiles.append(config.profile)
        for name, value in fixture.profile.items():
            setattr(config, name, value)

    def oauth(config):
        fixture.oauth.append((config.auth_type, config.profile))
        return lambda: fixture.login.copy()

    def send(adapter, request, **kwargs):
        fixture.calls.append(request)
        path = urlsplit(request.url).path
        payload = routes[path]
        if isinstance(payload, Exception):
            raise payload
        status, media, headers = 200, "application/json", {}
        if isinstance(payload, tuple):
            status, media, payload, headers = payload
        response = requests.Response()
        response.status_code = status
        response.headers.update({"Content-Type": media, **headers})
        response.request = request
        response.url = request.url
        response.raw = io.BytesIO(
            payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        )
        fixture.responses.append(response)
        return response

    monkeypatch.setattr(transport.Config, "_known_file_config_loader", load)
    monkeypatch.setattr(transport.shutil, "which", lambda name: "/fake/databricks")
    monkeypatch.setattr(
        transport.DatabricksCliTokenSource,
        "_get_cli_version",
        lambda path: transport.CliVersion(1, 26, 0),
    )
    monkeypatch.setattr(transport, "databricks_cli", oauth)
    monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", send)
    return fixture


def test_doctor_checks_named_profile_sdk_deployment_actors_and_read_access(
    service, capsys
):
    assert (
        cli.main(
            ["--profile", "team", "--app", "cap-admin", "doctor", "--format", "json"]
        )
        == 0
    )
    assert service.profiles == ["team"]
    assert service.oauth == [("databricks-cli", "team")]
    assert [call.url for call in service.calls] == [
        WORKSPACE + "/.well-known/databricks-config",
        WORKSPACE + ME,
        WORKSPACE + DEPLOYMENT,
        APP + BUILD,
        APP + CONTEXT,
        APP + VERSION,
        APP + STUDIES,
    ]
    assert all(call.method == "GET" for call in service.calls)
    assert all(
        call.headers["Authorization"] == service.login["Authorization"]
        for call in service.calls[1:]
    )
    assert not any(
        name.lower().startswith("x-forwarded")
        for call in service.calls
        for name in call.headers
    )
    captured = capsys.readouterr()
    assert not captured.err
    assert json.loads(captured.out) == {
        "app": "cap-admin",
        "workspaceId": "12345",
        "workspaceUrl": WORKSPACE,
        "user": "reader@example.com",
        "version": 1,
        "buildId": "app-123",
        "features": ["studies"],
        "canEdit": True,
        "visibleStudies": 0,
    }


@pytest.mark.parametrize(
    "profile,app",
    [("", "cap-admin"), (" team", "cap-admin"), ("team", APP), ("team", "../app")],
)
def test_invalid_selection_never_loads_config(service, profile, app):
    with pytest.raises(CliError):
        Client(profile, app)
    assert not service.profiles and not service.calls


@pytest.mark.parametrize(
    "name",
    [
        "DATABRICKS_TOKEN",
        "DATABRICKS_HOST",
        "DATABRICKS_CLIENT_ID",
        "DATABRICKS_CONFIG_PROFILE",
    ],
)
def test_ambient_overrides_are_rejected_before_sdk_init(monkeypatch, service, name):
    monkeypatch.setenv(name, "synthetic")
    with pytest.raises(CliError, match="conflicting"):
        Client("team")
    assert not service.profiles and not service.calls


@pytest.mark.parametrize(
    "settings",
    [
        {"host": None},
        {"host": "http://team.cloud.databricks.com"},
        {"host": "https://user@team.cloud.databricks.com"},
        {"host": "https://accounts.cloud.databricks.com"},
        {"host": "https://team.cloud.databricks.com.example.org"},
        {"host": WORKSPACE + "/path"},
        {"auth_type": "pat"},
        {"auth_type": "oauth-m2m"},
        {"auth_type": "external-browser"},
        {"token": "synthetic"},
        {"client_id": "synthetic"},
        {"group_id": "synthetic"},
        {"skip_verify": True},
        {"databricks_cli_path": "/different/path"},
    ],
)
def test_never_falls_back_to_another_auth_method_or_host(service, settings):
    service.profile.update(settings)
    with pytest.raises(CliError):
        Client("team")
    assert not service.oauth
    assert not any("Authorization" in call.headers for call in service.calls)


def test_unknown_cli_cannot_fall_back_to_host(service, monkeypatch):
    monkeypatch.setattr(
        transport.DatabricksCliTokenSource,
        "_get_cli_version",
        lambda path: transport.CliVersion(),
    )
    with pytest.raises(CliError, match="Databricks CLI"):
        Client("team")
    assert not service.oauth


@pytest.mark.parametrize(
    "path,field,value",
    [
        (ME, "active", False),
        (ME, "schemas", []),
        (ME, "userName", "4efdb357-6637-40a9-9c62-741beca9ed93"),
        (ME, "userName", None),
        (ME, "userName", "person\x1b@example.com"),
        (ME, "emails", [{"primary": True, "value": "someone@example.com"}]),
        (ME, "emails", [{"primary": True, "value": "reader@example.com"}] * 2),
        (DEPLOYMENT, "name", "wrong-app"),
        (DEPLOYMENT, "url", APP + ".example.org"),
        (DEPLOYMENT, "url", APP.replace("12345", "54321")),
        (DEPLOYMENT, "url", APP.replace("aws", "gcp")),
        (DEPLOYMENT, "url", APP.replace("https:", "http:")),
        (DEPLOYMENT, "url", APP + ":443/other"),
        (DEPLOYMENT, "url", APP + "?workspace=1"),
        (DEPLOYMENT, "url", APP.replace("https://", "https://other@")),
        (DEPLOYMENT, "url", None),
    ],
)
def test_no_app_requests_before_verifying_human_and_derived_url(
    service, path, field, value
):
    service.routes[path][field] = value
    with pytest.raises(CliError):
        Client("team")
    assert all(call.url.startswith(WORKSPACE + "/") for call in service.calls)


@pytest.mark.parametrize(
    "path,field,value",
    [
        (CONTEXT, "workspaceUrl", "https://other.cloud.databricks.com"),
        (CONTEXT, "workspaceId", "54321"),
        (CONTEXT, "user", None),
        (CONTEXT, "user", "different@example.com"),
        (VERSION, "user", "different@example.com"),
        (VERSION, "workspaceId", "54321"),
        (VERSION, "buildId", "app-456"),
        (VERSION, "version", 2),
        (VERSION, "version", True),
        (VERSION, "features", "studies"),
        (VERSION, "features", ["token=private"]),
        (BUILD, "buildId", ""),
        (BUILD, "buildId", "unsafe\nvalue"),
    ],
)
def test_identity_and_protocol_fail_closed_on_initial_and_write_checks(
    service, path, field, value
):
    client = Client("team")
    service.routes[path][field] = value
    with pytest.raises(CliError):
        client.post(STUDIES, {"revision": 1})
    with pytest.raises(CliError):
        list(client.stream(STREAM, {"message": "hi"}))
    with pytest.raises(CliError):
        Client("team")
    assert all(call.method == "GET" for call in service.calls)


def test_build_change_cannot_reauthorize_a_reviewed_write(service):
    client = Client("team")
    service.routes[BUILD]["buildId"] = service.routes[VERSION]["buildId"] = "app-456"
    with pytest.raises(CliError, match="review"):
        client.post(STUDIES, {})
    assert all(call.method == "GET" for call in service.calls)


@pytest.mark.parametrize("path", [BUILD, CONTEXT, VERSION, STUDIES])
def test_response_build_header_must_agree_with_discovery(service, path):
    service.routes[path] = (
        200,
        "application/json",
        service.routes[path],
        {"X-CAP-Build": "other"},
    )
    with pytest.raises(CliError, match="build changed"):
        Client("team").get(STUDIES)


def test_feature_change_requires_review_even_for_the_same_build(service):
    client = Client("team")
    service.routes[VERSION]["features"] = []
    with pytest.raises(CliError, match="review"):
        client.post(STUDIES, {})
    assert all(call.method == "GET" for call in service.calls)


def test_refresh_during_read_checks_identity_before_sending_another_study_request(
    service,
):
    client = Client("team")
    service.login["Authorization"] = "Bearer refreshed"
    service.routes[CONTEXT]["user"] = "someone@example.com"
    with pytest.raises(CliError):
        client.get(STUDIES)
    assert not any(call.url == APP + STUDIES for call in service.calls)


def test_concurrent_gets_verify_refresh_once_then_use_separate_sessions(service, monkeypatch):
    client = Client("team")
    service.calls.clear()
    service.login["Authorization"] = "Bearer refreshed"
    request = requests.Session.request
    ready, reading = Barrier(3, timeout=5), Barrier(3, timeout=5)
    sessions = []

    def observe(session, method, url, **kwargs):
        if url == APP + STUDIES:
            assert method == "GET" and not session.trust_env and not kwargs["allow_redirects"]
            sessions.append(session)
            reading.wait()
        return request(session, method, url, **kwargs)

    def read(index):
        ready.wait()
        return client.get(STUDIES, {"after": index})

    monkeypatch.setattr(requests.Session, "request", observe)
    with ThreadPoolExecutor(max_workers=3) as pool:
        assert list(pool.map(read, range(3))) == [service.routes[STUDIES]] * 3
    assert len(set(sessions)) == 3
    assert [call.url for call in service.calls[:3]] == [APP + path for path in (BUILD, CONTEXT, VERSION)]
    assert sorted(call.url for call in service.calls[3:]) == [f"{APP}{STUDIES}?after={i}" for i in range(3)]
    assert all(call.headers["Authorization"] == service.login["Authorization"] for call in service.calls)


@pytest.mark.parametrize("path, field", [(CONTEXT, "user"), (BUILD, "buildId")])
def test_concurrent_refresh_mismatch_never_reaches_study(service, path, field):
    client = Client("team")
    service.login["Authorization"] = "Bearer refreshed"
    service.routes[path][field] = "changed"
    with ThreadPoolExecutor(max_workers=3) as pool:
        checks = [pool.submit(client.get, STUDIES) for _ in range(3)]
        for check in checks:
            with pytest.raises(CliError, match="workspace|build changed"):
                check.result()
    assert not any(call.url == APP + STUDIES for call in service.calls)


@pytest.mark.parametrize(
    "path",
    [
        "",
        "/api/jobs",
        "//example.org",
        APP + STUDIES,
        STUDIES + "/../x",
        STUDIES + "/a?b",
        STUDIES + "/%2F",
    ],
)
def test_only_absolute_cc_paths(service, path):
    client = Client("team")
    with pytest.raises(CliError):
        client.get(path)
    with pytest.raises(CliError):
        client.post(path, {})
    assert all(call.method == "GET" for call in service.calls)


def test_exact_session_route_keeps_payload_out_of_url_and_pins_build(service):
    path = "/api/cc/benchmarks/upload"
    service.routes[path] = {"run": 42}
    client = transport.Client("team")
    headers = {"Content-Type": "application/octet-stream", "X-CC-Action": "upload"}
    params = {"example_id": "synthetic", "label": "good", "source_kind": "codex"}
    body = b'{"message":"example text"}'
    assert client.upload(path, body, headers=headers, params=params) == {"run": 42}
    sent = service.calls[-1]
    assert sent.method == "POST" and sent.body == body and "message" not in sent.url
    assert (
        sent.headers["X-CAP-Build"] == "app-123"
        and sent.headers["Content-Type"] == headers["Content-Type"]
    )
    with pytest.raises(CliError):
        client.upload(
            path, body, headers={**headers, "X-Forwarded-Email": "other"}, params=params
        )
    with pytest.raises(CliError):
        client.upload(path, body, headers=headers, params={**params, "text": "private"})
    assert service.calls[-1] is sent


def test_get_params_and_guarded_post_with_async_checkpoint(service):
    client = Client("team")
    client.get(STUDIES, {"after": 2})
    assert service.calls[-1].url == APP + STUDIES + "?after=2"
    path = STUDIES + "/pilot/operations"
    service.routes[path] = (
        202,
        "application/json; charset=utf-8",
        {"replayed": False},
        {},
    )
    request = {"command": {"kind": "prepare"}, "revision": 3, "checkpoint": 1}
    result = client.post(
        path, request, headers={"X-CAP-Checkpoint": "1", "Prefer": "respond-async"}
    )
    assert result == {"replayed": False}
    assert [call.url for call in service.calls[-4:]] == [
        APP + p for p in (BUILD, CONTEXT, VERSION, path)
    ]
    write = service.calls[-1]
    assert write.method == "POST" and json.loads(write.body) == request
    assert write.headers["X-CAP-Build"] == "app-123"
    assert write.headers["X-CAP-Request"] == write.headers["X-CAP-Checkpoint"] == "1"
    assert write.headers["Content-Type"] == "application/json"
    assert write.headers["Prefer"] == "respond-async"


@pytest.mark.parametrize(
    "header",
    [
        "Host",
        "Authorization",
        "X-Forwarded-Email",
        "cookie",
        "x-cap-build",
        "x-cap-request",
    ],
)
def test_callers_cannot_override_identity_or_guard_headers(service, header):
    with pytest.raises(CliError):
        Client("team").post(STUDIES, {}, headers={header: "override"})
    assert all(call.method == "GET" for call in service.calls)


@pytest.mark.parametrize("path", [ME, DEPLOYMENT, BUILD, CONTEXT, VERSION, STUDIES])
def test_discovery_and_app_redirects_are_never_followed(service, path):
    service.routes[path] = (
        307,
        "application/json",
        {},
        {"Location": "https://private.invalid/redirect"},
    )
    with pytest.raises(CliError) as exc:
        Client("team").get(STUDIES)
    assert "private" not in str(exc.value)
    assert not any("private" in call.url for call in service.calls)


@pytest.mark.parametrize(
    "reply",
    [
        requests.Timeout("private"),
        (307, "application/json", {}, {"Location": WORKSPACE + ME}),
        (409, "application/json", {"error": "private", "nextAction": "private"}, {}),
        (429, "text/plain", b"private", {}),
        (503, "application/json", {"error": "private"}, {}),
        (200, "text/html", b"private", {}),
        (200, "application/json", b'{"value": "private"', {}),
        (200, "application/json", b'{"id": "private", "id": 1}', {}),
        (200, "application/json", b'["private"]', {}),
        (200, "application/json", b'{"private": NaN}', {}),
        (200, "application/json", {}, {"X-CAP-Build": "unexpected"}),
    ],
)
def test_uncertain_writes_are_attempted_once_with_no_raw_errors(service, reply, capsys):
    client = Client("team")
    service.routes[STUDIES] = reply
    with pytest.raises(CliError) as exc:
        client.post(STUDIES, {"draft": "private"})
    assert sum(call.method == "POST" for call in service.calls) == 1
    assert service.calls[-1].url == APP + STUDIES
    assert "private" not in str(exc.value)
    assert "private" not in capsys.readouterr().err


def test_permission_denied_is_actionable_and_does_not_read_error_text(service):
    service.routes[VERSION] = (403, "application/json", {"error": "private"}, {})
    with pytest.raises(HttpError) as exc:
        Client("team")
    assert exc.value.status == 403 and "scopes" in str(exc.value)
    assert "private" not in str(exc.value)


def test_sdk_diagnostics_do_not_reach_output(service, monkeypatch, capsys, caplog):
    def login_error(config):
        transport.logging.getLogger("databricks.sdk").warning("private")
        raise ValueError("private")

    monkeypatch.setattr(transport, "databricks_cli", login_error)
    assert cli.main(["--profile", "team", "doctor"]) == 1
    captured = capsys.readouterr()
    assert not captured.out and "auth login" in captured.err
    assert "private" not in captured.err + caplog.text


def test_stream_handles_comments_multiline_and_fragmented_utf8(service):
    message = "☕" * 2500
    frame = (
        ': hello\r\n\r\nevent: delta\r\ndata: {"type": "delta",\r\ndata: "text": "'
        + message
        + '"}\r\n\r\n'
        'event: done\ndata: {"type":"done","sessionId":"s1"}\n\n'
    )
    service.routes[STREAM] = (
        200,
        "text/event-stream; charset=utf-8",
        frame.encode(),
        {},
    )
    events = Client("team").stream(STREAM, {"message": "hello"})
    assert list(events) == [
        {"type": "delta", "text": message},
        {"type": "done", "sessionId": "s1"},
    ]
    call = service.calls[-1]
    assert call.method == "POST" and call.url == APP + STREAM
    assert call.headers["Accept"] == "text/event-stream"
    assert (
        call.headers["X-CAP-Build"] == "app-123"
        and call.headers["X-CAP-Request"] == "1"
    )
    assert sum(call.method == "POST" for call in service.calls) == 1


def test_sse_error_event_omits_upstream_error_text(service):
    data = b'event: error\ndata: {"type":"error","status":403,"error":"private","nextAction":"private"}\n\n'
    service.routes[STREAM] = (200, "text/event-stream", data, {})
    [event] = Client("team").stream(STREAM, {})
    assert (
        event["type"] == "error"
        and event["status"] == 403
        and "private" not in str(event)
    )


def test_stream_is_incremental_and_closes_the_response_when_consumer_stops(service):
    frame = b'data: {"type":"delta","text":"start"}\n\n'
    service.routes[STREAM] = (
        200,
        "text/event-stream",
        frame + b"data: " + b"x" * 8192,
        {},
    )
    events = Client("team").stream(STREAM, {})
    assert next(events)["text"] == "start"
    raw = service.responses[-1].raw
    assert raw.tell() < 8192
    events.close()
    assert raw.closed


def test_overlong_unterminated_stream_line_is_refused(service):
    service.routes[STREAM] = (
        200,
        "text/event-stream",
        b"data: " + b"x" * (8 * 1024 * 1024),
        {},
    )
    with pytest.raises(CliError):
        list(Client("team").stream(STREAM, {}))
    assert sum(call.method == "POST" for call in service.calls) == 1


@pytest.mark.parametrize(
    "cloud,domain", [("azure", "azuredatabricks.net"), ("gcp", "gcp.databricks.com")]
)
def test_named_app_on_another_supported_cloud(service, cloud, domain):
    origin = f"https://custom-name-12345.{cloud}.databricksapps.com"
    service.profile.update(host=f"https://team.{domain}", auth_type="databricks-cli")
    service.routes[CONTEXT]["workspaceUrl"] = service.profile["host"]
    service.routes["/.well-known/databricks-config"]["cloud"] = cloud
    service.routes["/api/2.0/apps/custom-name"] = {
        "name": "custom-name",
        "url": origin + "/",
    }
    Client("team", "custom-name").get(STUDIES)
    assert service.calls[-1].url == origin + STUDIES


@pytest.mark.parametrize(
    "reply",
    [
        requests.ConnectionError("private"),
        (200, "application/json", {"error": "private"}, {}),
        (200, "text/event-stream", b"", {}),
        (200, "text/event-stream", b'data: {"type":"done"}\n', {}),
        (200, "text/event-stream", b"data: private\n\n", {}),
        (
            200,
            "text/event-stream",
            b'event: done\ndata: {"type":"delta","text":"private"}\n\n',
            {},
        ),
    ],
)
def test_unconfirmed_stream_has_no_replay(service, reply):
    service.routes[STREAM] = reply
    with pytest.raises(CliError) as exc:
        list(Client("team").stream(STREAM, {}))
    assert "private" not in str(exc.value)
    assert sum(call.method == "POST" for call in service.calls) == 1
