"""Harbor environment backed by Databricks Sandbox: one fresh sandbox per trial.

Sandboxes are microVMs that can't run nested containers. When ``image_schema`` is set and ``force_build``
is false: if the task has a prebuilt ``docker_image``, the trial starts from that image's Artifact Registry
copy (derived with ``evals/harbor/sandbox-image/Dockerfile``) with no replay; otherwise if the task's
``environment/Dockerfile`` starts from a shared ``owner/name:tag`` base image (not ``ubuntu:24.04``), the
trial starts from that base image's Artifact Registry copy and replays the Dockerfile's overlay steps on top.
Otherwise the task's ``environment/Dockerfile`` is replayed on the sandbox's Ubuntu 24.04 image with Harbor's
own Dockerfile replay.
Run with ``-e cap_harbor.databricks_sandbox:DatabricksSandboxEnvironment``.

A Sandbox defaults to its creator's credential and mounts (gap 76). Restricted reader trials request only SQL and AI Gateway
access for the agent and no credential for the verifier. The eval Job uses cap-trial or the arm's verified reader for a sealed
data comparison. harbor_job.py passes CAP_TRIAL_CLIENT_ID and CAP_TRIAL_CLIENT_SECRET_FILE (a 0600 file in a private
0700 temp folder, never a secret in Harbor's os.environ or --ek). Inside, Claude Code authenticates with the Sandbox's own refreshing token
(SANDBOX_TOKEN_COMMAND), for the model through the eval drop-in's apiKeyHelper and for MCP through managed-mcp.json's headersHelper,
so no token is passed into a trial.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, override
import tomllib

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config
from databricks.sdk.errors import DatabricksError
from databricks.sdk.service import sandbox as sb
from google.protobuf.duration_pb2 import Duration
from pydantic import Field, model_validator

from harbor.environments.base import BaseEnvironment, ExecResult, HealthcheckError, SandboxBuildFailedError
from harbor.environments.capabilities import EnvironmentCapabilities
from harbor.environments.definition import should_use_prebuilt_docker_image
from harbor.environments.options import EnvironmentOptions
from harbor.environments.snowflake.dockerfile_replay import CopyStep, RunStep, plan_from_dockerfile
from harbor.environments.tar_transfer import (
    extract_dir_from_bytes,
    pack_dir_to_bytes,
    remote_pack_command,
    remote_unpack_command,
    tar_pack_succeeded,
)
from harbor.models.environment_type import EnvironmentType

from cap_harbor import arms
from cap_harbor.sandbox_identity import DRIVER_SCOPES, private_sdk_call, require_identity, restricted_spec
from cap_harbor.sandbox_lifecycle import IDLE_MINUTES, READER_LEASE_DIR, SandboxTransport, TrialSandbox

# Linux caps one argv string at 128 KiB; exec-sync returns at most 512 KiB of stdout.
_ARG_CHUNK = 96 * 1024
_OUT_CHUNK = 384 * 1024
# The SDK's HTTP read timeout is 60 s and it retries on timeout, so longer commands
# run in the background and are polled instead of holding the request open.
_SYNC_LIMIT_SEC = 40
_POLL_SEC = 2
_SCRATCH = "/tmp/.harbor"
_MCP_REPLAY_DIR = "/etc/cap-mcp-replay"
_SANDBOX_IMAGE = "ubuntu:24.04"
_DEFAULT_SANDBOX_IMAGES = (
    _SANDBOX_IMAGE,
    f"library/{_SANDBOX_IMAGE}",
    f"docker.io/{_SANDBOX_IMAGE}",
    f"docker.io/library/{_SANDBOX_IMAGE}",
)
# Written by evals/harbor/sandbox-image/Dockerfile: the image's ENV, which sandboxes don't apply to commands.
_IMAGE_ENV_FILE = "/etc/sandbox-image.env"
_CLAUDE_DROPIN_DIR = "/etc/claude-code/managed-settings.d"
_CLAUDE_MANAGED_MCP = "/etc/claude-code/managed-mcp.json"
_CODEX_ETC_DIR = "/etc/codex"
_CODEX_CONFIG = f"{_CODEX_ETC_DIR}/config.toml"
_CODEX_MANAGED_CONFIG = f"{_CODEX_ETC_DIR}/managed_config.toml"
_CODEX_REQUIREMENTS = f"{_CODEX_ETC_DIR}/requirements.toml"
_CODEX_MODEL_CATALOG = f"{_CODEX_ETC_DIR}/model-catalog.json"
# Transient Ubuntu mirror-sync failures during Dockerfile RUN apt-get replay (exit 100 only).
_APT_RETRY_BACKOFFS_SEC: tuple[int, ...] = (5, 15)
_APT_TRANSIENT_MARKERS: tuple[str, ...] = (
    "mirror sync in progress",
    "hash sum mismatch",
    "file has unexpected size",
)
_APT_GET_STEP_RE = re.compile(r"(?:^|[\s;&|()])(?:/usr/bin/)?apt-get(?=\s)")
_APT_RETRIES_OPT = "-o Acquire::Retries=5"
_APT_RETRIES_WRAPPER = f'apt-get() {{ command apt-get {_APT_RETRIES_OPT} "$@"; }}\n'
_APT_CLEAR_PARTIALS = "rm -rf /var/lib/apt/lists/partial/* 2>/dev/null || true\n"


def _is_apt_get_step(command: str) -> bool:
    return bool(_APT_GET_STEP_RE.search(command))


def _is_transient_apt_failure(command: str, result: ExecResult) -> bool:
    if not _is_apt_get_step(command) or result.return_code != 100:
        return False
    combined = f"{result.stderr or ''}\n{result.stdout or ''}".lower()
    return any(marker in combined for marker in _APT_TRANSIENT_MARKERS)


# Prints the Sandbox's own token: the platform writes its creator's credential there, a 1-hour token it rewrites about every 30
# minutes, on default and custom images alike (docs/evidence/m16-spikes.md, S3 and S4).
SANDBOX_TOKEN_COMMAND = "sed -nE 's/^[[:space:]]*token[[:space:]]*=[[:space:]]*//p' /run/lakebox/databrickscfg | head -1"


def _read_secret_file(raw_path: str) -> str:
    """Read cap-trial's OAuth secret from a private 0600 regular file; never log its value."""
    if not raw_path:
        raise ValueError("CAP_TRIAL_CLIENT_SECRET_FILE is required when CAP_TRIAL_CLIENT_ID is set")
    path = Path(raw_path)
    try:
        lst = os.lstat(path)
    except OSError as exc:
        raise ValueError(f"CAP_TRIAL_CLIENT_SECRET_FILE is missing or unreadable: {raw_path}") from exc
    if stat.S_ISLNK(lst.st_mode):
        raise ValueError(f"CAP_TRIAL_CLIENT_SECRET_FILE must not be a symlink: {raw_path}")
    if not stat.S_ISREG(lst.st_mode):
        raise ValueError(f"CAP_TRIAL_CLIENT_SECRET_FILE must be a regular file: {raw_path}")
    if lst.st_mode & 0o077:
        raise ValueError(f"CAP_TRIAL_CLIENT_SECRET_FILE must not be group- or world-accessible: {raw_path}")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError as exc:
        raise ValueError(f"CAP_TRIAL_CLIENT_SECRET_FILE cannot be opened: {raw_path}") from exc
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or (fst.st_mode & 0o077):
            raise ValueError(f"CAP_TRIAL_CLIENT_SECRET_FILE failed post-open security check: {raw_path}")
        fh = os.fdopen(fd, "r", encoding="utf-8")
    except Exception:
        os.close(fd)
        raise
    with fh:
        secret = fh.read().strip()
    if not secret:
        raise ValueError(f"CAP_TRIAL_CLIENT_SECRET_FILE is empty: {raw_path}")
    return secret


def trial_client(profile: str | None = None, *, reader=False, restricted=False) -> WorkspaceClient:
    """cap-trial's client when harbor_job.py passed its credential file, else the default (a local run with a profile)."""
    if restricted and (not reader or profile or os.environ.get("CAP_STUDIO_RESTRICTED_SANDBOX") != "1"
                       or not re.fullmatch(r"https://[A-Za-z0-9.-]+/?", os.environ.get("DATABRICKS_HOST", ""))
                       or not os.environ.get("CAP_TRIAL_CLIENT_ID", "").strip()):
        raise ValueError("Invalid restricted reader client")
    if client_id := os.environ.get("CAP_TRIAL_CLIENT_ID"):
        secret = _read_secret_file(os.environ.get("CAP_TRIAL_CLIENT_SECRET_FILE", ""))
        scopes = list(DRIVER_SCOPES) if restricted else ["sandbox"]
        # An explicit auth type: another credential in the environment must not win (the SDK then skips its one-method check).
        config = Config(host=os.environ["DATABRICKS_HOST"], client_id=client_id, client_secret=secret,
                        auth_type="oauth-m2m", http_adapter=SandboxTransport(), **({"scopes": scopes} if reader else {}))
        if restricted and sorted(config.get_scopes()) != sorted(DRIVER_SCOPES):
            raise ValueError("Invalid restricted reader scopes")
        return WorkspaceClient(config=config)
    if reader:
        raise ValueError("Missing reader identity")
    return WorkspaceClient(profile=profile, http_adapter=SandboxTransport())


def _reader_lease_dir() -> Path:
    """Only the Job's private sibling of the credential file may hold reader markers."""
    directory = Path(os.environ.get(READER_LEASE_DIR, ""))
    secret = Path(os.environ.get("CAP_TRIAL_CLIENT_SECRET_FILE", ""))
    if not directory.is_absolute() or directory != secret.parent / "leases":
        raise ValueError("Missing private reader lease directory")
    for path in (directory.parent, directory):
        try:
            info = path.lstat()
        except OSError:
            raise ValueError("Invalid private reader lease directory") from None
        if not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.geteuid():
            raise ValueError("Invalid private reader lease directory")
    return directory


