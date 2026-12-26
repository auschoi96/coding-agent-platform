"""Profile-bound Databricks discovery and single-attempt HarnessOps App requests."""

import hashlib
import json
import logging
import os
import re
import shutil
from collections.abc import Iterator
from contextlib import closing, contextmanager
from threading import Lock
from urllib.parse import urlsplit

import requests
from databricks.sdk import WorkspaceClient
from databricks.sdk.config import Config
from databricks.sdk.credentials_provider import (
    CliVersion,
    DatabricksCliTokenSource,
    credentials_strategy,
    databricks_cli,
)
from databricks.sdk.service.iam import UserSchema

from . import __version__
from .errors import CliError, safe_text

_API = re.compile(r"/api/cc(?:/[A-Za-z0-9_-][A-Za-z0-9_.:-]*)+")
_APP = re.compile(r"[a-z0-9][a-z0-9-]{0,29}")
_BUILD = re.compile(r"[A-Za-z0-9._-]{1,128}")
_CLOUDS = {
    ".cloud.databricks.com": "aws",
    ".azuredatabricks.net": "azure",
    ".gcp.databricks.com": "gcp",
}
_LOGIN = "Sign in with databricks auth login using a named human workspace profile, then run doctor."
_IDENTITY = "Could not verify the same workspace and human across Databricks and the app. Run doctor."
_STALE = "The service build changed. Reopen the study and review the action again."
_PROTOCOL = "Incompatible HarnessOps service. Check the client and app versions with the operator."
_INVALID = "Unexpected service response. Check the app version and reopen the study."
_UNCERTAIN = (
    "The request outcome is unknown. Check saved activity before repeating any action."
)


class HttpError(CliError):
    """A status for domain-specific handling, without the response body."""

    def __init__(self, status: int):
        self.status = status
        message = {
            401: _LOGIN,
            403: "Access denied. Check app permissions and delegated scopes for this profile.",
            404: "Resource unavailable. Check the app version and the requested ID.",
            409: "The app, study or action changed. Refresh and review before continuing.",
            429: "Request limit reached. Check activity before trying again.",
        }.get(status, "Check the request and the app's availability.")
        super().__init__(f"HTTP {status}. {message}")


def _workspace_cloud(origin: str) -> str:
    if isinstance(origin, str) and re.fullmatch(
        r"https://[a-z0-9-]+(?:\.[a-z0-9-]+)+", origin
    ):
        for suffix, cloud in _CLOUDS.items():
            if origin.endswith(suffix) and not origin.startswith("https://accounts."):
                return cloud
    raise CliError("Use an HTTPS Databricks workspace profile.")


class _WorkspaceAdapter(requests.adapters.HTTPAdapter):
    """The SDK probes host metadata before it initializes the OAuth strategy."""

    def _allow(self, request):
        return request.method == "GET"

    def send(self, request, **kwargs):
        url = urlsplit(request.url)
        _workspace_cloud(f"{url.scheme}://{url.netloc}")
        if not self._allow(request):
            raise CliError(_IDENTITY)
        response = super().send(request, **kwargs)
        if 300 <= response.status_code < 400:
            response.close()
            raise CliError(
                "Databricks redirected the request. Check the selected workspace."
            )
        return response


@credentials_strategy("databricks-cli", ["host", "profile"], supports_group=False)
def _profile_oauth(config: Config):
    _workspace_cloud(config.host)
    if (
        config.auth_type not in (None, "databricks-cli")
        or config.is_any_auth_configured
        or config.databricks_cli_path
        or config.skip_verify
    ):
        raise CliError(_LOGIN)
    # SDK 0.168.0 otherwise silently falls back to --host on an unknown or
    # legacy CLI. Use the SDK's cached version probe on the very same binary.
    executable = shutil.which("databricks")
    if not executable or DatabricksCliTokenSource._get_cli_version(
        executable
    ) < CliVersion(1, 0, 0):
        raise CliError("Use Databricks CLI 1.0 or newer with named OAuth profiles.")
    config.databricks_cli_path = executable
    config.auth_type = "databricks-cli"
    return databricks_cli(config)


