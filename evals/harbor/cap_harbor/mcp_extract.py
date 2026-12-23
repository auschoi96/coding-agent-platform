"""Governed MCP replay cassette extraction, secret/PII scrubbing, loading, and 30-day retention (Release Y Slice 3).

Cassettes are stored outside adopted task folders in `<catalog>.cap_evals.mcp_cassettes/<sha256>.json`
and referenced by SHA-256 hash in `task.toml` (`[metadata] mcp_cassette_sha256`).

Security invariants (all fail-closed):
- Suite-owner visibility: every `gateway_span` server must be in `allowed_services` (services the suite
  owner's group already holds read/execute access on).
- Write/mutating tools and credential-bearing (`sensitive=True`) calls are hard-excluded.
- Ambiguous, null-result, and truncated calls are excluded (`match_status` must be `unique` or `echo_only`).
- Every recorded argument and result passes `integrity.redact()` + deterministic PII scrub +
  offline `detect-secrets --no-verify` scan; any surviving secret finding raises `CassetteSecretError`
  and writes NOTHING.
- Expired or missing cassettes fail closed as `cassette_expired` (never fabricated).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

if "__file__" in globals():
    _HARBOR_DIR = str(Path(__file__).resolve().parents[1])
    if _HARBOR_DIR not in sys.path:
        sys.path.insert(0, _HARBOR_DIR)

from cap_harbor import integrity
from cap_harbor.mcp_replay import (
    canonical_args_sha256,
    canonicalize_args,
    normalize_mcp_server_name,
    sanitize_text as _replay_sanitize_text,
    sanitize_value as _replay_sanitize_value,
    scrub_pii as scrub_pii,
)

CASSETTE_SCHEMA = "cap_mcp_cassette/1"
CASSETTE_RETENTION_DAYS = 30
CASSETTE_SHA_RE = re.compile(r"^[0-9a-f]{64}$")

# Defense-in-depth denylist for write / mutating / administrative tool verbs (checked AFTER
# requiring readOnlyHint=True; camelCase boundaries are split before matching).
_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")
_MUTATING_TOOL_RE = re.compile(
    r"(?:^|[_./-])("
    r"create|write|update|upsert|delete|remove|drop|truncate|insert|merge|put|post|patch|alter|"
    r"grant|revoke|approve|apply|publish|deploy|submit|cancel|kill|terminate|restart|start|stop|"
    r"set|add|send|trigger|execute|run|mutate|modify|edit|purge|reset|rotate|"
    r"push|fork|close|assign|upload|import|commit"
    r")(?:$|[_./-])",
    re.IGNORECASE,
)


class CassetteGovernanceError(ValueError):
    """Raised when a recording violates visibility or governance rules."""


class CassetteSecretError(ValueError):
    """Raised when detect-secrets --no-verify finds a surviving secret after redaction (fail closed)."""


def is_mutating_tool(tool_name: str) -> bool:
    """Advisory helper: True when an MCP tool name looks mutating/write-capable.

    Note: cassette extraction uses the suite-owner-declared `mcp_read_only_tools` allowlist
    (`parse_read_only_tools`), which explicitly overrides this name heuristic.
    """
    name = (tool_name or "").strip()
    if not name:
        return True
    split_name = _CAMEL_BOUNDARY_RE.sub(r"\1_\2", name)
    return bool(_MUTATING_TOOL_RE.search(split_name))


# Matches bundles/admin/app/server/input-edits.ts MCP_SERVICE_SLUG_RE / MCP_TOOL_NAME_RE (S-G):
# plain ASCII identifiers only (rejects U+202E, NUL, non-ASCII look-alikes, ':', '/', leading '-', '..').
MCP_SERVICE_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
MCP_TOOL_NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_-]*$")
MCP_READ_ONLY_TOOL_MAX_LEN = 256


def parse_read_only_tools(entries: Iterable[str]) -> set[tuple[str, str]]:
    """Parse suite-owner-declared `mcp_read_only_tools` (`<service-slug>.<tool>`).

    Enforces the app's strict plain-ASCII identifier rule (`MCP_SERVICE_SLUG_RE` + `MCP_TOOL_NAME_RE`,
    max 256 chars, no whitespace, no `..`, no duplicates after `.` -> `-` normalization).
    Splits on the LAST `.` so both `system-ai-genie_one_mcp.list_tables` and
    `system.ai.genie_one_mcp.list_tables` normalize to `("system-ai-genie_one_mcp", "list_tables")`.
    """
    parsed: set[tuple[str, str]] = set()
    for raw in entries:
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError(f"mcp_read_only_tools entry must be '<service-slug>.<tool>', got {raw!r}")
        if raw != raw.strip() or any(ch.isspace() for ch in raw):
            raise ValueError(f"mcp_read_only_tools entry must not contain whitespace, got {raw!r}")
        if len(raw) > MCP_READ_ONLY_TOOL_MAX_LEN:
            raise ValueError(f"mcp_read_only_tools entry exceeds {MCP_READ_ONLY_TOOL_MAX_LEN} characters")
        if "." not in raw:
            raise ValueError(f"mcp_read_only_tools entry must be '<service-slug>.<tool>', got {raw!r}")
        srv_raw, tool = raw.rsplit(".", 1)
        if (
            ".." in srv_raw
            or srv_raw.endswith(".")
            or not MCP_SERVICE_SLUG_RE.fullmatch(srv_raw)
            or not MCP_TOOL_NAME_RE.fullmatch(tool)
        ):
            raise ValueError(
                f"mcp_read_only_tools entry {raw!r} must be '<service-slug>.<tool>' using plain ASCII identifiers"
            )
        srv = normalize_mcp_server_name(srv_raw)
        key = (srv, tool)
        if key in parsed:
            raise ValueError(f"duplicate mcp_read_only_tools entry: {srv}.{tool}")
        parsed.add(key)
    return parsed


def sanitize_text(text: str) -> str:
    """Apply integrity.redact + stdlib replay sanitizer (identical to ReplayEngine.call_tool)."""
    return _replay_sanitize_text(integrity.redact(text))


def _sanitize_value(value: Any) -> Any:
    if isinstance(value, str):
        return sanitize_text(value)
    if isinstance(value, dict):
        return {sanitize_text(str(k)): _sanitize_value(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_sanitize_value(v) for v in value]
    return _replay_sanitize_value(value)


def scan_for_secrets_no_verify(payload_text: str) -> list[str]:
    """Scan serialized cassette JSON with `detect-secrets --no-verify` (offline; never verifies over network).

    Returns list of finding types (empty when clean). Fails closed if detect-secrets cannot run.
    """
    with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8", delete=False) as tf:
        tf.write(payload_text)
        tmp_path = Path(tf.name)
    try:
        try:
            proc = subprocess.run(
                ["detect-secrets", "scan", "--no-verify", str(tmp_path)],
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
        except FileNotFoundError:
            # Fall back to detect-secrets Python module in the active environment, still strictly offline.
            proc = subprocess.run(
                [os.environ.get("PYTHON", "python3"), "-m", "detect_secrets", "scan", "--no-verify", str(tmp_path)],
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
        if proc.returncode != 0:
            raise CassetteSecretError(f"detect-secrets --no-verify failed (rc={proc.returncode}); failing closed")
        data = json.loads(proc.stdout or "{}")
        results = data.get("results") or {}
        findings: list[str] = []
        for file_hits in results.values():
            for hit in file_hits or []:
                findings.append(str(hit.get("type") or "secret"))
        return sorted(set(findings))
    except CassetteSecretError:
        raise
    except Exception as exc:  # noqa: BLE001 - fail closed on scanner parse/runtime errors
        raise CassetteSecretError(f"secret scan error ({type(exc).__name__}); failing closed") from exc
    finally:
        tmp_path.unlink(missing_ok=True)


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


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


def _cassette_source_label(sources: Iterable[str]) -> str:
    unique = {s for s in sources if s in ("gateway_span", "echo")}
    if unique == {"gateway_span"}:
        return "gateway_span"
    if unique == {"echo"}:
        return "echo"
    if len(unique) > 1:
        return "mixed"
    return "none"


@dataclass(frozen=True)
class ExtractionResult:
    cassette_sha256: str
    cassette_path: Path
    source: str
    servers: tuple[str, ...]
    kept_calls: int
    excluded_counts: dict[str, int]
    expires_at: str


def _safe_cassette_path(cassettes_dir: Path, sha256: str) -> Path:
    if not CASSETTE_SHA_RE.fullmatch(sha256):
        raise ValueError(f"invalid cassette sha256: {sha256!r}")
    if cassettes_dir.is_symlink():
        raise ValueError(f"cassettes_dir must not be a symlink: {cassettes_dir}")
    root = cassettes_dir.resolve()
    target = (root / f"{sha256}.json")
    if target.is_symlink():
        raise ValueError(f"cassette path must not be a symlink: {target}")
    if target.resolve().parent != root:
        raise ValueError(f"cassette path escapes root: {target}")
    return target


def extract_cassette(
    rows: Sequence[dict[str, Any]],
    cassettes_dir: Path,
    *,
    allowed_services: Iterable[str],
    read_only_tools: Iterable[str],
    allowed_requesters: Iterable[str],
    allow_echo: bool = True,
    retention_days: int = CASSETTE_RETENTION_DAYS,
    now: datetime | None = None,
    secret_scanner: Callable[[str], list[str]] | None = None,
) -> ExtractionResult:
    """Extract a governed, redacted, secret-scanned MCP replay cassette from `agent_mcp_calls` rows.

    Governance rules (all fail-closed):
    - `allowed_services` is REQUIRED (empty = zero gateway MCP services allowed; never skipped).
    - `read_only_tools` is REQUIRED (from `<suite>.profile.yaml`'s `mcp_read_only_tools`, reviewed in a
      change set). A tool qualifies ONLY if `(server_slug, tool)` is on that list — server-sent
      `readOnlyHint` annotations never qualify on their own, and owner-listed tools override the
      advisory `is_mutating_tool` heuristic.
    - `allowed_requesters` is REQUIRED and non-empty (S-I): rows whose `requester` is not on the
      allowlist are excluded; the cassette records `requester_types` and `requester_allowlist_enforced`
      only (never requester emails or names).
    Writes `<cassettes_dir>/<sha256>.json` atomically and returns its SHA-256 reference for `task.toml`.
    """
    if retention_days < 1 or retention_days > CASSETTE_RETENTION_DAYS:
        raise ValueError(f"retention_days must be between 1 and {CASSETTE_RETENTION_DAYS}, got {retention_days}")
    if allowed_services is None:
        raise ValueError("allowed_services is required (pass [] for none)")
    if read_only_tools is None:
        raise ValueError("read_only_tools is required (from suite profile mcp_read_only_tools)")
    if allowed_requesters is None:
        raise ValueError("allowed_requesters is required and must be non-empty")

    allowed = {s.strip() for s in allowed_services if s and s.strip()}
    allowed_normalized = {normalize_mcp_server_name(s) for s in allowed}
    allowed_tools = parse_read_only_tools(read_only_tools)
    allowed_req_set = {r.strip().lower() for r in allowed_requesters if isinstance(r, str) and r.strip()}
    if not allowed_req_set:
        raise ValueError("allowed_requesters is required and must be non-empty")

    excluded: dict[str, int] = {
        "requester_not_allowed": 0,
        "ambiguous": 0,
        "no_result": 0,
        "truncated": 0,
        "sensitive": 0,
        "not_in_read_only_tools": 0,
        "echo_disallowed": 0,
    }
    recordings: list[dict[str, Any]] = []
    sources: set[str] = set()
    servers: set[str] = set()
    requester_types: set[str] = set()

    for row in rows:
        requester = str(row.get("requester") or "").strip().lower()
        if not requester or requester not in allowed_req_set:
            excluded["requester_not_allowed"] += 1
            continue
        match_status = str(row.get("match_status") or "no_result").strip()
        response_source = str(row.get("response_source") or "none").strip()
        raw_server = str(row.get("mcp_server") or "").strip()
        server = normalize_mcp_server_name(raw_server)
        tool = str(row.get("mcp_tool") or "").strip()
        sensitive = bool(row.get("sensitive", False))
        raw_result = row.get("tool_result")
        raw_args = row.get("tool_arguments")
        req_type = str(row.get("requester_type") or "UNKNOWN").strip() or "UNKNOWN"

        if match_status == "ambiguous":
            excluded["ambiguous"] += 1
            continue
        if match_status == "truncated":
            excluded["truncated"] += 1
            continue
        if match_status not in ("unique", "echo_only") or response_source not in ("gateway_span", "echo") or raw_result is None:
            excluded["no_result"] += 1
            continue
        if sensitive:
            excluded["sensitive"] += 1
            continue
        if (server, tool) not in allowed_tools:
            excluded["not_in_read_only_tools"] += 1
            continue
        if response_source == "echo" and not allow_echo:
            excluded["echo_disallowed"] += 1
            continue
        if response_source == "gateway_span":
            if raw_server not in allowed and server not in allowed_normalized:
                raise CassetteGovernanceError(
                    f"MCP service {raw_server!r} is not in suite owner's allowed_services; refusing cassette extraction"
                )

        # Redact and scrub PII before hashing canonical arguments and storing result.
        if isinstance(raw_args, str):
            try:
                parsed_args = json.loads(raw_args) if raw_args.strip() else {}
            except json.JSONDecodeError:
                parsed_args = raw_args
        else:
            parsed_args = raw_args if raw_args is not None else {}
        clean_args = _sanitize_value(parsed_args)
        clean_result = sanitize_text(str(raw_result))
        args_sha = canonical_args_sha256(clean_args)

        recordings.append({
            "server": server,
            "tool": tool,
            "args_sha": args_sha,
            "arguments": json.loads(canonicalize_args(clean_args)),
            "result": clean_result,
            "is_error": bool(row.get("echo_error", False)),
            "response_source": response_source,
        })
        sources.add(response_source)
        requester_types.add(req_type)
        if server:
            servers.add(server)

    if not recordings:
        raise CassetteGovernanceError(f"no replayable MCP calls survived extraction filters ({excluded})")

    ts = _utc_now(now)
    expires = ts + timedelta(days=retention_days)
    source_label = _cassette_source_label(sources)

    doc = {
        "schema": CASSETTE_SCHEMA,
        "created_at": ts.isoformat().replace("+00:00", "Z"),
        "expires_at": expires.isoformat().replace("+00:00", "Z"),
        "source": source_label,
        "servers": sorted(servers),
        "requester_types": sorted(requester_types),
        "recordings": recordings,
    }
    serialized = json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"

    scanner = secret_scanner or scan_for_secrets_no_verify
    findings = scanner(serialized)
    if findings:
        raise CassetteSecretError(f"secret(s) survived redaction ({', '.join(findings)}); cassette not written")

    payload_bytes = serialized.encode("utf-8")
    digest = hashlib.sha256(payload_bytes).hexdigest()
    cassettes_dir.mkdir(parents=True, exist_ok=True)
    target = _safe_cassette_path(cassettes_dir, digest)
    tmp = target.with_suffix(".json.tmp")
    tmp.write_bytes(payload_bytes)
    os.chmod(tmp, 0o644)
    tmp.replace(target)

    return ExtractionResult(
        cassette_sha256=digest,
        cassette_path=target,
        source=source_label,
        servers=tuple(sorted(servers)),
        kept_calls=len(recordings),
        excluded_counts=excluded,
        expires_at=doc["expires_at"],
    )


def load_cassette_for_task(
    cassettes_dir: Path,
    sha256: str,
    *,
    now: datetime | None = None,
) -> tuple[dict[str, Any] | None, str]:
    """Load and verify a cassette by SHA-256 hash.

    Returns ``(doc, "ok")`` when valid and unexpired, or ``(None, "cassette_expired")`` when missing
    or past ``expires_at`` (never fabricates). Raises ValueError on hash mismatch/tampering.
    """
    target = _safe_cassette_path(cassettes_dir, sha256)
    if not target.is_file():
        return None, "cassette_expired"
    raw = target.read_bytes()
    actual = hashlib.sha256(raw).hexdigest()
    if actual != sha256:
        raise ValueError(f"cassette integrity mismatch for {sha256}: actual {actual}")
    doc = json.loads(raw.decode("utf-8"))
    exp = _parse_iso_utc(doc.get("expires_at"))
    if exp is None or _utc_now(now) > exp:
        return None, "cassette_expired"
    return doc, "ok"


def purge_expired_cassettes(
    cassettes_dir: Path,
    *,
    now: datetime | None = None,
    dry_run: bool = False,
) -> list[str]:
    """Delete expired or malformed cassettes and `<sha256>.json.tmp` leftovers at least 30 days old.

    Returns purged cassette SHA-256s and stale temporary filenames. A read failure leaves the file
    in place and fails maintenance after the other files have been checked.
    """
    if not cassettes_dir.exists():
        return []
    if cassettes_dir.is_symlink() or not cassettes_dir.is_dir():
        raise ValueError(f"cassettes_dir must be a real directory: {cassettes_dir}")
    cutoff = _utc_now(now)
    stale_tmp_cutoff = cutoff - timedelta(days=CASSETTE_RETENTION_DAYS)
    purged: list[str] = []
    read_errors = 0
    for path in sorted(cassettes_dir.glob("*.json")):
        if path.is_symlink() or not path.is_file():
            continue
        stem = path.stem
        if not CASSETTE_SHA_RE.fullmatch(stem):
            continue
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            exp = _parse_iso_utc(doc.get("expires_at")) if isinstance(doc, dict) else None
        except OSError:
            read_errors += 1
            continue
        except (ValueError, OverflowError, RecursionError):
            exp = None
        if exp is None or exp <= cutoff:
            if not dry_run:
                path.unlink(missing_ok=True)
            purged.append(stem)
    for tmp in sorted(cassettes_dir.glob("*.json.tmp")):
        if not CASSETTE_SHA_RE.fullmatch(tmp.name.removesuffix(".json.tmp")):
            continue
        if tmp.is_symlink() or not tmp.is_file():
            continue
        mtime = datetime.fromtimestamp(tmp.stat().st_mtime, tz=timezone.utc)
        if mtime <= stale_tmp_cutoff:
            if not dry_run:
                tmp.unlink(missing_ok=True)
            purged.append(tmp.name)
    if read_errors:
        raise OSError(f"MCP cassette retention could not read {read_errors} file(s). Those files were kept.")
    return purged


_THREE_PART_VIEW_RE = re.compile(r"^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$")


def read_session_mcp_calls(spark, view: str, session_id: str) -> list[dict[str, Any]]:
    """Read one coding-agent session's rows from `<catalog>.cap_traces.agent_mcp_calls` in turn order."""
    if not _THREE_PART_VIEW_RE.fullmatch(view.strip()):
        raise ValueError(f"view must be a plain three-part UC view name, got {view!r}")
    rows = spark.sql(
        f"SELECT requester, requester_type, mcp_server, mcp_tool, tool_arguments, tool_result, "
        f"match_status, response_source, sensitive, echo_error "
        f"FROM {view.strip()} WHERE client_session_id = :sid ORDER BY time ASC, tool_call_id ASC",
        args={"sid": session_id},
    ).collect()
    return [r.asDict(recursive=True) if hasattr(r, "asDict") else dict(r) for r in rows]