def _reader_scope(directory: Path | None) -> tuple[bool, str | None]:
    """Validate the Job's private inputs before selecting a client or creating either Sandbox."""
    marker = os.environ.get("CAP_STUDIO_RESTRICTED_SANDBOX")
    source = os.environ.get("CAP_STUDIO_SOURCE")
    if directory is None:
        if marker is not None or source is not None:
            raise ValueError("Missing paired reader settings")
        return False, None
    if source is not None and not re.fullmatch(
            r'\{"catalog":"[a-z][a-z0-9_]{0,127}",("controlled_query":"[a-f0-9]{64}",)?"warehouse":"[a-f0-9]{16}"\}', source):
        raise ValueError("Invalid Studio reader scope")
    # Older protected pairs have a source too. The Job's private sibling of
    # leases/ ensures losing the V4 marker cannot select their legacy behavior.
    try:
        fd = os.open(directory.parent / "restricted-sandbox", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if (marker == "1" and source and stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                    and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600
                    and info.st_size == len(source) and os.read(fd, len(source) + 1) == source.encode("ascii")):
                return True, source
        finally:
            os.close(fd)
    except FileNotFoundError:
        if marker is None:
            return False, source
    except OSError:
        pass
    raise ValueError("Invalid restricted Sandbox binding")


def pinned_reader_service(servers) -> bool:
    server = arms.ONTOLOGY_SERVER
    return (isinstance(servers, list) and len(servers) == 1 and isinstance(servers[0], dict)
            and servers[0].keys() == {"name", "url"} and servers[0]["name"] == server.replace(".", "-")
            and isinstance(servers[0]["url"], str)
            and re.fullmatch(r"https://[A-Za-z0-9.-]+/ai-gateway/mcp-services/" + re.escape(server),
                             servers[0]["url"]) is not None)


def managed_mcp(servers: list[dict[str, Any]]) -> dict:
    """Claude Code's managed MCP config for the trial's MCP servers: live gateway HTTP servers (with headersHelper reading the
    Sandbox's refreshing token) and offline stdio replay servers (replacing any live server of the same name). Exclusive control."""
    helper = f"printf '{{\"Authorization\":\"Bearer %s\"}}' \"$({SANDBOX_TOKEN_COMMAND})\""
    out: dict[str, dict[str, Any]] = {}
    for s in servers:
        name = str(s["name"])
        if s.get("transport") == "stdio":
            entry: dict[str, Any] = {
                "type": "stdio",
                "command": str(s["command"]),
                "args": [str(a) for a in (s.get("args") or [])],
            }
            if isinstance(s.get("env"), dict) and s["env"]:
                entry["env"] = {str(k): str(v) for k, v in s["env"].items()}
            out[name] = entry
        else:
            out[name] = {"type": "http", "url": str(s["url"]), "headersHelper": helper}
    return {"mcpServers": out}


def merge_replay_mcp_servers(
    live_servers: list[dict[str, Any]],
    replay_server_names: list[str],
    *,
    replay_script_remote: str = f"{_MCP_REPLAY_DIR}/mcp_replay.py",
    cassette_remote: str = f"{_MCP_REPLAY_DIR}/mcp_cassette.json",
    log_remote: str = "/tmp/cap-mcp-replay.jsonl",
) -> list[dict[str, Any]]:
    """Inject stdio replay server entries, replacing any live HTTP server of the same name."""
    from cap_harbor.mcp_replay import normalize_mcp_server_name

    replay_set = {normalize_mcp_server_name(n) for n in replay_server_names if n and n.strip()}
    replay_set.discard("")
    merged: list[dict[str, Any]] = [
        s for s in live_servers if normalize_mcp_server_name(str(s.get("name") or "")) not in replay_set
    ]
    for name in sorted(replay_set):
        merged.append({
            "name": name,
            "transport": "stdio",
            "command": "/usr/bin/python3",
            "args": [replay_script_remote, "--cassette", cassette_remote, "--server", name, "--log", log_remote],
        })
    return merged


def task_mcp_replay_metadata(environment_dir: Path) -> tuple[str | None, list[str]]:
    """Read optional `[metadata] mcp_cassette_sha256` and `mcp_replay_servers` from the task's `task.toml`."""
    from cap_harbor.mcp_replay import normalize_mcp_server_name

    task_toml = environment_dir.parent / "task.toml"
    if not task_toml.is_file():
        return None, []
    try:
        doc = tomllib.loads(task_toml.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 - malformed task.toml is surfaced elsewhere
        return None, []
    meta = doc.get("metadata") if isinstance(doc.get("metadata"), dict) else {}
    sha = str(meta.get("mcp_cassette_sha256") or "").strip() or None
    raw_servers = meta.get("mcp_replay_servers")
    servers = (
        [normalize_mcp_server_name(str(s)) for s in raw_servers if isinstance(s, str) and s.strip()]
        if isinstance(raw_servers, list)
        else []
    )
    return sha, [s for s in servers if s]


def codex_managed_config_with_attribution(
    raw_toml: str,
    *,
    trial_name: str,
    run_id: str,
    arm: str | None = None,
) -> str:
    """Attach per-trial [model_providers.cap_gateway.http_headers] request tags to Codex managed_config.toml (valid TOML)."""
    from cap_harbor.results import TRIAL_ATTRIBUTION_HEADER, build_trial_attribution_tags

    parsed = tomllib.loads(raw_toml)
    tags = build_trial_attribution_tags(trial_name, run_id=run_id, arm=arm)
    tags_json = json.dumps(tags, separators=(",", ":"), sort_keys=True)
    header_line = f'{json.dumps(TRIAL_ATTRIBUTION_HEADER)} = {json.dumps(tags_json)}'
    existing_headers = ((parsed.get("model_providers") or {}).get("cap_gateway") or {}).get("http_headers")
    if isinstance(existing_headers, dict):
        # Replace/append inside existing [model_providers.cap_gateway.http_headers] table
        lines = raw_toml.splitlines()
        out_lines: list[str] = []
        in_table = False
        replaced = False
        for line in lines:
            stripped = line.strip()
            if stripped.startswith("[") and stripped.endswith("]"):
                if in_table and not replaced:
                    out_lines.append(header_line)
                    replaced = True
                in_table = stripped == "[model_providers.cap_gateway.http_headers]"
                out_lines.append(line)
                continue
            if in_table and stripped.startswith(f'"{TRIAL_ATTRIBUTION_HEADER}"') or (
                in_table and stripped.startswith(TRIAL_ATTRIBUTION_HEADER)
            ):
                out_lines.append(header_line)
                replaced = True
                continue
            out_lines.append(line)
        if in_table and not replaced:
            out_lines.append(header_line)
        rendered = "\n".join(out_lines) + "\n"
    else:
        rendered = (
            raw_toml.rstrip("\n")
            + "\n\n[model_providers.cap_gateway.http_headers]\n"
            + header_line
            + "\n"
        )
    reparsed = tomllib.loads(rendered)
    got = (
        (((reparsed.get("model_providers") or {}).get("cap_gateway") or {}).get("http_headers") or {}).get(
            TRIAL_ATTRIBUTION_HEADER
        )
    )
    if got != tags_json:
        raise ValueError("Codex managed_config.toml attribution header mismatch after rendering")
    return rendered


_CLAUDE_SUBAGENTS_DIR = "/logs/agent/sessions/agents"
_CLAUDE_INSTRUCTIONS_FILE = "/logs/agent/sessions/CLAUDE.md"
_SUBAGENT_FILENAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}\.md$")
SUBAGENT_ALLOWED_FRONTMATTER_KEYS = frozenset({"name", "description", "tools", "disallowedTools"})
SUBAGENT_MAX_BYTES = 65_536
INSTRUCTIONS_MAX_BYTES = 65_536


def validate_claude_instructions_file(instructions_file: Path) -> Path:
    """Validate an optional Claude Code lead instructions file (`CLAUDE.md`) mounted 0444 root:root at `$CLAUDE_CONFIG_DIR/CLAUDE.md`.

    Must be a plain UTF-8 regular `.md` file (no symlinks, <= 64 KiB, non-empty, no UTF-8 BOM, no NUL bytes).
    """
    if instructions_file.is_symlink() or not instructions_file.is_file():
        raise ValueError(f"instructions_file must be an existing regular file (no symlinks): {instructions_file}")
    if instructions_file.suffix.lower() != ".md":
        raise ValueError(f"instructions_file must be a .md file: {instructions_file.name!r}")
    raw = instructions_file.read_bytes()
    if not raw:
        raise ValueError(f"instructions_file is empty: {instructions_file.name!r}")
    if len(raw) > INSTRUCTIONS_MAX_BYTES:
        raise ValueError(f"instructions_file exceeds {INSTRUCTIONS_MAX_BYTES} bytes: {instructions_file.name!r}")
    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError(f"instructions_file refuses UTF-8 BOM: {instructions_file.name!r}")
    if b"\x00" in raw:
        raise ValueError(f"instructions_file refuses binary/NUL bytes: {instructions_file.name!r}")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"instructions_file is not valid UTF-8: {exc}") from None
    if not text.strip():
        raise ValueError(f"instructions_file has no non-whitespace content: {instructions_file.name!r}")
    return instructions_file