@contextmanager
def _sdk_call():
    # The SDK includes configuration and subprocess details in diagnostics.
    logger = logging.getLogger("databricks.sdk")
    prior_level = logger.level
    logger.setLevel(logging.CRITICAL + 1)
    try:
        yield
    except CliError:
        raise
    except Exception:
        raise CliError(_LOGIN) from None
    finally:
        logger.setLevel(prior_level)


def _workspace(profile: str, adapter: _WorkspaceAdapter) -> WorkspaceClient:
    # The SDK resolves ambient attributes *before* the selected profile.
    overrides = {
        "DATABRICKS_HOST",
        "DATABRICKS_WORKSPACE_ID",
        "DATABRICKS_ACCOUNT_ID",
        "DATABRICKS_GROUP_ID",
        "DATABRICKS_CONFIG_PROFILE",
        "DATABRICKS_AUTH_TYPE",
        "DATABRICKS_CONFIG_FILE",
        "DATABRICKS_CLI_PATH",
        "DATABRICKS_DISCOVERY_URL",
    }
    for attr in Config.attributes():
        if attr.auth and attr.env:
            overrides.update([attr.env, *attr.env_aliases])
    if not overrides.isdisjoint(os.environ):
        raise CliError(
            "Remove conflicting Databricks authentication or workspace overrides and use --profile."
        )
    os.environ["DATABRICKS_CLI_DISABLE_TELEMETRY"] = "1"
    config = Config(
        profile=profile,
        credentials_strategy=_profile_oauth,
        http_adapter=adapter,
        http_timeout_seconds=20,
        retry_timeout_seconds=15,
        disable_async_token_refresh=True,
        debug_headers=False,
        product="harnessops",
        product_version=__version__,
    )
    if config.profile != profile or config.auth_type != "databricks-cli":
        raise CliError(_LOGIN)
    return WorkspaceClient(config=config)


def _human(workspace: WorkspaceClient) -> str:
    me = workspace.current_user.me()
    primary = [email.value for email in me.emails or [] if email.primary]
    if (
        me.active is not True
        or not me.id
        or UserSchema.URN_IETF_PARAMS_SCIM_SCHEMAS_CORE_2_0_USER
        not in (me.schemas or [])
        or not isinstance(me.user_name, str)
        or not me.user_name.isprintable()
        or not re.fullmatch(r"[^@\s,;<>]+@[^@\s,;<>]+", me.user_name)
        or (
            primary
            and (
                len(primary) != 1 or (primary[0] or "").lower() != me.user_name.lower()
            )
        )
        or getattr(me, "application_id", None)
    ):
        raise CliError(_IDENTITY)
    return me.user_name.lower()


def _object(data: bytes) -> dict:
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise CliError(_INVALID)
        return obj

    def invalid_number(_):
        raise CliError(_INVALID)

    try:
        obj = json.loads(
            data.decode("utf-8"),
            object_pairs_hook=unique,
            parse_constant=invalid_number,
        )
    except (ValueError, RecursionError):
        raise CliError(_INVALID) from None
    if not isinstance(obj, dict):
        raise CliError(_INVALID)
    return obj


def _events(response: requests.Response) -> Iterator[dict]:
    # Buffer one frame at a time, including UTF-8 characters split across chunks.
    pending = bytearray()
    data = bytearray()
    event = None
    received = False
    for chunk in response.iter_content(4096):
        first, *lines = chunk.split(b"\n")
        pending.extend(first)
        if len(pending) > 8 * 1024 * 1024:
            raise CliError(_INVALID)
        for following in lines:
            line = pending.removesuffix(b"\r")
            pending = bytearray(following)
            if line.startswith(b"data:"):
                data.extend(line[5:].removeprefix(b" ") + b"\n")
            elif line.startswith(b"event:"):
                event = line[6:].strip()
            elif not line:
                if data:
                    item = _object(data)
                    if event and item.get("type") != event.decode("utf-8"):
                        raise CliError(_INVALID)
                    if item.get("type") == "error":
                        status = item.get("status")
                        item = {"type": "error", "error": _UNCERTAIN}
                        if type(status) is int and 400 <= status <= 599:
                            item["status"] = status
                    received = True
                    yield item
                    data.clear()
                event = None
            if len(data) > 8 * 1024 * 1024:
                raise CliError(_INVALID)
    if not received or pending or data or event:
        raise CliError(_UNCERTAIN)