def main(argv: Sequence[str] | None = None) -> None:
    """CLI entry point to extract one governed cassette from `<catalog>.cap_traces.agent_mcp_calls`."""
    p = argparse.ArgumentParser(description="Extract a governed MCP replay cassette from cap_traces.agent_mcp_calls.")
    p.add_argument("--view", required=True, help="Three-part UC view name (<catalog>.cap_traces.agent_mcp_calls)")
    p.add_argument("--session-id", required=True, help="client_session_id to record")
    p.add_argument("--profile", required=True, help="Suite profile YAML carrying mcp_read_only_tools")
    p.add_argument("--allowed-services", required=True, help="Comma-separated UC gateway MCP services the suite owner may read (empty string for none)")
    p.add_argument("--requesters", required=True, help="Required non-empty comma-separated requester allowlist (sessions from other requesters are excluded)")
    p.add_argument("--cassettes-dir", required=True, help="Target volume directory (/Volumes/<catalog>/cap_evals/mcp_cassettes)")
    p.add_argument("--no-echo", action="store_true", help="Exclude echo-tier calls (require gateway_span only)")
    a = p.parse_args(argv)

    from cap_harbor import plain_yaml
    import yaml

    prof_path = Path(a.profile)
    prof_text = prof_path.read_text(encoding="utf-8")
    if probs := plain_yaml.problems(prof_text):
        raise ValueError(f"{prof_path.name}: not plain YAML: {'; '.join(probs)}")
    profile = yaml.safe_load(prof_text) or {}
    if not isinstance(profile, dict) or not isinstance(profile.get("mcp_read_only_tools"), list):
        raise ValueError(f"{prof_path.name}: mcp_read_only_tools must be a list of '<service-slug>.<tool>' entries")
    allowed = [s.strip() for s in a.allowed_services.split(",") if s.strip()]
    requesters = [r.strip() for r in a.requesters.split(",") if r.strip()]
    if not requesters:
        raise ValueError("--requesters must contain at least one requester")

    from pyspark.sql import SparkSession

    spark = SparkSession.builder.getOrCreate()
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    rows = read_session_mcp_calls(spark, a.view, a.session_id)
    res = extract_cassette(
        rows,
        Path(a.cassettes_dir),
        allowed_services=allowed,
        read_only_tools=profile["mcp_read_only_tools"],
        allowed_requesters=requesters,
        allow_echo=not a.no_echo,
    )
    print(json.dumps({
        "cassette_sha256": res.cassette_sha256,
        "cassette_path": str(res.cassette_path),
        "source": res.source,
        "servers": list(res.servers),
        "kept_calls": res.kept_calls,
        "excluded_counts": res.excluded_counts,
        "expires_at": res.expires_at,
    }, sort_keys=True))


if __name__ == "__main__":
    main()