def validate_claude_subagents_dir(subagents_dir: Path) -> list[Path]:
    """Validate a governed Claude Code subagents directory fail-closed before upload into $CLAUDE_CONFIG_DIR/agents/.

    Every entry must be a plain UTF-8 regular `.md` file (<= 64 KiB, no symlinks/subdirectories) with valid plain YAML
    frontmatter (`cap_harbor.plain_yaml.problems`) containing ONLY keys from {name, description, tools, disallowedTools}.
    Explicitly refuses `model`, `hooks`, `permissionMode`, `permissions`, `mcpServers`, `skills`, and unknown keys.
    """
    import yaml
    from cap_harbor import plain_yaml

    if not subagents_dir.is_dir():
        raise ValueError(f"subagents_dir does not exist or is not a directory: {subagents_dir}")
    entries = sorted(subagents_dir.iterdir(), key=lambda p: p.name)
    if not entries:
        raise ValueError(f"subagents_dir is empty: {subagents_dir}")
    validated: list[Path] = []
    for p in entries:
        if p.is_symlink() or not p.is_file():
            raise ValueError(f"subagents_dir refuses non-regular file or symlink: {p.name!r}")
        if not _SUBAGENT_FILENAME_RE.fullmatch(p.name):
            raise ValueError(
                f"subagents_dir refuses {p.name!r}: expected lowercase slug .md matching {_SUBAGENT_FILENAME_RE.pattern}"
            )
        raw_bytes = p.read_bytes()
        if len(raw_bytes) > SUBAGENT_MAX_BYTES:
            raise ValueError(f"subagents_dir file {p.name!r} exceeds {SUBAGENT_MAX_BYTES} bytes ({len(raw_bytes)})")
        if b"\x00" in raw_bytes:
            raise ValueError(f"subagents_dir file {p.name!r} contains NUL byte")
        try:
            text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError(f"subagents_dir file {p.name!r} is not valid UTF-8: {exc}") from None
        lines = text.splitlines()
        if not lines or lines[0].strip() != "---":
            raise ValueError(f"subagents_dir file {p.name!r} must begin with YAML frontmatter '---'")
        end_idx = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), None)
        if end_idx is None:
            raise ValueError(f"subagents_dir file {p.name!r} is missing closing frontmatter '---'")
        fm_text = "\n".join(lines[1:end_idx])
        if probs := plain_yaml.problems(fm_text):
            raise ValueError(f"subagents_dir file {p.name!r} frontmatter failed plain YAML check: {'; '.join(probs)}")
        try:
            fm = yaml.safe_load(fm_text)
        except yaml.YAMLError as exc:
            raise ValueError(f"subagents_dir file {p.name!r} frontmatter YAML invalid: {exc}") from None
        if not isinstance(fm, dict) or not fm:
            raise ValueError(f"subagents_dir file {p.name!r} frontmatter must be a non-empty mapping")
        disallowed = sorted(set(fm.keys()) - SUBAGENT_ALLOWED_FRONTMATTER_KEYS)
        if disallowed:
            raise ValueError(
                f"subagents_dir file {p.name!r} refuses disallowed frontmatter key(s): {', '.join(disallowed)} "
                f"(allowed: {', '.join(sorted(SUBAGENT_ALLOWED_FRONTMATTER_KEYS))})"
            )
        for req_key in ("name", "description"):
            val = fm.get(req_key)
            if not isinstance(val, str) or not val.strip():
                raise ValueError(f"subagents_dir file {p.name!r} frontmatter requires non-empty string {req_key!r}")
        validated.append(p)
    return validated


_CLAUDE_EXTRA_DROPIN_NAME = re.compile(r"^5[6-9]-[A-Za-z0-9._-]+\.json$")
# Reserved kit-owned drop-in filenames in 56-59 that extra BYO/suite drop-ins must never overwrite (e.g. P3-0 attribution).
_RESERVED_CLAUDE_DROPIN_NAMES = frozenset({"56-trial-attribution.json"})


def validate_claude_dropins_dir(dropins_dir: Path) -> list[Path]:
    """Validate an extra Claude Code drop-ins directory installed by the kit before a trial starts.

    Every entry must be a regular file (no symlinks/subdirectories), named strictly `5[6-9]-*.json`
    (excluding reserved kit filenames such as `56-trial-attribution.json`, so nothing can sort after
    `60-cap-standard.json` and override the standard policy tier, nor clobber kit-owned drop-ins),
    and parse as one UTF-8 JSON object without BOM or NaN/Infinity.
    """
    if not dropins_dir.is_dir():
        raise ValueError(f"claude_dropins_dir does not exist or is not a directory: {dropins_dir}")
    entries = sorted(dropins_dir.iterdir(), key=lambda p: p.name)
    if not entries:
        raise ValueError(f"claude_dropins_dir is empty: {dropins_dir}")
    validated: list[Path] = []
    for p in entries:
        if p.is_symlink() or not p.is_file():
            raise ValueError(f"claude_dropins_dir refuses non-regular file or symlink: {p.name!r}")
        if p.name in _RESERVED_CLAUDE_DROPIN_NAMES:
            raise ValueError(
                f"claude_dropins_dir refuses reserved kit drop-in filename {p.name!r} "
                "(choose another 5[6-9]-*.json filename)"
            )
        if not _CLAUDE_EXTRA_DROPIN_NAME.fullmatch(p.name):
            raise ValueError(
                f"claude_dropins_dir refuses {p.name!r}: files must match 5[6-9]-*.json so nothing overrides 60-cap-standard.json"
            )
        raw_bytes = p.read_bytes()
        if raw_bytes.startswith(b"\xef\xbb\xbf"):
            raise ValueError(f"claude_dropins_dir refuses UTF-8 BOM in {p.name!r}")
        try:
            text = raw_bytes.decode("utf-8")
            doc = json.loads(text, parse_constant=lambda c: (_ for _ in ()).throw(ValueError(f"invalid JSON constant {c}")))
        except (UnicodeDecodeError, ValueError) as exc:
            raise ValueError(f"claude_dropins_dir file {p.name!r} is not valid JSON: {exc}") from None
        if not isinstance(doc, dict):
            raise ValueError(f"claude_dropins_dir file {p.name!r} must be a single JSON object")
        validated.append(p)
    return validated


def _replay_plan(environment_dir: Path):
    # Harbor rejects comments before FROM. COPY steps still read the original context.
    with tempfile.TemporaryDirectory(prefix="harbor-dbx-") as tmp:
        context = Path(tmp) / "env"
        shutil.copytree(environment_dir, context)
        dockerfile = context / "Dockerfile"
        lines = dockerfile.read_text().splitlines()
        dockerfile.write_text("\n".join(line for line in lines if not line.lstrip().startswith("#")) + "\n")
        return plan_from_dockerfile(dockerfile)


_ROOT_RUNNER = "sudo -n -H env -u SUDO_USER -u SUDO_UID -u SUDO_GID -u SUDO_COMMAND bash"


def image_environment(from_image):
    return f"[ -r {_IMAGE_ENV_FILE} ] && . {_IMAGE_ENV_FILE}\n" if from_image else ""


def sdk_check_command(package: str, mode: str) -> str:
    """Use exactly the same PATH and distribution metadata test before and during measurement."""
    from cap_harbor import native_probe

    arms.validate_package(package)
    if mode not in ("present", "absent"):
        raise ValueError("Invalid package check")
    probe = shlex.quote(Path(native_probe.__file__).read_text())
    return (
        'found=0\nfor py in python3 python; do\n'
        '  command -v "$py" >/dev/null || continue\n'
        f'  "$py" -E -c {probe} {mode} {shlex.quote(package)} || exit 1\n'
        '  found=1\ndone\ntest "$found" = 1'
    )


def native_replay_plan(environment_dir: Path, config):
    """The sealed task supplies the starter setup. Neither arm may substitute its own task."""
    if (config.docker_image or config.mcp_servers or config.env or config.skills_dir or config.healthcheck
            or any(task_mcp_replay_metadata(environment_dir)) or environment_dir.name != "environment"
            or not (environment_dir / "Dockerfile").is_file() or (environment_dir / "docker-compose.yaml").exists()
            or environment_dir.is_symlink() or any(p.is_symlink() for p in environment_dir.rglob("*"))):
        raise ValueError("native studies require a default local task without image, MCP or environment overrides")
    plan = _replay_plan(environment_dir)
    if ((plan.base_image or "").lower() not in _DEFAULT_SANDBOX_IMAGES or plan.env or plan.entrypoint or plan.user
            or any(isinstance(s, CopyStep) and s.is_add for s in plan.steps)):
        raise ValueError("native studies replay only Ubuntu 24.04 starter setup")
    return plan


