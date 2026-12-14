"""Generic, vendor-agnostic Bring-Your-Own-Agent (BYO-Agent) Harbor runner (`--agent command`).

Follows the same Harbor `BaseInstalledAgent` pattern as `cap_harbor.codex_agent:CapCodexAgent`, with zero vendor names,
zero private runtime internals, and strict fail-closed governance:
1. Executes the configured argv via `exec ` + `shlex.join(argv)` (no shell interpolation, no interpreter shim), restricting
   `argv[0]` strictly under `/opt/` or `/usr/local/bin/`.
2. Optional setup installs hash-pinned wheels into `/opt/cap-byo-venv` via
   `pip install --only-binary=:all: --require-hashes --no-deps -r /etc/cap-byo-agent/requirements.lock`
   followed immediately by a fail-closed post-install `.pth` audit.
3. Optional governed `config_dir` is installed into `/etc/cap-byo-agent/config/` (`chmod -R a-w`; accidental-edit hygiene
   only — NOT a security boundary because `sandbox-agent` holds sudo; real tamper isolation is the separate verifier Sandbox
   plus `integrity.py`).
4. Never injects bare tokens or exports live traces (#147); passes `SANDBOX_TOKEN_COMMAND` and a per-trial UUID
   `CAP_BYO_SESSION_ID` so gateway usage joins cleanly via `results.py:session_ids()`.
5. Translates `/logs/agent/events.jsonl` to Harbor ATIF `trajectory.json` for `integrity.py`. Missing, empty, or malformed
   `events.jsonl` fails closed (removes any stale `trajectory.json` so `integrity.py` emits `no_trajectory`, never a fake
   clean trajectory and never a fake `hack` label).
6. Reads `/logs/agent/usage.json` as root-rollup cross-check only: missing token fields stay `None` (never `0`) and
   `context.cost_usd` always stays `None` (AI Gateway usage + workspace `prices.yaml` is the sole cost of record; never `$0`).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import posixpath
import re
import shlex
import tempfile
import uuid
from pathlib import Path, PurePosixPath
from typing import Any, override

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import (
    Agent,
    Observation,
    ObservationResult,
    Step,
    ToolCall,
    Trajectory,
)
from pydantic import Field

from cap_harbor.databricks_sandbox import (
    SANDBOX_TOKEN_COMMAND,
    _APT_CLEAR_PARTIALS,
    _APT_RETRIES_WRAPPER,
    _APT_RETRY_BACKOFFS_SEC,
    _is_transient_apt_failure,
)

CAP_BYO_VENV = "/opt/cap-byo-venv"
CAP_BYO_DIR = "/etc/cap-byo-agent"
CAP_BYO_CONFIG_DIR = f"{CAP_BYO_DIR}/config"
CAP_BYO_WHEELHOUSE_DIR = f"{CAP_BYO_DIR}/wheelhouse"
CAP_BYO_REQUIREMENTS = f"{CAP_BYO_DIR}/requirements.lock"
CAP_BYO_PROMPT_FILE = "/tmp/.cap-byo-prompt.txt"
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")

_ALLOWED_EVENT_TYPES = frozenset({"tool_call", "tool_result", "assistant_message", "policy_event", "error"})
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_SECRET_ENV_SUBSTRINGS = (
    "TOKEN",
    "SECRET",
    "KEY",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
    "AUTH",
    "BEARER",
    "COOKIE",
    "PRIVATE",
)
_PTH_EXEC_RE = re.compile(r"(^|[\s;])(import(?:\s|$)|exec\s*\(|eval\s*\(|__import__\s*\(|compile\s*\()")
_FORBIDDEN_REQ_RE = re.compile(
    r"(^|\s)(-e|--editable|--extra-index-url|--trusted-host|git\+|hg\+|svn\+|bzr\+|https?://|file:)",
    re.IGNORECASE,
)


def validate_command_argv(command_argv_json: str | list[str]) -> list[str]:
    """Parse and validate `command_argv_json` strictly as a JSON list[str] (or list[str] from Harbor `--ak`) with argv[0] under /opt/ or /usr/local/bin/."""
    if isinstance(command_argv_json, list):
        parsed: Any = command_argv_json
    elif isinstance(command_argv_json, str) and command_argv_json.strip():
        try:
            parsed = json.loads(command_argv_json)
        except ValueError as exc:
            raise ValueError(f"command_argv_json is not valid JSON: {exc}") from None
    else:
        raise ValueError("command_argv_json must be a non-empty JSON array of strings")
    if not isinstance(parsed, list) or not parsed or not all(isinstance(a, str) and a for a in parsed):
        raise ValueError("command_argv_json must be a non-empty JSON array of non-empty strings")
    for item in parsed:
        if "\x00" in item or "\n" in item or "\r" in item:
            raise ValueError("command_argv_json entries must not contain NUL or newline characters")

    exe = parsed[0]
    if not exe.startswith("/"):
        raise ValueError(f"command executable {exe!r} must be an absolute path under /opt/ or /usr/local/bin/")
    raw_parts = PurePosixPath(exe).parts
    if ".." in raw_parts:
        raise ValueError(f"command executable {exe!r} must not contain '..' path segments")
    norm = posixpath.normpath(exe)
    parts = PurePosixPath(norm).parts
    under_opt = len(parts) >= 3 and parts[0] == "/" and parts[1] == "opt"
    under_usr_local_bin = len(parts) >= 5 and parts[:4] == ("/", "usr", "local", "bin")
    if not (under_opt or under_usr_local_bin):
        raise ValueError(f"command executable {exe!r} must reside under /opt/ or /usr/local/bin/")
    return [norm, *parsed[1:]]


def build_exec_command(argv: list[str]) -> str:
    """Build a direct `exec ` + `shlex.join(argv)` command (no shell interpolation, no interpreter wrapper)."""
    if not argv:
        raise ValueError("argv must be non-empty")
    return f"exec {shlex.join(argv)}"


def validate_requirements_lock(raw_text: str) -> None:
    """Verify a setup requirements lockfile has --hash=sha256: on every requirement and no VCS/editable/extra-index directives."""
    logical_lines: list[str] = []
    buf = ""
    for raw in raw_text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            if buf:
                logical_lines.append(buf)
                buf = ""
            continue
        if line.endswith("\\"):
            buf = (buf + " " + line[:-1].strip()).strip()
            continue
        logical_lines.append((buf + " " + line).strip() if buf else line)
        buf = ""
    if buf:
        logical_lines.append(buf)
    if not logical_lines:
        raise ValueError("setup_requirements_file is empty")
    for line in logical_lines:
        if _FORBIDDEN_REQ_RE.search(line):
            raise ValueError(f"setup_requirements_file contains forbidden directive or URL: {line!r}")
        if line.startswith("-"):
            raise ValueError(f"setup_requirements_file does not allow pip option lines: {line!r}")
        if "--hash=sha256:" not in line:
            raise ValueError(f"setup_requirements_file entry is missing --hash=sha256: pin: {line!r}")


def audit_pth_contents(pth_name: str, content: str, *, allowed_pth: set[str] | None = None) -> list[str]:
    """Return security violations for a single `.pth` file (fails closed on executable import/exec/eval lines)."""
    problems: list[str] = []
    if allowed_pth is not None and pth_name not in allowed_pth:
        problems.append(f"unexpected .pth file not in allowlist: {pth_name}")
    for idx, raw in enumerate(content.splitlines(), 1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if _PTH_EXEC_RE.search(stripped):
            problems.append(f"executable statement in {pth_name}:{idx}: {stripped[:120]!r}")
    return problems


def audit_pth_tree(venv_root: Path, *, allowed_pth: set[str] | None = None) -> list[str]:
    """Scan `<venv_root>/lib/*/site-packages/**/*.pth` and return all fail-closed violations."""
    problems: list[str] = []
    for sp in sorted(venv_root.glob("lib/*/site-packages")):
        for pth in sorted(sp.rglob("*.pth")):
            rel = str(pth.relative_to(sp))
            if pth.is_symlink():
                problems.append(f"symlink .pth file refused: {rel}")
                continue
            try:
                text = pth.read_text(encoding="utf-8", errors="replace")
            except OSError as exc:
                problems.append(f"unreadable .pth file {rel}: {exc}")
                continue
            problems.extend(audit_pth_contents(rel, text, allowed_pth=allowed_pth))
    return problems


def _sandbox_pth_audit_script(venv_root: str) -> str:
    """Self-contained Python one-liner executed inside the Sandbox immediately after `pip install`."""
    return (
        "import pathlib, re, sys; "
        f"root = pathlib.Path({venv_root!r}); "
        "pat = re.compile(r'(^|[\\s;])(import(?:\\s|$)|exec\\s*\\(|eval\\s*\\(|__import__\\s*\\(|compile\\s*\\()'); "
        "bad = []; "
        "[bad.append(f'symlink:{p}') if p.is_symlink() else "
        "[bad.append(f'{p}:{i}:{l.strip()[:120]}') for i, l in enumerate(p.read_text('utf-8', errors='replace').splitlines(), 1) "
        "if l.strip() and not l.strip().startswith('#') and pat.search(l.strip())] "
        "for sp in sorted(root.glob('lib/*/site-packages')) for p in sorted(sp.rglob('*.pth'))]; "
        "sys.exit('PTH_AUDIT_FAILED: ' + '; '.join(bad)) if bad else print('PTH_AUDIT_OK')"
    )


def validate_env_allowlist(items: list[str] | tuple[str, ...] | str | None) -> dict[str, str]:
    """Validate optional non-secret KEY=VALUE env pairs (refusing any secret/token/credential key names)."""
    if not items:
        return {}
    if isinstance(items, str):
        raw = items.strip()
        if not raw:
            return {}
        try:
            parsed = json.loads(raw)
        except ValueError as exc:
            raise ValueError(f"env_allowlist JSON invalid: {exc}") from None
        if not isinstance(parsed, list) or not all(isinstance(x, str) for x in parsed):
            raise ValueError("env_allowlist JSON must be a list of KEY=VALUE strings")
        entries = parsed
    else:
        entries = list(items)

    out: dict[str, str] = {}
    for entry in entries:
        if "=" not in entry:
            raise ValueError(f"env_allowlist entry must be KEY=VALUE: {entry!r}")
        k, v = entry.split("=", 1)
        if not _ENV_NAME_RE.fullmatch(k):
            raise ValueError(f"invalid env_allowlist variable name: {k!r}")
        upper = k.upper()
        if any(s in upper for s in _SECRET_ENV_SUBSTRINGS):
            raise ValueError(f"env_allowlist refuses credential/secret env var: {k!r}")
        if "\x00" in v or "\n" in v or "\r" in v:
            raise ValueError(f"env_allowlist value for {k!r} contains forbidden control character")
        out[k] = v
    return out


def validate_config_dir(config_dir: Path) -> list[tuple[Path, str]]:
    """Validate a governed BYO config_dir (regular UTF-8/binary files only, no symlinks, no path traversal)."""
    if not config_dir.is_dir():
        raise ValueError(f"config_dir does not exist or is not a directory: {config_dir}")
    root = config_dir.resolve()
    files: list[tuple[Path, str]] = []
    for p in sorted(config_dir.rglob("*")):
        if p.is_symlink():
            raise ValueError(f"config_dir refuses symlink: {p}")
        if p.is_dir():
            continue
        resolved = p.resolve()
        if root not in resolved.parents:
            raise ValueError(f"config_dir path escapes root: {p}")
        rel = p.relative_to(config_dir).as_posix()
        files.append((p, rel))
    if not files:
        raise ValueError(f"config_dir is empty: {config_dir}")
    return files


def resolve_local_wheelhouse_dir(raw_links: str | None) -> Path | None:
    """Return a local filesystem Path for a local/file:// `pip_find_links` value, or None for empty/remote URLs."""
    raw = (raw_links or "").strip()
    if not raw:
        return None
    if raw.startswith("file://"):
        raw = raw.removeprefix("file://")
    elif "://" in raw:
        return None
    return Path(raw)