def _extra_headers(headers: dict | None) -> dict:
    # Domain modules may select a checkpoint or an action, never the actor,
    # build, destination or authentication scheme.
    allowed = {
        "x-cap-checkpoint": "1",
        "prefer": "respond-async",
        "x-cc-action": r"[a-z][a-z0-9-]{0,63}",
    }
    result = {}
    for key, value in (headers or {}).items():
        name = key.lower() if isinstance(key, str) else ""
        if (
            name not in allowed
            or name in result
            or not isinstance(value, str)
            or not re.fullmatch(allowed[name], value)
        ):
            raise CliError("Unsupported request header.")
        result[name] = value
    return result


class Client:
    """One verified human, workspace and service build for the lifetime of a command."""

    def __init__(self, profile: str, app: str = "cap-admin"):
        if (
            not isinstance(profile, str)
            or not profile.strip()
            or profile.strip() != profile
            or not profile.isprintable()
        ):
            raise CliError("Specify a named Databricks profile.", code=2)
        if not isinstance(app, str) or not _APP.fullmatch(app):
            raise CliError("Specify the name of a Databricks App.", code=2)
        self.app = app
        with _sdk_call(), closing(_WorkspaceAdapter()) as adapter:
            workspace = _workspace(profile, adapter)
            self.workspace_url = workspace.config.host
            cloud = _workspace_cloud(self.workspace_url)
            self.workspace_id = str(workspace.get_workspace_id())
            if not re.fullmatch(r"[1-9][0-9]{0,18}", self.workspace_id):
                raise CliError(_IDENTITY)
            self.user = _human(workspace)
            deployed = workspace.apps.get(name=app)
            expected = f"https://{app}-{self.workspace_id}.{cloud}.databricksapps.com"
            if deployed.name != app or deployed.url not in (expected, expected + "/"):
                raise CliError(
                    "The app URL does not match the selected workspace and app name."
                )
            self._origin = expected
            self._authenticate = workspace.config.authenticate
        self.build_id = ""
        self.features: tuple[str, ...] = ()
        self._verified = None
        self._auth_lock = Lock()
        self._headers()

    def _headers(self, *, write: bool = False) -> dict:
        with _sdk_call():
            auth = self._authenticate()
            if set(auth) != {"Authorization"} or not re.fullmatch(
                r"(?i:Bearer) [!-~]+", auth["Authorization"]
            ):
                raise CliError(_LOGIN)
            # Recheck after an SDK refresh, including during a long watch. Keep
            # only an in-memory change detector. Use the same headers for the
            # verification and the actual request even if refresh is imminent.
            fingerprint = hashlib.sha256(auth["Authorization"].encode()).digest()
        headers = {
            **auth,
            "User-Agent": f"harnessops/{__version__}",
            "Cache-Control": "no-store",
            "X-CAP-Request": "1",
            "X-Requested-With": "fetch",
        }
        if write or self._verified != fingerprint:
            self._verify(headers)
            self._verified = fingerprint
        if write:
            headers.update(
                {"Content-Type": "application/json", "X-CAP-Build": self.build_id}
            )
        return headers

    def _verify(self, headers: dict) -> None:
        build = self._json("/api/cc/build", headers).get("buildId")
        if not isinstance(build, str) or not _BUILD.fullmatch(build):
            raise CliError(_PROTOCOL)
        if self.build_id and self.build_id != build:
            raise CliError(_STALE)
        self.build_id = build
        context = self._json("/api/cc/context", headers)
        if context.get("workspaceUrl") not in (
            self.workspace_url,
            self.workspace_url + "/",
        ):
            raise CliError(_IDENTITY)
        self._check_actor(context)
        version = self._json("/api/cc/cli/version", headers)
        self._check_actor(version)
        features = version.get("features")
        if (
            type(version.get("version")) is not int
            or version["version"] != 1
            or not isinstance(features, list)
            or not all(isinstance(x, str) and safe_text(x) == x for x in features)
        ):
            raise CliError(_PROTOCOL)
        if version.get("buildId") != build or (
            self._verified is not None and set(self.features) != set(features)
        ):
            raise CliError(_STALE)
        self.features = tuple(features)

    def _check_actor(self, data: dict) -> None:
        actor = data.get("user")
        if (
            data.get("workspaceId") != self.workspace_id
            or not isinstance(actor, str)
            or actor.lower() != self.user
        ):
            raise CliError(_IDENTITY)

    @contextmanager
    def _request(
        self,
        path: str,
        headers: dict,
        *,
        params: dict | None = None,
        payload: dict | None = None,
        upload: bytes | None = None,
        sse: bool = False,
    ) -> Iterator[requests.Response]:
        if not isinstance(path, str) or not _API.fullmatch(path):
            raise CliError("Invalid HarnessOps API path.")
        accept = "text/event-stream" if sse else "application/json"
        write = payload is not None or upload is not None
        try:
            # A fresh session prevents cookies, .netrc and proxy settings from
            # supplying a different identity. Requests defaults to zero retries.
            with requests.Session() as session:
                session.trust_env = False
                with session.request(
                    "POST" if write else "GET",
                    self._origin + path,
                    headers={**headers, "Accept": accept},
                    params=params,
                    json=payload,
                    data=upload,
                    allow_redirects=False,
                    stream=True,
                    timeout=(10, 270 if sse else 180 if write else 120),
                ) as response:
                    if not 200 <= response.status_code < 300:
                        raise HttpError(response.status_code)
                    if (
                        response.headers.get("Content-Type", "")
                        .split(";", 1)[0]
                        .strip()
                        .lower()
                        != accept
                    ):
                        raise CliError(_UNCERTAIN if write else _INVALID)
                    build = response.headers.get("X-CAP-Build")
                    if self.build_id and build is not None and build != self.build_id:
                        raise CliError(_STALE)
                    yield response
        except CliError:
            raise
        except Exception:
            raise CliError(
                _UNCERTAIN if write else "Unable to read the app. Run doctor."
            ) from None

    def _json(self, path: str, headers: dict, **kwargs) -> dict:
        with self._request(path, headers, **kwargs) as response:
            data = bytearray()
            for chunk in response.iter_content(64 * 1024):
                data.extend(chunk)
                if len(data) > 32 * 1024 * 1024:
                    raise CliError(_INVALID)
            obj = _object(data)
            served = response.headers.get("X-CAP-Build")
            if (
                path == "/api/cc/build"
                and served is not None
                and served != obj.get("buildId")
            ):
                raise CliError(_STALE)
            return obj

    def get(self, path: str, params: dict | None = None) -> dict:
        # Serialize SDK refresh and identity/build checks. Each GET then uses
        # its own verified headers and a fresh Session in _request.
        with self._auth_lock:
            headers = self._headers()
        return self._json(path, headers, params=params)

    def upload(self, path: str, data: bytes, *, params: dict, headers: dict) -> dict:
        # The sole binary route accepts a reviewed local session export. Neither
        # local filenames nor the session text belong in a URL or retry log.
        if (
            path != "/api/cc/benchmarks/upload"
            or not isinstance(data, bytes)
            or not 0 < len(data) <= 10 * 1024 * 1024
            or headers
            != {"Content-Type": "application/octet-stream", "X-CC-Action": "upload"}
            or set(params) != {"example_id", "source_kind", "label"}
            or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", params["example_id"])
            or params["source_kind"] not in ("codex", "claude_code", "mlflow")
            or params["label"] not in ("good", "bad", "partly")
        ):
            raise CliError(
                "Review the example ID, session source and label before uploading."
            )
        return self._json(
            path, {**self._headers(write=True), **headers}, params=params, upload=data
        )

    def post(self, path: str, payload: dict, *, headers: dict | None = None) -> dict:
        if not isinstance(payload, dict):
            raise CliError("Expected a JSON request object.")
        extra = _extra_headers(headers)
        return self._json(path, {**self._headers(write=True), **extra}, payload=payload)

    def stream(self, path: str, payload: dict) -> Iterator[dict]:
        if not isinstance(payload, dict):
            raise CliError("Expected a JSON request object.")
        with self._request(
            path, self._headers(write=True), payload=payload, sse=True
        ) as response:
            yield from _events(response)