class DatabricksSandboxOptions(EnvironmentOptions):
    """The provider's kwargs (Harbor's --ek). Harbor checks a job's kwargs against them before any trial, so a misspelt name fails the job
    instead of being ignored."""

    profile: str | None = None
    inactivity_timeout_min: int = Field(default=IDLE_MINUTES, ge=1)
    keep_sandbox: bool = False
    image_schema: str | None = None
    image_tag_suffix: str = "-sandbox"
    # Colon-separated directories of Claude Code managed-settings drop-ins (the kit's policy tiers).
    claude_settings_dirs: str | None = None
    # Optional governed directory of Claude Code subagent .md files mounted 0444 root:root under $CLAUDE_CONFIG_DIR/agents/.
    claude_subagents_dir: str | None = None
    # Optional governed lead instructions .md file mounted 0444 root:root at $CLAUDE_CONFIG_DIR/CLAUDE.md.
    claude_instructions_file: str | None = None
    # Optional governed directory of extra Claude Code drop-ins (strictly 5[6-9]-*.json JSON objects; never overrides 60-cap-standard.json).
    claude_dropins_dir: str | None = None
    # Codex trial files installed root-owned under /etc/codex/ (harbor_job.py).
    codex_config: str | None = None
    codex_managed_config: str | None = None
    codex_requirements: str | None = None
    codex_model_catalog: str | None = None
    # The trial's gateway MCP services as [{"name", "url"}] or stdio replay entries (harbor_job.py), installed as Claude Code's
    # managed MCP config (and recorded in harbor_trials.mcp_servers for both Claude Code and Codex).
    mcp_servers: list[dict[str, Any]] = []
    # Optional governed cassettes volume root (/Volumes/<catalog>/cap_evals/mcp_cassettes) for offline MCP replay tasks.
    mcp_cassettes_dir: str | None = None
    # Per-trial AI Gateway request_tags attribution (P3-0): arm run_id + arm name.
    trial_run_id: str | None = None
    trial_arm: str | None = None
    runtime_image: str = ""
    sdk_package: str = ""
    absent_sdk_package: str = ""
    mcp_tools: str = ""
    ontology_control: bool = False
    reader_pair: str = ""

    @model_validator(mode="after")
    def validate_native(self):
        choices = [bool(self.runtime_image or self.sdk_package), bool(self.absent_sdk_package),
                   bool(self.mcp_tools), self.ontology_control]
        if self.reader_pair:
            if (not arms.READER_PAIR_RE.fullmatch(self.reader_pair) or not self.mcp_tools or self.keep_sandbox
                    or self.trial_arm not in (arms.CURRENT, arms.MODELED_DATA) or not self.trial_run_id):
                raise ValueError("invalid paired reader Sandbox")
            # The control gets the same live service and discovery probe as modeled-data.
            if not pinned_reader_service(self.mcp_servers):
                raise ValueError("invalid paired reader service")
        if not any(choices):
            return self
        control = bool(self.absent_sdk_package or self.ontology_control)
        if (sum(choices) != 1 or not self.trial_arm or (not self.reader_pair and control != (self.trial_arm == arms.CURRENT))
                or self.profile or self.claude_subagents_dir or self.claude_dropins_dir or self.claude_instructions_file
                or bool(self.claude_settings_dirs) == bool(self.codex_managed_config)
                or (self.codex_managed_config and not self.codex_requirements)):
            raise ValueError("invalid native Sandbox arm or policy")
        if self.runtime_image or self.sdk_package:
            if arms.image_schema(self.runtime_image) != self.image_schema:
                raise ValueError("runtime_image is outside image_schema")
            arms.validate_package(self.sdk_package)
        if self.absent_sdk_package:
            arms.validate_package(self.absent_sdk_package)
        if self.mcp_tools:
            if self.mcp_tools != arms.ONTOLOGY_TOOLS or len(self.mcp_servers) != 1:
                raise ValueError("invalid ontology scope")
        elif self.mcp_servers:
            raise ValueError("unexpected MCP servers")
        return self