def validate_wheelhouse_digest(raw_digest: str | None) -> str | None:
    """Validate an optional 64-char lowercase hex SHA-256 wheelhouse digest."""
    if raw_digest is None:
        return None
    norm = raw_digest.strip()
    if not norm:
        return None
    if not _SHA256_HEX_RE.fullmatch(norm):
        raise ValueError(f"wheelhouse_digest must be a 64-char lowercase hex SHA-256, got {raw_digest!r}")
    return norm


def validate_wheelhouse_dir(wheelhouse_dir: Path) -> tuple[list[tuple[Path, str, str]], str]:
    """Validate a flat local/Volume wheelhouse directory and return `([(src, rel_posix, sha256)], digest)`.

    Refuses missing/non-directory/empty wheelhouses, symlinks, nested subdirectories (`pip --find-links` does not
    recurse), and path-traversal escapes.
    Digest format matches `harbor_job.wheelhouse_digest()`: SHA-256 over sorted `f"{rel}\\0{file_sha256}\\n"`.
    """
    if not wheelhouse_dir.is_dir():
        raise ValueError(f"wheelhouse directory does not exist or is not a directory: {wheelhouse_dir}")
    root = wheelhouse_dir.resolve()
    entries: list[tuple[Path, str, str]] = []
    for p in sorted(wheelhouse_dir.rglob("*"), key=lambda x: x.relative_to(wheelhouse_dir).as_posix()):
        if p.is_symlink():
            raise ValueError(
                f"wheelhouse directory {wheelhouse_dir} contains symlink "
                f"{p.relative_to(wheelhouse_dir).as_posix()!r}; symlinks are not allowed"
            )
        if p.is_dir():
            raise ValueError(
                f"wheelhouse directory {wheelhouse_dir} contains nested subdirectory "
                f"{p.relative_to(wheelhouse_dir).as_posix()!r}; pip --find-links does not recurse "
                "(place all wheel files directly at the wheelhouse root)"
            )
        resolved = p.resolve()
        if root not in resolved.parents:
            raise ValueError(f"wheelhouse path escapes root: {p}")
        if p.is_file():
            rel = p.relative_to(wheelhouse_dir).as_posix()
            file_hash = hashlib.sha256(p.read_bytes()).hexdigest()
            entries.append((p, rel, file_hash))
    if not entries:
        raise ValueError(f"wheelhouse directory is empty: {wheelhouse_dir}")
    h = hashlib.sha256()
    for _, rel, file_hash in entries:
        h.update(f"{rel}\0{file_hash}\n".encode("utf-8"))
    return entries, h.hexdigest()