class DatabricksSandboxEnvironment(BaseEnvironment):
    options_model = DatabricksSandboxOptions
    options: DatabricksSandboxOptions
    _codex_config: Path | None = None
    _codex_managed_config: Path | None = None
    _codex_requirements: Path | None = None
    _codex_model_catalog: Path | None = None
    _claude_subagents: list[Path] = []
    _claude_dropins: list[Path] = []

    _trial_run_id: str | None = None
    _trial_arm: str | None = None
    _native: DatabricksSandboxOptions | None = None
    _reader_dir: Path | None = None
    _restricted: bool = False
    _studio_source: str | None = None
    _reader_tool = None  # Only for a controlled reader's agent Sandbox.

    def __init__(
        self,
        environment_dir: Path,
        environment_name: str,
        session_id: str,
        trial_paths,
        task_env_config,
        *args,
        profile: str | None = None,
        inactivity_timeout_min: int = IDLE_MINUTES,
        keep_sandbox: bool = False,
        image_schema: str | None = None,
        image_tag_suffix: str = "-sandbox",
        claude_settings_dirs: str | None = None,
        claude_subagents_dir: str | None = None,
        claude_instructions_file: str | None = None,
        claude_dropins_dir: str | None = None,
        codex_config: str | None = None,
        codex_managed_config: str | None = None,
        codex_requirements: str | None = None,
        codex_model_catalog: str | None = None,
        mcp_servers: list[dict[str, Any]] | None = None,
        mcp_cassettes_dir: str | None = None,
        trial_run_id: str | None = None,
        trial_arm: str | None = None,
        runtime_image: str = "",
        sdk_package: str = "",
        absent_sdk_package: str = "",
        mcp_tools: str = "",
        ontology_control: bool = False,
        reader_pair: str = "",
        **kwargs,
    ):
        # Set before BaseEnvironment's __init__, which then keeps it: the job's kwargs were checked against the model already.
        self.options = o = self.parse_options({
            "profile": profile, "inactivity_timeout_min": inactivity_timeout_min, "keep_sandbox": keep_sandbox, "image_schema": image_schema,
            "image_tag_suffix": image_tag_suffix, "claude_settings_dirs": claude_settings_dirs,
            "claude_subagents_dir": claude_subagents_dir,
            "claude_instructions_file": claude_instructions_file,
            "claude_dropins_dir": claude_dropins_dir,
            "codex_config": codex_config,
            "codex_managed_config": codex_managed_config, "codex_requirements": codex_requirements,
            "codex_model_catalog": codex_model_catalog, "mcp_servers": mcp_servers or [],
            "mcp_cassettes_dir": mcp_cassettes_dir, "trial_run_id": trial_run_id, "trial_arm": trial_arm,
            "runtime_image": runtime_image, "sdk_package": sdk_package, "absent_sdk_package": absent_sdk_package,
            "mcp_tools": mcp_tools, "ontology_control": ontology_control, "reader_pair": reader_pair,
        })
        if o.runtime_image or o.absent_sdk_package or o.mcp_tools or o.ontology_control:
            if not os.environ.get("CAP_TRIAL_CLIENT_ID"):
                raise ValueError("native trials require the Job's trial identity")
            self._native = o
        if o.reader_pair:
            self._reader_dir = _reader_lease_dir()
        elif READER_LEASE_DIR in os.environ:
            raise ValueError("Missing paired reader settings")
        self._restricted, self._studio_source = _reader_scope(self._reader_dir)
        if self._restricted:
            try:
                self._client = private_sdk_call(trial_client, o.profile, reader=True, restricted=True)
            except Exception:
                raise ValueError("Restricted reader client unavailable") from None
        else:
            self._client = trial_client(o.profile, reader=True) if o.reader_pair else trial_client(o.profile)
        self._mcp_servers = list(o.mcp_servers)
        self._mcp_cassettes_dir = Path(o.mcp_cassettes_dir) if o.mcp_cassettes_dir else None
        self._trial_run_id = o.trial_run_id
        self._trial_arm = o.trial_arm
        self._mcp_replay_active = False
        self._image_schema = o.image_schema
        self._image_tag_suffix = o.image_tag_suffix
        self._claude_settings = [f for d in (o.claude_settings_dirs or "").split(":") if d for f in sorted(Path(d).glob("*.json"))]
        self._claude_subagents = validate_claude_subagents_dir(Path(o.claude_subagents_dir)) if o.claude_subagents_dir else []
        self._claude_instructions_file = (
            validate_claude_instructions_file(Path(o.claude_instructions_file)) if o.claude_instructions_file else None
        )
        self._claude_dropins = validate_claude_dropins_dir(Path(o.claude_dropins_dir)) if o.claude_dropins_dir else []
        self._codex_config = Path(o.codex_config) if o.codex_config else None
        self._codex_managed_config = Path(o.codex_managed_config) if o.codex_managed_config else None
        self._codex_requirements = Path(o.codex_requirements) if o.codex_requirements else None
        self._codex_model_catalog = Path(o.codex_model_catalog) if o.codex_model_catalog else None
        self._from_image = False
        self._inactivity_timeout_min = o.inactivity_timeout_min
        self._keep_sandbox = o.keep_sandbox
        self._sandbox_name: str | None = None
        self._lease: TrialSandbox | None = None
        self._image_env: dict[str, str] = {}
        self._workdir: str | None = None
        super().__init__(
            environment_dir=environment_dir,
            environment_name=environment_name,
            session_id=session_id,
            trial_paths=trial_paths,
            task_env_config=task_env_config,
            *args,
            **kwargs,
        )

    @staticmethod
    @override
    def type() -> EnvironmentType:
        # Harbor's enum has no Databricks entry; SNOWFLAKE is the other
        # replay-based, non-container provider and is only used in messages.
        return EnvironmentType.SNOWFLAKE

    @property
    @override
    def capabilities(self) -> EnvironmentCapabilities:
        return EnvironmentCapabilities()

    @override
    def _validate_definition(self) -> None:
        if not (self.environment_dir / "Dockerfile").exists() and not (self._image_schema and self.task_env_config.docker_image):
            raise ValueError("The task needs environment/Dockerfile to replay, or a docker_image with image_schema set.")

    def _map_image_uri(self, image: str) -> str:
        """Map ``owner/name:tag`` to its Artifact Registry copy ``<schema>.owner-name:tag<suffix>``."""
        repo, _, tag = image.rpartition(":") if ":" in image.rsplit("/", 1)[-1] else (image, ":", "latest")
        artifact = re.sub(r"[^a-z0-9-]+", "-", repo.lower()).strip("-")
        return f"{self._image_schema}.{artifact}:{tag}{self._image_tag_suffix}"

    def _image_uri(self, force_build: bool) -> str | None:
        """Map docker_image ``owner/name:tag`` to its Artifact Registry copy ``<schema>.owner-name:tag<suffix>``."""
        image = self.task_env_config.docker_image
        if not self._image_schema or not should_use_prebuilt_docker_image(self.environment_dir, docker_image=image, force_build=force_build):
            return None
        return self._map_image_uri(image)

    def _base_image_uri(self, plan, force_build: bool) -> str | None:
        """Map a Dockerfile's ``FROM owner/name:tag`` (not ``ubuntu:24.04``) to its ``-sandbox`` base copy when ``image_schema`` is set."""
        base = (plan.base_image or "").strip()
        if not self._image_schema or force_build or not base or base.lower() in _DEFAULT_SANDBOX_IMAGES:
            return None
        if "/" not in base or "@" in base:
            return None
        return self._map_image_uri(base)

    # ---- lifecycle -------------------------------------------------------------

    async def _sdk_call(self, call, *args, **kwargs):
        if self._restricted:
            return await asyncio.to_thread(private_sdk_call, call, *args, **kwargs)
        return await asyncio.to_thread(call, *args, **kwargs)

    @override
    async def start(self, force_build: bool) -> None:
        if getattr(self, "_lease", None) is not None:
            raise SandboxBuildFailedError("A previous trial Sandbox has not been released")
        boot_uri = None
        try:
            native = self._native
            if self._reader_dir is not None and _reader_scope(self._reader_dir) != (self._restricted, self._studio_source):
                raise SandboxBuildFailedError("Studio reader scope changed")
            if native:
                # Studio suites force a fresh build. Both modes replay the
                # starter from scratch. The SDK image is only a base for that
                # replay, never a prebuilt task or a verifier image.
                # Harbor v0.26.0 trial.py uses the same kwargs for both environments.
                # Only the agent has /logs/agent. A verifier session id may be truncated.
                agent = self.session_id == f"{self._trial_name()}__env"
                targets = self._mount_targets()
                if agent != ("/logs/agent" in targets) or "/logs/verifier" not in targets:
                    raise SandboxBuildFailedError("unrecognized native study environment role")
                plan = native_replay_plan(self.environment_dir, self.task_env_config)
                image_uri = None
                base_uri = (native.runtime_image or None) if agent else None
            else:
                image_uri = self._image_uri(force_build)
                plan = None if image_uri else self._plan()
                base_uri = None if image_uri else self._base_image_uri(plan, force_build)
            boot_uri = image_uri or base_uri
            self._from_image = boot_uri is not None
            spec = sb.SandboxSpec(
                compute=sb.ComputeSpec(inactivity_timeout=Duration(seconds=self._inactivity_timeout_min * 60)),
                environment=sb.EnvironmentSpec(image_uri=boot_uri) if boot_uri else None,
            )
            if self._restricted:
                controlled = agent and "controlled_query" in json.loads(self._studio_source)
                spec = restricted_spec(spec, verifier=not agent, controlled=controlled)
            # Both the verifier and agent create fresh Sandboxes here.
            self._lease = TrialSandbox(self._client.sandbox, reader_dir=self._reader_dir)
            lease = self._lease
            await self._sdk_call(lease.create, spec)
            running = await self._wait_running(lease)
            if self._restricted:
                await asyncio.to_thread(require_identity, self._client, lease, verifier=not agent, controlled=controlled)
                if self._lease is not lease:
                    raise SandboxBuildFailedError("Reader Sandbox no longer active")
            if native:
                environment = getattr(running.spec, "environment", None)
                if (getattr(environment, "image_uri", None) or None) != boot_uri:
                    raise SandboxBuildFailedError("running Sandbox image digest could not be verified")
            # Harbor may attempt log recovery before stop on cancellation.
            # Do not expose a command target until identity and image are verified.
            self._sandbox_name = lease.name
            await self._raw(f"mkdir -p {_SCRATCH}")
            if image_uri:
                self.logger.info(f"Started {self._sandbox_name} from {image_uri}")
                # Commands start in the image's WORKDIR, so keep it for scripts that cd elsewhere.
                _, pwd, _ = await self._raw("pwd")
                self._workdir = pwd.strip() if pwd.strip() not in ("", "/") else None
            else:
                base_workdir = None
                if base_uri and not native:
                    self.logger.info(f"Started {self._sandbox_name} from base {base_uri}; replaying Dockerfile")
                    _, pwd, _ = await self._raw("pwd")
                    base_workdir = pwd.strip() if pwd.strip() not in ("", "/") else None
                elif (plan.base_image or "").strip().lower() not in _DEFAULT_SANDBOX_IMAGES:
                    self.logger.warning(f"Replaying a {plan.base_image} Dockerfile onto the sandbox's {_SANDBOX_IMAGE}; results may differ")
                await self._replay(plan)
                if native and not self._workdir:
                    self._workdir = "/"
                if self._workdir is None and base_workdir:
                    self._workdir = base_workdir
            if workdir := (self.task_env_config.workdir or self._workdir):
                await self.exec(f"mkdir -p {shlex.quote(workdir)}", user="root")
            await self.ensure_dirs(self._mount_targets(writable_only=True))
            await self._upload_environment_dir_after_start()
            if native and not agent:
                return
            if self._restricted and controlled:
                await self._install_query_tool()
            elif source := self._studio_source:
                check, _, _ = await self._raw(
                    "python3 -c 'from databricks.sdk import WorkspaceClient' >/dev/null 2>&1"
                    f" && (umask 077; set -C; printf '%s\\n' {shlex.quote(source)} > /tmp/studio-source.json)"
                )
                if check != 0:
                    raise SandboxBuildFailedError("Studio reader SQL runtime unavailable")
            if not native:
                await self._install_mcp_replay()
            await self._install_claude_settings()
            await self._install_claude_subagents()
            await self._install_claude_instructions()
            await self._install_managed_mcp()
            await self._install_codex_settings()
            if native:
                await self._verify_native(native)
        except asyncio.CancelledError:
            # Paired access is temporary even if startup was interrupted. Other
            # runs retain Harbor's normal finalizer and --no-delete behavior.
            if self._reader_dir is not None:
                await asyncio.shield(self.stop(delete=True))
            raise
        except Exception as exc:
            await asyncio.shield(self.stop(delete=True))
            if isinstance(exc, SandboxBuildFailedError):
                raise
            # Harbor classifies a failure by its exception class name. Anything that keeps the sandbox from getting ready is
            # the sandbox's failure (excluded and re-run), not an unlisted type Harbor grades as the agent's; a 504 from create_sandbox was
            # recorded as DeadlineExceeded.
            img = f" (image {boot_uri})" if boot_uri else ""
            raise SandboxBuildFailedError(f"Sandbox{img} did not get ready: {type(exc).__name__}") from None

    async def _install_query_tool(self) -> None:
        """Swap the reviewed starter helper for the controlled client. Its queries run in this process, never in the Sandbox."""
        from cap_harbor import reader_tool

        source = json.loads(self._studio_source)
        scope = reader_tool.load_binding(self._reader_dir, source, self._client.config.client_id)
        if not self._workdir:
            raise SandboxBuildFailedError("Controlled query needs the task's working directory")
        self._query_client = f"{self._workdir}/query.py"
        target = shlex.quote(self._query_client)
        info = json.dumps({"catalog": source["catalog"], "tables": list(scope[0]), "warehouse": source["warehouse"]}, sort_keys=True)
        # A different starter helper has its own behavior. Never replace one that was not reviewed.
        before = await self.exec(f"test ! -L {target} && sha256sum < {target}", user="root", timeout_sec=20)
        if before.return_code != 0 or before.stdout.split()[:1] != [reader_tool.ORIGINAL]:
            raise SandboxBuildFailedError("The task's query helper is not the reviewed starter")
        await self.upload_file(reader_tool.CLIENT, self._query_client)
        folder = shlex.quote(reader_tool.DIRECTORY)
        ready = await self.exec(f"chmod 0755 {target} && sha256sum < {target}", user="root", timeout_sec=20)
        code, _, _ = await self._raw(
            f"(umask 077; mkdir {folder}; set -C; printf '%s\\n' \"$STUDIO_INFO\" > /tmp/studio-source.json)", envs={"STUDIO_INFO": info})
        if code != 0 or ready.return_code != 0 or ready.stdout.split()[:1] != [reader_tool.DIGEST]:
            raise SandboxBuildFailedError("Controlled query tool could not be installed")
        self._reader_tool = reader_tool.ReaderTool(self._client, scope, source)

    async def _verify_native(self, native: DatabricksSandboxOptions) -> None:
        """Record only validated observations on the driver outside agent-writable artifacts."""
        from cap_harbor import native_probe

        evidence = {"arm": self._trial_arm, "trial": self._trial_name()}
        if package := native.sdk_package or native.absent_sdk_package:
            # exec uses _wrap, including the image's own PATH (often a venv). Avoid
            # login shells, hard-coded system Python, and imports from the starter repo.
            mode = "present" if native.sdk_package else "absent"
            script = sdk_check_command(package, mode)
            result = await self.exec(script, cwd="/", timeout_sec=30)
            if (result.return_code != 0 or result.stderr
                    or result.stdout not in ("verified\n", "verified\nverified\n")):
                raise SandboxBuildFailedError(f"SDK metadata could not be verified ({mode})")
            evidence.update(runtime_image=native.runtime_image or "default", sdk_package=package, sdk_status=mode)
        elif native.mcp_tools:
            probe = shlex.quote(Path(native_probe.__file__).read_text())
            host = self._client.config.host.rstrip("/")
            path = f"/ai-gateway/mcp-services/{arms.ONTOLOGY_SERVER}"
            if (not re.fullmatch(r"https://[A-Za-z0-9.-]+", host)
                    or self._mcp_servers != [{"name": arms.ONTOLOGY_SERVER.replace(".", "-"), "url": host + path}]):
                raise SandboxBuildFailedError("ontology endpoint does not match the trial workspace")
            # Only the existing Sandbox identity crosses this pipe, entirely inside
            # the Sandbox. No auth value in argv, environment, files, or probe output.
            args = shlex.join([host.removeprefix("https://"), path, native.mcp_tools])
            script = f"set -o pipefail\n{SANDBOX_TOKEN_COMMAND} | /usr/bin/python3 -I -S -c {probe} ontology {args}"
            result = await self.exec(script, cwd="/", timeout_sec=35)
            if result.return_code != 0 or result.stderr or result.stdout != "verified\n":
                raise SandboxBuildFailedError("required ontology tools could not be verified by tools/list")
            evidence.update(mcp_servers=[arms.ONTOLOGY_SERVER], mcp_tools=native.mcp_tools, tools_list_verified=True)
        else:
            evidence.update(mcp_servers=[])
        receipt = self.trial_paths.trial_dir / "runtime-evidence.json"
        receipt.write_text(json.dumps(evidence, sort_keys=True) + "\n")

    async def _install_mcp_replay(self) -> None:
        """If the task's task.toml names `mcp_cassette_sha256`, verify and upload the cassette + stdlib replay server."""
        sha, replay_servers = task_mcp_replay_metadata(self.environment_dir)
        if not sha:
            return
        if self._mcp_cassettes_dir is None:
            raise SandboxBuildFailedError("cassette_expired: task requires MCP replay cassette but mcp_cassettes_dir is not configured")
        from cap_harbor import mcp_extract, mcp_replay

        doc, status = mcp_extract.load_cassette_for_task(self._mcp_cassettes_dir, sha)
        if doc is None or status != "ok":
            raise SandboxBuildFailedError(f"cassette_expired: MCP cassette {sha[:12]} is missing or expired")
        raw_servers = replay_servers or [str(s) for s in (doc.get("servers") or []) if isinstance(s, str) and s.strip()]
        servers = sorted({mcp_replay.normalize_mcp_server_name(s) for s in raw_servers if s and s.strip()})
        if not servers:
            raise SandboxBuildFailedError(f"MCP cassette {sha[:12]} declares no replay servers")

        # Precheck /usr/bin/python3 inside the task container (base ubuntu:24.04 has none, and an absolute
        # path prevents PATH hijacking by an agent under test).
        py_check = await self.exec("test -x /usr/bin/python3", user="root")
        if py_check.return_code != 0:
            raise SandboxBuildFailedError(
                "MCP replay requires /usr/bin/python3 inside the task container, but '/usr/bin/python3' is not executable"
            )

        replay_script_src = Path(mcp_replay.__file__)
        cassette_src = self._mcp_cassettes_dir / f"{sha}.json"
        remote_script = f"{_MCP_REPLAY_DIR}/mcp_replay.py"
        remote_cassette = f"{_MCP_REPLAY_DIR}/mcp_cassette.json"
        await self.upload_file(replay_script_src, remote_script)
        await self.upload_file(cassette_src, remote_cassette)
        # Keep replay artifacts in root-owned 0755 /etc/cap-mcp-replay (NOT agent-writable /tmp/.harbor),
        # and pre-create the replay log so zero-call runs produce a valid empty file while deletion fails closed.
        result = await self.exec(
            f"chown -R root:root {shlex.quote(_MCP_REPLAY_DIR)} "
            f"&& chmod 0755 {shlex.quote(_MCP_REPLAY_DIR)} "
            f"&& chmod 0644 {shlex.quote(remote_script)} {shlex.quote(remote_cassette)} "
            f"&& : > {shlex.quote(mcp_replay.DEFAULT_LOG_PATH)} "
            f"&& chmod 0666 {shlex.quote(mcp_replay.DEFAULT_LOG_PATH)}",
            user="root",
        )
        if result.return_code != 0:
            raise RuntimeError(f"Failed to install MCP replay cassette: {result.stderr or result.stdout}")

        self._mcp_servers = merge_replay_mcp_servers(
            self._mcp_servers,
            servers,
            replay_script_remote=remote_script,
            cassette_remote=remote_cassette,
        )
        self._mcp_replay_active = True
        self._mcp_replay_meta = {
            "replay_active": True,
            "cassette_sha256": sha,
            "source": str(doc.get("source") or "none"),
            "servers": servers,
            "log_present": False,
        }
        verifier_dir = getattr(self.trial_paths, "verifier_dir", None)
        if verifier_dir is not None:
            Path(verifier_dir).mkdir(parents=True, exist_ok=True)
            (Path(verifier_dir) / "mcp-replay-meta.json").write_text(
                json.dumps(self._mcp_replay_meta, indent=2, sort_keys=True) + "\n",
                encoding="utf-8",
            )
        self.logger.info(f"Installed MCP replay cassette {sha[:12]} for servers: {', '.join(servers)}")

    def _trial_name(self) -> str:
        """Exact Harbor trial_name matching harbor_trials.trial_name (Harbor sets session_id = '<trial_name>__env')."""
        trial_dir = getattr(self.trial_paths, "trial_dir", None)
        if trial_dir is not None and getattr(trial_dir, "name", ""):
            return str(trial_dir.name)
        return self.session_id.removesuffix("__env")

    def _base_anthropic_custom_headers(self) -> str | None:
        """Read ANTHROPIC_CUSTOM_HEADERS from drop-ins sorting before 56-trial-attribution.json (e.g. 50-cap-gateway.json)."""
        base: str | None = None
        for f in sorted(self._claude_settings, key=lambda p: p.name):
            if f.name >= "56-trial-attribution.json":
                continue
            try:
                doc = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            hdr = (doc.get("env") or {}).get("ANTHROPIC_CUSTOM_HEADERS") if isinstance(doc, dict) else None
            if isinstance(hdr, str) and hdr.strip():
                base = hdr.strip()
        return base

    async def _install_claude_settings(self) -> None:
        """Install the kit's drop-ins as on a client machine, so trials run under the policy users get.

        They sit next to the managed-settings.json the platform writes on default-image sandboxes, which they extend.
        When trial_run_id is set (P3-0), also writes a per-trial root-owned 56-trial-attribution.json preserving
        50-cap-gateway.json's ANTHROPIC_CUSTOM_HEADERS and attaching Databricks-Ai-Gateway-Request-Tags."""
        extra_dropins = getattr(self, "_claude_dropins", []) or []
        if not self._claude_settings and not extra_dropins:
            return
        for f in self._claude_settings:
            await self.upload_file(f, f"{_CLAUDE_DROPIN_DIR}/{f.name}")
        if getattr(self, "_trial_run_id", None):
            from cap_harbor.results import build_trial_attribution_header

            header_val = build_trial_attribution_header(
                self._base_anthropic_custom_headers(),
                trial_name=self._trial_name(),
                run_id=self._trial_run_id,
                arm=getattr(self, "_trial_arm", None),
            )
            with tempfile.TemporaryDirectory(prefix="harbor-attr-") as tmp:
                attr_file = Path(tmp) / "56-trial-attribution.json"
                attr_file.write_text(
                    json.dumps({"env": {"ANTHROPIC_CUSTOM_HEADERS": header_val}}, indent=2) + "\n",
                    encoding="utf-8",
                )
                await self.upload_file(attr_file, f"{_CLAUDE_DROPIN_DIR}/56-trial-attribution.json")
        for f in extra_dropins:
            await self.upload_file(f, f"{_CLAUDE_DROPIN_DIR}/{f.name}")
        d = shlex.quote(_CLAUDE_DROPIN_DIR)
        result = await self.exec(f"chown -R root:root {d} && chmod 0755 {d} && chmod 0644 {d}/*.json && ls -l {d}", user="root")
        if result.return_code != 0:
            raise RuntimeError(f"Failed to install Claude Code drop-ins: {result.stderr or result.stdout}")
        self.logger.info(f"Installed Claude Code drop-ins: {result.stdout.strip()}")

    async def _install_claude_subagents(self) -> None:
        """Install validated Claude Code subagent .md files read-only (0444 root:root) under $CLAUDE_CONFIG_DIR/agents/.

        Harbor sets CLAUDE_CONFIG_DIR=/logs/agent/sessions and collects it at trial end, so the installed .md files
        are preserved as part of the collected trial artifacts under <trial>/agent/sessions/agents/*.md.
        """
        subagents = getattr(self, "_claude_subagents", []) or []
        if not subagents:
            return
        d = shlex.quote(_CLAUDE_SUBAGENTS_DIR)
        mkdir_res = await self.exec(f"mkdir -p {d}", user="root")
        if mkdir_res.return_code != 0:
            raise RuntimeError(f"Failed to create Claude subagents dir: {mkdir_res.stderr or mkdir_res.stdout}")
        for f in subagents:
            await self.upload_file(f, f"{_CLAUDE_SUBAGENTS_DIR}/{f.name}")
        result = await self.exec(
            f"chown -R root:root {d} && chmod 0755 {d} && chmod 0444 {d}/*.md && ls -l {d}",
            user="root",
        )
        if result.return_code != 0:
            raise RuntimeError(f"Failed to install Claude subagents: {result.stderr or result.stdout}")
        self.logger.info(f"Installed Claude Code subagents: {result.stdout.strip()}")

    async def _install_claude_instructions(self) -> None:
        """Install an optional validated lead CLAUDE.md read-only (0444 root:root) at $CLAUDE_CONFIG_DIR/CLAUDE.md."""
        instructions = getattr(self, "_claude_instructions_file", None)
        if instructions is None:
            return
        parent_q = shlex.quote(str(Path(_CLAUDE_INSTRUCTIONS_FILE).parent))
        dest_q = shlex.quote(_CLAUDE_INSTRUCTIONS_FILE)
        mkdir_res = await self.exec(f"mkdir -p {parent_q}", user="root")
        if mkdir_res.return_code != 0:
            raise RuntimeError(f"Failed to create Claude instructions dir: {mkdir_res.stderr or mkdir_res.stdout}")
        await self.upload_file(instructions, _CLAUDE_INSTRUCTIONS_FILE)
        result = await self.exec(
            f"chown root:root {dest_q} && chmod 0444 {dest_q} && ls -l {dest_q}",
            user="root",
        )
        if result.return_code != 0:
            raise RuntimeError(f"Failed to install Claude Code instructions file: {result.stderr or result.stdout}")
        self.logger.info(f"Installed Claude Code instructions file: {result.stdout.strip()}")

    async def _install_managed_mcp(self) -> None:
        if (not self._mcp_servers and not self._native) or self._codex_managed_config is not None:
            return
        with tempfile.TemporaryDirectory(prefix="harbor-dbx-") as tmp:
            f = Path(tmp) / "managed-mcp.json"
            f.write_text(json.dumps(managed_mcp(self._mcp_servers), indent=2))
            await self.upload_file(f, _CLAUDE_MANAGED_MCP)
        m = shlex.quote(_CLAUDE_MANAGED_MCP)
        result = await self.exec(f"chown root:root {m} && chmod 0644 {m}", user="root")
        if result.return_code != 0:
            raise RuntimeError(f"Failed to install Claude Code's managed MCP config: {result.stderr or result.stdout}")
        self.logger.info(f"Installed managed MCP servers: {', '.join(s['name'] for s in self._mcp_servers)}")

    @property
    def scoped_codex(self) -> bool:
        return self._restricted and self._codex_managed_config is not None

    async def verify_codex_query(self, binary: str, env: dict[str, str]) -> None:
        """Test the trial's shell after installation and before the first inference request."""
        from cap_harbor import reader_sql

        try:
            if not self.scoped_codex or not self._studio_source or self.default_user != reader_sql.READER_USER:
                raise ValueError
            config = self._client.config
            tool = self._reader_tool
            if tool is not None:
                # Longer than one synchronous command, so the polling loop can answer it.
                cmd = reader_sql.controlled_command(binary, config.host.rstrip("/"), self._query_client)
                result = await self.exec(cmd, env=env, timeout_sec=_SYNC_LIMIT_SEC + 20)
            else:
                cmd = reader_sql.check_command(binary, config.host.rstrip("/"), config.client_id, self._studio_source)
                result = await self.exec(cmd, env=env, timeout_sec=38)
            if (result.return_code == 0 and result.stdout == "verified\n" and not result.stderr
                    and (tool is None or tool.verified)):
                receipt = self.trial_paths.trial_dir / "runtime-evidence.json"
                if receipt.is_symlink():
                    raise ValueError
                evidence = json.loads(receipt.read_bytes())
                if (evidence["trial"] == self._trial_name() and evidence["arm"] == self._trial_arm
                        and evidence["tools_list_verified"] is True):
                    evidence["codex_sql_verified"] = True
                    if tool is not None:
                        from cap_harbor.reader_tool import DIGEST, MCP_TOOLS, VERSION

                        evidence["controlled_query"] = {"version": VERSION, "client": DIGEST, "enabled_tools": list(MCP_TOOLS)}
                    receipt.write_text(json.dumps(evidence, sort_keys=True) + "\n")
                    return
        except Exception:
            pass
        raise SandboxBuildFailedError("Could not verify SQL in the restricted Codex shell")

    async def _install_codex_settings(self) -> None:
        """Install the kit's Codex managed config, model catalog and (when enabled) policy tier under /etc/codex/.

        Atomically replaces any platform-written /etc/codex/managed_config.toml (gap 64; proven persistent across the
        30-minute token-refresh cycle in docs/evidence/m16-codex-restore.md) so default and -sandbox images run identically.
        When trial_run_id is set (P3-0), adds per-trial [model_providers.cap_gateway.http_headers] request tags."""
        files = [
            (self._codex_config, _CODEX_CONFIG),
            (self._codex_managed_config, _CODEX_MANAGED_CONFIG),
            (self._codex_requirements, _CODEX_REQUIREMENTS),
            (self._codex_model_catalog, _CODEX_MODEL_CATALOG),
        ]
        installed = [(src, dst) for src, dst in files if src is not None]
        if not installed:
            return
        remote_checks = []
        if self.scoped_codex:
            from cap_harbor.reader_sql import verify_policy

            verify_policy(self._client.config.host.rstrip("/"), self._codex_managed_config, self._codex_requirements,
                          controlled=self._reader_tool is not None)
        with tempfile.TemporaryDirectory(prefix="harbor-codex-attr-") as tmp:
            for src, dst in installed:
                if dst == _CODEX_MANAGED_CONFIG and getattr(self, "_trial_run_id", None):
                    rendered = codex_managed_config_with_attribution(
                        src.read_text(encoding="utf-8"),
                        trial_name=self._trial_name(),
                        run_id=self._trial_run_id,
                        arm=getattr(self, "_trial_arm", None),
                    )
                    tagged_src = Path(tmp) / "managed_config.toml"
                    tagged_src.write_text(rendered, encoding="utf-8")
                    src = tagged_src
                if self.scoped_codex:
                    remote_checks.append(f"{hashlib.sha256(src.read_bytes()).hexdigest()}  {dst}")
                await self.upload_file(src, dst)
        d = shlex.quote(_CODEX_ETC_DIR)
        targets = " ".join(shlex.quote(dst) for _, dst in installed)
        stale: list[str] = []
        if self._codex_managed_config and not self._codex_requirements:
            stale.append(shlex.quote(_CODEX_REQUIREMENTS))
        if self._codex_managed_config and not self._codex_config:
            stale.append(shlex.quote(_CODEX_CONFIG))
        cleanup = f" && rm -f {' '.join(stale)}" if stale else ""
        if remote_checks:
            expected = shlex.quote("\n".join(remote_checks))
            cleanup += f" && printf '%s\\n' {expected} | sha256sum --check --status"
        result = await self.exec(
            f"chown root:root {d} {targets} && chmod 0755 {d} && chmod 0644 {targets}{cleanup} && ls -l {d}",
            user="root",
        )
        if result.return_code != 0:
            raise RuntimeError(f"Failed to install Codex managed settings: {result.stderr or result.stdout}")
        self.logger.info(f"Installed Codex managed settings: {result.stdout.strip()}")

    def _plan(self):
        return _replay_plan(self.environment_dir)

    async def _wait_running(self, lease: TrialSandbox, timeout_s: int = 600) -> sb.Sandbox:
        deadline = time.monotonic() + timeout_s
        while True:
            s = await self._sdk_call(lease.get)
            if self._lease is not lease or not lease.matches(s):
                raise SandboxBuildFailedError("Could not verify the running trial Sandbox")
            state = str(s.status.state if s.status else "")
            if "FAIL" in state or "ERROR" in state or "STOP" in state or time.monotonic() > deadline:
                if self._reader_dir is not None:
                    raise SandboxBuildFailedError("Reader Sandbox did not start")
                raise SandboxBuildFailedError(f"Sandbox {lease.name} did not start: {state}")
            if state.endswith("RUNNING"):
                return s
            await asyncio.sleep(3)

    @override
    async def stop(self, delete: bool) -> None:
        lease = getattr(self, "_lease", None)
        if self._reader_tool is not None:
            self._reader_tool.closed = True
        try:
            if self._sandbox_name is not None and self._mcp_replay_active:
                await self._collect_replay_log()
        except Exception:
            self.logger.warning("Could not collect MCP replay evidence before Sandbox cleanup")
        finally:
            self._sandbox_name = None
            if lease is not None and (self._reader_dir is not None or (delete and not self._keep_sandbox)):
                status = await asyncio.shield(self._sdk_call(lease.release))
                if status != "released":
                    # Keep the handle for a later stop and the paired reader
                    # marker for the parent Job if Harbor exits first.
                    self.logger.error("Trial Sandbox deletion not confirmed: %s", status)
                elif self._lease is lease:
                    self._lease = None
            elif lease is not None:
                self._lease = None

    async def _collect_replay_log(self) -> None:
        verifier_dir = getattr(self.trial_paths, "verifier_dir", None)
        if verifier_dir is None:
            return
        meta = dict(getattr(self, "_mcp_replay_meta", None) or {"replay_active": True})
        directory = Path(verifier_dir)
        directory.mkdir(parents=True, exist_ok=True)
        try:
            await self.download_file("/tmp/cap-mcp-replay.jsonl", directory / "mcp-replay.jsonl")
            meta["log_present"] = True
        except Exception as exc:  # Missing evidence makes the gate Incomplete. Keep raw SDK errors out of logs.
            meta["log_present"] = False
            meta["log_error"] = type(exc).__name__
            self.logger.warning("Could not copy MCP replay log before stop")
        (directory / "mcp-replay-meta.json").write_text(
            json.dumps(meta, indent=2, sort_keys=True) + "\n", encoding="utf-8",
        )

    async def _replay(self, plan) -> None:
        self._image_env = dict(plan.env)
        for step in plan.steps:
            if isinstance(step, RunStep):
                await self._replay_run(step)
            elif isinstance(step, CopyStep):
                await self._replay_copy(step)
        self._workdir = plan.workdir if plan.workdir != "/" else None

    async def _replay_run(self, step: RunStep) -> None:
        is_apt = _is_apt_get_step(step.command)
        max_attempts = 1 + len(_APT_RETRY_BACKOFFS_SEC) if is_apt else 1
        user = step.user or "root"
        for attempt in range(1, max_attempts + 1):
            cmd = step.command
            if is_apt:
                prefix = _APT_CLEAR_PARTIALS if attempt > 1 else ""
                cmd = f"{prefix}{_APT_RETRIES_WRAPPER}{step.command}"
            result = await self.exec(cmd, cwd=step.workdir, env=step.env, user=user)
            if result.return_code == 0:
                return
            if attempt < max_attempts and _is_transient_apt_failure(step.command, result):
                delay = _APT_RETRY_BACKOFFS_SEC[attempt - 1]
                self.logger.warning(
                    "Transient apt-get failure during Dockerfile replay "
                    f"(attempt {attempt}/{max_attempts}, exit {result.return_code}); retrying in {delay}s"
                )
                await asyncio.sleep(delay)
                continue
            # Untrusted commands and process output can contain credentials or private data.
            reason = ""
            if is_apt:
                reason = "package installation failed"
                if _is_transient_apt_failure(step.command, result):
                    reason = "package mirror temporarily unavailable"
                elif "Unable to locate package" in (result.stderr or ""):
                    reason = "package not found"
            detail = f": {reason}" if reason else ""
            raise SandboxBuildFailedError(f"Dockerfile RUN failed ({result.return_code}){detail}")

    async def _replay_copy(self, step: CopyStep) -> None:
        context = self.environment_dir.resolve()
        into_dir = step.dest_is_dir or step.dest.endswith("/")
        for raw in step.sources:
            src = (context / (raw.lstrip("/") or ".")).resolve()
            if not src.is_relative_to(context) or not src.exists():
                raise SandboxBuildFailedError(f"COPY source not found in build context: {raw}")
            if src.is_dir():
                await self.upload_dir(src, step.dest)
            else:
                if not into_dir:
                    # Docker copies a file into an existing directory even without a trailing slash (`WORKDIR /app` then `COPY orig.c
                    # /app`); Harbor's plan marks a directory only for a trailing slash, `.` or several sources, so ask the sandbox, as
                    # Harbor's Snowflake provider does (environments/snowflake/environment.py, _replay_copy). From /, so a task workdir that
                    # doesn't exist yet can't fail the probe.
                    probe = await self.exec(f"test -d {shlex.quote(step.dest)}", cwd="/", user="root", timeout_sec=_SYNC_LIMIT_SEC)
                    into_dir = probe.return_code == 0
                await self.upload_file(src, f"{step.dest.rstrip('/')}/{src.name}" if into_dir else step.dest)
            if step.chown:
                await self.exec(f"chown -R {shlex.quote(step.chown)} {shlex.quote(step.dest)}", user="root")
            if step.chmod:
                await self.exec(f"chmod -R {shlex.quote(step.chmod)} {shlex.quote(step.dest)}", user="root")

    # ---- command execution -------------------------------------------------------

    async def _raw(self, script: str, *, timeout_s: int = _SYNC_LIMIT_SEC, envs: dict[str, str] | None = None):
        """Run a short bash script as the sandbox user and return (exit_code, stdout, stderr)."""
        if self._sandbox_name is None:
            raise HealthcheckError("Databricks Sandbox is not running (start failed or the trial already stopped)")
        try:
            r = await self._sdk_call(
                self._client.sandbox.execute_command_sync,
                self._sandbox_name,
                "/bin/bash",
                args=["-c", script],
                envs=envs,
                execution_timeout=Duration(seconds=timeout_s),
            )
        except (DatabricksError, OSError) as exc:
            # A failed Sandbox API call is the sandbox's failure, not the agent's: HealthcheckError is in Harbor's sandbox group (re-run, not graded).
            if self._reader_dir is not None:
                raise HealthcheckError("Reader Sandbox request failed") from None
            raise HealthcheckError(f"Databricks Sandbox request failed: {type(exc).__name__}: {exc}") from exc
        code = r.exit_code if r.exit_code is not None else -1
        return code, r.stdout or "", r.stderr or ""

    def _wrap(self, command: str, cwd: str | None, env: dict[str, str] | None, user) -> tuple[str, str]:
        image_env = image_environment(self._from_image)
        exports = image_env + "".join(f"export {k}={shlex.quote(str(v))}\n" for k, v in {**self._image_env, **(env or {})}.items())
        workdir = cwd or self.task_env_config.workdir or self._workdir
        body = f"{exports}{'cd ' + shlex.quote(workdir) + ' || exit 1' + chr(10) if workdir else ''}{command}\n"
        if user is None or str(user) in ("root", "0"):
            # Look like a container's root: installers such as Claude Code's refuse to run when SUDO_USER is set.
            runner = _ROOT_RUNNER
        else:
            runner = f"sudo -n -H -u {shlex.quote(str(user))} bash"
        return body, runner

    @override
    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None) -> ExecResult:
        user = self._resolve_user(user)
        env = self._merge_env(env)
        body, runner = self._wrap(command, cwd, env, user)
        job = uuid.uuid4().hex[:12]
        script = f"{_SCRATCH}/{job}.sh"
        await self._write_text(script, body)
        if timeout_sec is not None and timeout_sec <= _SYNC_LIMIT_SEC:
            code, out, err = await self._raw(f"{runner} {script}", timeout_s=int(timeout_sec) + 5)
            await self._raw(f"rm -f {script}")
            return ExecResult(stdout=out, stderr=err, return_code=code)
        base = f"{_SCRATCH}/{job}"
        await self._raw(
            f"setsid nohup bash -c '{runner} {script} > {base}.out 2> {base}.err; echo $? > {base}.rc' "
            f">/dev/null 2>&1 & echo $! > {base}.pid"
        )
        deadline = None if timeout_sec is None else time.monotonic() + timeout_sec
        tool = self._reader_tool
        waiting = f"; test ! -e {tool.folder}/request || echo query" if tool is not None else ""
        while True:
            code, out, _ = await self._raw(f"cat {base}.rc 2>/dev/null{waiting}")
            query = tool is not None and out.strip() == "query"
            if out.strip() and not query:
                return_code = int(out.split()[0])
                break
            if deadline is not None and time.monotonic() > deadline:
                await self._raw(f"kill -- -$(cat {base}.pid) 2>/dev/null; sudo -n pkill -f {script}")
                return_code = 124
                break
            if query:
                await self._serve_query(tool)
                continue
            await asyncio.sleep(_POLL_SEC)
        stdout = (await self._read_bytes(f"{base}.out")).decode(errors="replace")
        stderr = (await self._read_bytes(f"{base}.err")).decode(errors="replace")
        await self._raw(f"rm -f {base}.* {script}")
        return ExecResult(stdout=stdout, stderr=stderr, return_code=return_code)

    async def _serve_query(self, tool) -> None:
        from cap_harbor.reader_policy import ReaderError

        try:
            await tool.poll(self._raw)
        except ReaderError:
            # The channel failed, not the agent. Harbor excludes and re-runs this class instead of grading it.
            raise HealthcheckError("Reader query channel failed") from None

    # ---- file transfer -------------------------------------------------------------
    # A failed transfer is the Sandbox's failure: HealthcheckError, which Harbor excludes and re-runs. Harbor classifies by class name,
    # and since v0.26.0 it grades a type it doesn't list (a RuntimeError) as the agent's failure.

    async def _write_bytes(self, remote_path: str, data: bytes) -> None:
        encoded = base64.b64encode(data).decode()
        staged = f"{remote_path}.b64"
        await self._raw(f": > {shlex.quote(staged)}")
        for i in range(0, len(encoded), _ARG_CHUNK):
            code, _, err = await self._raw(f'printf %s "$CHUNK" >> {shlex.quote(staged)}', envs={"CHUNK": encoded[i : i + _ARG_CHUNK]})
            if code != 0:
                raise HealthcheckError(f"Upload chunk failed for {remote_path}: {err}")
        code, _, err = await self._raw(f"base64 -d {shlex.quote(staged)} > {shlex.quote(remote_path)} && rm -f {shlex.quote(staged)}")
        if code != 0:
            raise HealthcheckError(f"Upload decode failed for {remote_path}: {err}")

    async def _write_text(self, remote_path: str, text: str) -> None:
        await self._write_bytes(remote_path, text.encode())

    async def _read_bytes(self, remote_path: str) -> bytes:
        staged = f"{_SCRATCH}/{uuid.uuid4().hex[:12]}.b64"
        code, _, err = await self._raw(f"sudo -n base64 -w0 {shlex.quote(remote_path)} > {staged} && stat -c %s {staged}")
        if code != 0:
            raise HealthcheckError(f"Download failed for {remote_path}: {err}")
        _, size_out, _ = await self._raw(f"stat -c %s {staged}")
        size = int(size_out.strip() or 0)
        parts = []
        for off in range(0, size, _OUT_CHUNK):
            _, out, _ = await self._raw(f"tail -c +{off + 1} {staged} | head -c {_OUT_CHUNK}")
            parts.append(out)
        await self._raw(f"rm -f {staged}")
        return base64.b64decode("".join(parts))

    @override
    async def upload_file(self, source_path, target_path: str) -> None:
        staged = f"{_SCRATCH}/{uuid.uuid4().hex[:12]}.bin"
        await self._write_bytes(staged, Path(source_path).read_bytes())
        code, _, err = await self._raw(
            f"sudo -n mkdir -p {shlex.quote(str(Path(target_path).parent))} && sudo -n mv {staged} {shlex.quote(target_path)}"
        )
        if code != 0:
            raise HealthcheckError(f"Failed to place {target_path}: {err}")

    @override
    async def upload_dir(self, source_dir, target_dir: str) -> None:
        staged = f"{_SCRATCH}/{uuid.uuid4().hex[:12]}.tgz"
        buffer = await asyncio.to_thread(pack_dir_to_bytes, source_dir, compress=True)
        await self._write_bytes(staged, buffer.getvalue())
        result = await self.exec(f"{remote_unpack_command(staged, target_dir, no_same_owner=True)} && rm -f {staged}", user="root", timeout_sec=_SYNC_LIMIT_SEC)
        if result.return_code != 0:
            raise HealthcheckError(f"Failed to extract upload into {target_dir!r}: {result.stderr or result.stdout}")

    @override
    async def download_file(self, source_path: str, target_path) -> None:
        data = await self._read_bytes(source_path)
        target = Path(target_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)

    @override
    async def download_dir(self, source_dir: str, target_dir) -> None:
        staged = f"{_SCRATCH}/{uuid.uuid4().hex[:12]}.tgz"
        result = await self.exec(remote_pack_command(source_dir, staged), user="root", timeout_sec=_SYNC_LIMIT_SEC)
        if not tar_pack_succeeded(result.return_code, stdout=result.stdout, stderr=result.stderr, logger=self.logger):
            raise HealthcheckError(f"Failed to pack {source_dir!r}: {result.stderr or result.stdout}")
        data = await self._read_bytes(staged)
        await asyncio.to_thread(extract_dir_from_bytes, data, target_dir)
        await self.exec(f"rm -f {staged}", user="root", timeout_sec=_SYNC_LIMIT_SEC)