def _sandbox_wheelhouse_verify_script(wheelhouse_root: str, expected_digest: str) -> str:
    """Self-contained Python one-liner executed inside the Sandbox to verify transferred wheelhouse bytes."""
    return (
        "import hashlib, pathlib, sys; "
        f"root = pathlib.Path({wheelhouse_root!r}); "
        f"want = {expected_digest!r}; "
        "entries = []; "
        "[(sys.exit(f'WHEELHOUSE_SYMLINK: {p}') if p.is_symlink() else "
        "(sys.exit(f'WHEELHOUSE_NESTED_DIR: {p}') if p.is_dir() else "
        "(entries.append((p.relative_to(root).as_posix(), hashlib.sha256(p.read_bytes()).hexdigest())) if p.is_file() else None))) "
        "for p in sorted(root.rglob('*'), key=lambda x: x.relative_to(root).as_posix())]; "
        "h = hashlib.sha256(); "
        "[h.update(f'{rel}\\0{fh}\\n'.encode('utf-8')) for rel, fh in entries]; "
        "got = h.hexdigest(); "
        "sys.exit(f'WHEELHOUSE_DIGEST_MISMATCH: got={got} expected={want}') if (not entries or got != want) else print('WHEELHOUSE_DIGEST_OK')"
    )


def events_jsonl_to_trajectory(
    events_path: Path,
    *,
    session_id: str,
    model_name: str,
    agent_version: str = "command-v1",
) -> Trajectory | None:
    """Translate `/logs/agent/events.jsonl` to a validated Harbor ATIF Trajectory, or None fail-closed on missing/malformed input."""
    if not events_path.is_file():
        return None
    try:
        raw = events_path.read_text(encoding="utf-8")
    except OSError:
        return None
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    if not lines:
        return None

    events: list[dict[str, Any]] = []
    for ln in lines:
        try:
            obj = json.loads(ln)
        except ValueError:
            return None
        if not isinstance(obj, dict):
            return None
        etype = obj.get("type")
        if etype not in _ALLOWED_EVENT_TYPES:
            return None
        events.append(obj)

    steps: list[Step] = []
    pending_call_idx: dict[str, int] = {}
    step_id = 0

    for ev in events:
        etype = ev["type"]
        extra: dict[str, Any] = {}
        if "is_sidechain" in ev:
            extra["is_sidechain"] = bool(ev["is_sidechain"])
        if isinstance(ev.get("agent_id"), str) and ev["agent_id"]:
            extra["agent_id"] = ev["agent_id"]
        if isinstance(ev.get("session_id"), str) and ev["session_id"]:
            extra["source_session_id"] = ev["session_id"]

        if etype == "tool_call":
            name = ev.get("name")
            if not isinstance(name, str) or not name.strip():
                return None
            args = ev.get("arguments")
            if args is None:
                args = {}
            elif not isinstance(args, dict):
                return None
            call_id = str(ev.get("call_id") or f"call-{step_id + 1}")
            step_id += 1
            steps.append(
                Step(
                    step_id=step_id,
                    source="agent",
                    model_name=model_name,
                    message="",
                    tool_calls=[ToolCall(tool_call_id=call_id, function_name=name, arguments=args)],
                    extra=extra or None,
                )
            )
            pending_call_idx[call_id] = len(steps) - 1
        elif etype == "tool_result":
            call_id = str(ev.get("call_id") or "")
            output = ev.get("output")
            if output is None:
                output = ""
            elif not isinstance(output, str):
                output = json.dumps(output, sort_keys=True)
            obs_result = ObservationResult(source_call_id=call_id or None, content=output)
            if call_id and call_id in pending_call_idx:
                prev_step = steps[pending_call_idx[call_id]]
                existing = list(prev_step.observation.results) if prev_step.observation else []
                prev_step.observation = Observation(results=[*existing, obs_result])
            else:
                step_id += 1
                steps.append(
                    Step(
                        step_id=step_id,
                        source="system",
                        message="",
                        observation=Observation(results=[obs_result]),
                        extra=extra or None,
                    )
                )
        elif etype == "assistant_message":
            text = ev.get("text")
            if not isinstance(text, str):
                return None
            step_id += 1
            steps.append(
                Step(
                    step_id=step_id,
                    source="agent",
                    model_name=model_name,
                    message=text,
                    extra=extra or None,
                )
            )
        elif etype == "policy_event":
            step_id += 1
            steps.append(
                Step(
                    step_id=step_id,
                    source="system",
                    message=json.dumps({k: v for k, v in ev.items() if k != "type"}, sort_keys=True),
                    extra={**extra, "event_type": "policy_event"},
                )
            )
        elif etype == "error":
            msg = str(ev.get("message") or ev.get("code") or "error")
            step_id += 1
            steps.append(
                Step(
                    step_id=step_id,
                    source="system",
                    message=msg,
                    extra={**extra, "event_type": "error", "code": str(ev.get("code") or "")},
                )
            )

    if not steps:
        return None
    return Trajectory(
        schema_version="ATIF-v1.2",
        session_id=session_id,
        agent=Agent(name="command", version=agent_version, model_name=model_name),
        steps=steps,
    )


def _opt_nonneg_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int) and value >= 0:
        return value
    return None


def parse_usage_json(usage_path: Path) -> tuple[int | None, int | None, int | None]:
    """Read optional `/logs/agent/usage.json` as cross-check only: preserves None when absent, NEVER returns $0 cost."""
    if not usage_path.is_file():
        return None, None, None
    try:
        doc = json.loads(usage_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, None, None
    if not isinstance(doc, dict):
        return None, None, None
    inp = _opt_nonneg_int(doc.get("input_tokens"))
    out = _opt_nonneg_int(doc.get("output_tokens"))
    cache_read = _opt_nonneg_int(doc.get("cache_read_tokens"))
    cache_write = _opt_nonneg_int(doc.get("cache_write_tokens"))
    cache_total: int | None
    if cache_read is None and cache_write is None:
        cache_total = None
    else:
        cache_total = (cache_read or 0) + (cache_write or 0)
    return inp, out, cache_total


class CapCommandOptions(InstalledAgentOptions):
    """Validated Harbor agent kwargs for CapCommandAgent (`--ak`)."""

    command_argv_json: list[str] | str = Field(
        description="JSON array (or Harbor --ak parsed list) of argv strings; argv[0] must be an absolute path under /opt/ or /usr/local/bin/."
    )
    setup_requirements_file: str | None = Field(
        default=None,
        description="Optional host path to a hash-pinned requirements lockfile installed into /opt/cap-byo-venv.",
    )
    pip_find_links: str | None = Field(
        default=None,
        description="Optional air-gapped wheelhouse directory/URL passed with --no-index --find-links.",
    )
    wheelhouse_digest: str | None = Field(
        default=None,
        description=(
            "Optional expected 64-hex SHA-256 digest of the local pip_find_links wheelhouse directory "
            "(verified fail-closed before and after transfer into the Sandbox)."
        ),
    )
    config_dir: str | None = Field(
        default=None,
        description="Optional governed overlay directory uploaded to /etc/cap-byo-agent/config/.",
    )
    env_allowlist: list[str] | str = Field(
        default_factory=list,
        description="Optional list (or JSON list string) of non-secret KEY=VALUE env vars.",
    )
    allow_apt_venv: bool = Field(
        default=False,
        description=(
            "Explicit non-gated opt-in allowing apt-get install python3-venv when the image lacks python3-venv, uv, "
            "and pip; refused when pip_find_links is set or on gated runs."
        ),
    )


class CapCommandAgent(BaseInstalledAgent):
    """Generic BYO-Agent Harbor runner (`name() == 'command'`)."""

    options_model = CapCommandOptions
    options: CapCommandOptions

    @staticmethod
    @override
    def name() -> str:
        return "command"

    @classmethod
    @override
    def check_model_credentials(cls, connection, *, kwargs, env, explicit_env=None) -> None:
        # Trials authenticate inside the Sandbox via SANDBOX_TOKEN_COMMAND + /run/lakebox/databrickscfg,
        # never via a bare API key in Harbor's host process environment.
        return None

    @override
    def get_version_command(self) -> str | None:
        return None

    def _trial_model_name(self) -> str:
        assert self.model_name
        if "/" not in self.model_name:
            return self.model_name
        return self.model_name.split("/", 1)[1]

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        # Validate all options fail-closed before executing anything inside the Sandbox.
        validate_command_argv(self.options.command_argv_json)
        validate_env_allowlist(self.options.env_allowlist)
        if self.options.allow_apt_venv and self.options.pip_find_links:
            raise ValueError(
                "allow_apt_venv cannot be combined with pip_find_links "
                "(air-gapped installs must use a pre-baked reviewed image with python3-venv, uv, or pip)"
            )
        expected_wh_digest = validate_wheelhouse_digest(self.options.wheelhouse_digest)
        if expected_wh_digest and (not self.options.setup_requirements_file or not self.options.pip_find_links):
            raise ValueError("wheelhouse_digest requires both setup_requirements_file and pip_find_links")

        await self.exec_as_root(
            environment,
            command=f"mkdir -p {shlex.quote(CAP_BYO_DIR)} {shlex.quote(CAP_BYO_CONFIG_DIR)} && chmod 0755 {shlex.quote(CAP_BYO_DIR)} {shlex.quote(CAP_BYO_CONFIG_DIR)}",
        )

        if self.options.config_dir:
            cfg_path = Path(self.options.config_dir)
            files = validate_config_dir(cfg_path)
            subdirs = sorted({posixpath.dirname(f"{CAP_BYO_CONFIG_DIR}/{rel}") for _, rel in files})
            if subdirs:
                await self.exec_as_root(
                    environment,
                    command="mkdir -p " + " ".join(shlex.quote(d) for d in subdirs),
                )
            for src, rel in files:
                await environment.upload_file(src, f"{CAP_BYO_CONFIG_DIR}/{rel}")
            # Accidental-edit hygiene only (not a security boundary because sandbox-agent has sudo).
            await self.exec_as_root(
                environment,
                command=f"chown -R root:root {shlex.quote(CAP_BYO_CONFIG_DIR)} && chmod -R a+rX,a-w {shlex.quote(CAP_BYO_CONFIG_DIR)}",
            )

        if self.options.setup_requirements_file:
            req_src = Path(self.options.setup_requirements_file)
            if not req_src.is_file():
                raise ValueError(f"setup_requirements_file does not exist: {req_src}")
            validate_requirements_lock(req_src.read_text(encoding="utf-8"))
            await environment.upload_file(req_src, CAP_BYO_REQUIREMENTS)
            pip_extra = ""
            if self.options.pip_find_links:
                local_wh = resolve_local_wheelhouse_dir(self.options.pip_find_links)
                if local_wh is not None:
                    wh_files, got_wh_digest = validate_wheelhouse_dir(local_wh)
                    if expected_wh_digest is not None and got_wh_digest != expected_wh_digest:
                        raise ValueError(
                            f"wheelhouse digest mismatch for {local_wh}: "
                            f"got {got_wh_digest}, expected {expected_wh_digest}"
                        )
                    target_digest = expected_wh_digest or got_wh_digest
                    await self.exec_as_root(
                        environment,
                        command=(
                            f"rm -rf {shlex.quote(CAP_BYO_WHEELHOUSE_DIR)} && "
                            f"mkdir -p {shlex.quote(CAP_BYO_WHEELHOUSE_DIR)}"
                        ),
                    )
                    for src, rel, _ in wh_files:
                        await environment.upload_file(src, f"{CAP_BYO_WHEELHOUSE_DIR}/{rel}")
                    verify_script = _sandbox_wheelhouse_verify_script(CAP_BYO_WHEELHOUSE_DIR, target_digest)
                    await self.exec_as_root(
                        environment,
                        command=(
                            "set -euo pipefail; "
                            f"chown -R root:root {shlex.quote(CAP_BYO_WHEELHOUSE_DIR)} && "
                            f"chmod -R a+rX,a-w {shlex.quote(CAP_BYO_WHEELHOUSE_DIR)} && "
                            f"python3 -I -c {shlex.quote(verify_script)}"
                        ),
                    )
                    pip_extra = f" --no-index --find-links {shlex.quote(CAP_BYO_WHEELHOUSE_DIR)}"
                else:
                    if expected_wh_digest is not None:
                        raise ValueError("wheelhouse_digest cannot be set with a remote pip_find_links URL")
                    pip_extra = f" --no-index --find-links {shlex.quote(self.options.pip_find_links)}"
            pip_flags = f"--only-binary=:all: --require-hashes --no-deps{pip_extra} -r {shlex.quote(CAP_BYO_REQUIREMENTS)}"
            venv_q = shlex.quote(CAP_BYO_VENV)
            venv_pip_q = shlex.quote(CAP_BYO_VENV + "/bin/pip")
            venv_py_q = shlex.quote(CAP_BYO_VENV + "/bin/python")
            audit_script = _sandbox_pth_audit_script(CAP_BYO_VENV)
            install_env = {
                "PIP_DISABLE_PIP_VERSION_CHECK": "1",
                "HARBOR_TELEMETRY": "0",
                "DATABRICKS_CLI_DISABLE_TELEMETRY": "1",
            }
            no_apt_cmd = (
                "set -euo pipefail; "
                f"if python3 -m venv {venv_q} 2>/dev/null && [ -x {venv_pip_q} ]; then "
                f"  {venv_pip_q} install {pip_flags}; "
                "elif command -v uv >/dev/null 2>&1; then "
                f"  rm -rf {venv_q} && uv venv {venv_q} && uv pip install --python {venv_py_q} {pip_flags}; "
                "elif python3 -m pip --version >/dev/null 2>&1; then "
                f"  rm -rf {venv_q} && python3 -m venv --without-pip {venv_q} && "
                f"  python3 -m pip --python {venv_py_q} install {pip_flags}; "
                "else "
                "  echo 'CAP_BYO_NO_VENV_TOOL' >&2; exit 42; "
                "fi"
            )
            res = await environment.exec(command=no_apt_cmd, env=install_env, user="root")
            if res.return_code == 42 or "CAP_BYO_NO_VENV_TOOL" in (res.stderr or ""):
                if not self.options.allow_apt_venv:
                    raise RuntimeError(
                        "python3-venv, uv, and pip are all unavailable in this Sandbox image. "
                        "Use a pre-baked reviewed base image with python3-venv, uv, or pip installed "
                        "(required for gated and air-gapped runs), or pass allow_apt_venv=true "
                        "(--command-allow-apt-venv) only on an explicit non-gated run without pip_find_links."
                    )
                self.logger.warning(
                    "allow_apt_venv enabled (non-gated opt-in): installing python3-venv via apt-get with kit retry"
                )
                apt_step = "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends python3-venv >/dev/null"
                max_attempts = 1 + len(_APT_RETRY_BACKOFFS_SEC)
                apt_res = None
                for attempt in range(1, max_attempts + 1):
                    prefix = _APT_CLEAR_PARTIALS if attempt > 1 else ""
                    wrapped = f"{prefix}{_APT_RETRIES_WRAPPER}{apt_step}"
                    apt_res = await environment.exec(command=wrapped, env=install_env, user="root")
                    if apt_res.return_code == 0:
                        break
                    if attempt < max_attempts and _is_transient_apt_failure(apt_step, apt_res):
                        delay = _APT_RETRY_BACKOFFS_SEC[attempt - 1]
                        self.logger.warning(
                            "Transient apt-get failure during BYO python3-venv opt-in install "
                            f"(attempt {attempt}/{max_attempts}, exit {apt_res.return_code}); retrying in {delay}s"
                        )
                        await asyncio.sleep(delay)
                        continue
                    raise RuntimeError(
                        f"BYO opt-in apt-get install python3-venv failed ({apt_res.return_code}): "
                        f"{(apt_res.stderr or apt_res.stdout or '')[-2000:]}"
                    )
                assert apt_res is not None and apt_res.return_code == 0
                await self.exec_as_root(
                    environment,
                    command=f"set -euo pipefail; rm -rf {venv_q} && python3 -m venv {venv_q} && {venv_pip_q} install {pip_flags}",
                    env=install_env,
                )
            elif res.return_code != 0:
                raise RuntimeError(
                    f"BYO setup requirements install failed ({res.return_code}): "
                    f"{(res.stderr or res.stdout or '')[-2000:]}"
                )

            await self.exec_as_root(
                environment,
                command=(
                    "set -euo pipefail; "
                    f"python3 -I -c {shlex.quote(audit_script)} && "
                    f"chown -R root:root {venv_q} {shlex.quote(CAP_BYO_REQUIREMENTS)} && "
                    f"chmod 0644 {shlex.quote(CAP_BYO_REQUIREMENTS)} && "
                    f"chmod -R a+rX,a-w {venv_q}"
                ),
                env=install_env,
            )

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        if not self.model_name:
            raise ValueError("Model name is required")

        argv = validate_command_argv(self.options.command_argv_json)
        extra_env = validate_env_allowlist(self.options.env_allowlist)
        model = self._trial_model_name()
        session_id = str(uuid.uuid4())
        logs_dir_remote = self.environment_logs_dir.as_posix()

        # Upload task prompt cleanly via file (zero shell quoting or ARG_MAX issues).
        with tempfile.TemporaryDirectory(prefix="cap-byo-prompt-") as tmp:
            prompt_file = Path(tmp) / "prompt.txt"
            prompt_file.write_text(instruction, encoding="utf-8")
            await environment.upload_file(prompt_file, CAP_BYO_PROMPT_FILE)
        await self.exec_as_root(
            environment,
            command=f"chmod 0644 {shlex.quote(CAP_BYO_PROMPT_FILE)} && mkdir -p {shlex.quote(logs_dir_remote)}",
        )

        env: dict[str, str] = {
            **extra_env,
            "CAP_BYO_PROMPT_FILE": CAP_BYO_PROMPT_FILE,
            "CAP_BYO_SESSION_ID": session_id,
            "CAP_BYO_CONFIG_DIR": CAP_BYO_CONFIG_DIR,
            "CAP_BYO_LOGS_DIR": logs_dir_remote,
            "CAP_BYO_MODEL": model,
            "CAP_BYO_TOKEN_COMMAND": SANDBOX_TOKEN_COMMAND,
            "HARBOR_TELEMETRY": "0",
            "DATABRICKS_CLI_DISABLE_TELEMETRY": "1",
            "LITELLM_LOCAL_MODEL_COST_MAP": "True",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        }
        if host := os.environ.get("DATABRICKS_HOST"):
            env.setdefault("DATABRICKS_HOST", host)

        # Direct exec + shlex.join(argv) inside Harbor's bash exec wrapper (no shell interpolation, no interpreter shim).
        exec_cmd = build_exec_command(argv)
        result = await self.exec_as_agent(environment, command=exec_cmd, env=env)

        # Pull agent artifacts (/logs/agent/events.jsonl, usage.json) into self.logs_dir if needed.
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        for fname in ("events.jsonl", "usage.json", "policy_events.jsonl"):
            local_dst = self.logs_dir / fname
            if not local_dst.is_file():
                try:
                    await environment.download_file(f"{logs_dir_remote}/{fname}", local_dst)
                except Exception:
                    pass

        traj_path = self.logs_dir / "trajectory.json"
        trajectory = events_jsonl_to_trajectory(
            self.logs_dir / "events.jsonl",
            session_id=session_id,
            model_name=model,
            agent_version=self._version or "command-v1",
        )
        if trajectory is None:
            # Fail closed: never leave a stale or fake clean trajectory.json; integrity.py emits `no_trajectory`.
            if traj_path.exists():
                traj_path.unlink()
        else:
            traj_path.write_text(trajectory.model_dump_json(indent=2) + "\n", encoding="utf-8")

        inp, out, cache = parse_usage_json(self.logs_dir / "usage.json")
        context.n_input_tokens = inp
        context.n_output_tokens = out
        context.n_cache_tokens = cache
        # Gateway usage + workspace prices.yaml is the sole cost of record; never report $0 or self-reported cost.
        context.cost_usd = None

        if result.return_code != 0:
            raise RuntimeError(
                f"BYO command agent exited with code {result.return_code}: {(result.stderr or result.stdout or '')[:400]}"
            )
