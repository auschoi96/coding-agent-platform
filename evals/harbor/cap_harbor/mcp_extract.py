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

import hashlib
import json
import os
import re
import subprocess
import tempfile
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

from cap_harbor import integrity
from cap_harbor.mcp_replay import canonical_args_sha256, canonicalize_args

CASSETTE_SCHEMA = "cap_mcp_cassette/1"
CASSETTE_RETENTION_DAYS = 30
CASSETTE_SHA_RE = re.compile(r"^[0-9a-f]{64}$")

# Hard-excluded write / mutating / administrative tool verbs (token boundary aware).
_MUTATING_TOOL_RE = re.compile(
    r"(?:^|[_./-])("
    r"create|write|update|upsert|delete|remove|drop|truncate|insert|merge|put|post|patch|alter|"
    r"grant|revoke|approve|apply|publish|deploy|submit|cancel|kill|terminate|restart|start|stop|"
    r"set|add|send|trigger|execute_dml|run_command|mutate|modify|edit|purge|reset|rotate"
    r")(?:$|[_./-])",
    re.IGNORECASE,
)

# Deterministic PII scrub patterns (applied after integrity.redact).
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_SSN_RE = re.compile(r"\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b")
_PHONE_RE = re.compile(r"(?<!\w)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}(?!\w)")
_CC_CANDIDATE_RE = re.compile(r"(?<!\d)(?:\d[ -]?){13,19}(?!\d)")


class CassetteGovernanceError(ValueError):
    """Raised when a recording violates visibility or governance rules."""


class CassetteSecretError(ValueError):
    """Raised when detect-secrets --no-verify finds a surviving secret after redaction (fail closed)."""


def is_mutating_tool(tool_name: str) -> bool:
    """True when an MCP tool name looks mutating/write-capable and must be excluded from replay."""
    name = (tool_name or "").strip()
    if not name:
        return True
    return bool(_MUTATING_TOOL_RE.search(name))


def _luhn_valid(digits: str) -> bool:
    if not (13 <= len(digits) <= 19) or not digits.isdigit():
        return False
    total = 0
    for idx, ch in enumerate(reversed(digits)):
        d = ord(ch) - 48
        if idx % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return total % 10 == 0


def scrub_pii(text: str) -> str:
    """Deterministic PII scrub (emails, SSNs, Luhn credit cards, US phone numbers)."""
    out = _EMAIL_RE.sub("[email-redacted]", text)
    out = _SSN_RE.sub("[ssn-redacted]", out)

    def _replace_cc(match: re.Match[str]) -> str:
        raw = match.group(0)
        digits = re.sub(r"[^0-9]", "", raw)
        return "[cc-redacted]" if _luhn_valid(digits) else raw

    out = _CC_CANDIDATE_RE.sub(_replace_cc, out)
    out = _PHONE_RE.sub("[phone-redacted]", out)
    return out


def sanitize_text(text: str) -> str:
    """Apply integrity.redact followed by deterministic PII scrubbing."""
    return scrub_pii(integrity.redact(text))


def _sanitize_value(value: Any) -> Any:
    if isinstance(value, str):
        return sanitize_text(value)
    if isinstance(value, dict):
        return {sanitize_text(str(k)): _sanitize_value(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_sanitize_value(v) for v in value]
    return value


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
    allowed_services: Iterable[str] | None = None,
    allow_echo: bool = True,
    retention_days: int = CASSETTE_RETENTION_DAYS,
    now: datetime | None = None,
    secret_scanner: Callable[[str], list[str]] | None = None,
) -> ExtractionResult:
    """Extract a governed, redacted, secret-scanned MCP replay cassette from `agent_mcp_calls` rows.

    Writes `<cassettes_dir>/<sha256>.json` atomically and returns its SHA-256 reference for `task.toml`.
    """
    if retention_days < 1 or retention_days > CASSETTE_RETENTION_DAYS:
        raise ValueError(f"retention_days must be between 1 and {CASSETTE_RETENTION_DAYS}, got {retention_days}")

    allowed = {s.strip() for s in (allowed_services or []) if s and s.strip()}
    excluded: dict[str, int] = {
        "ambiguous": 0,
        "no_result": 0,
        "truncated": 0,
        "sensitive": 0,
        "mutating_tool": 0,
        "echo_disallowed": 0,
    }
    recordings: list[dict[str, Any]] = []
    sources: set[str] = set()
    servers: set[str] = set()

    for row in rows:
        match_status = str(row.get("match_status") or "no_result").strip()
        response_source = str(row.get("response_source") or "none").strip()
        server = str(row.get("mcp_server") or "").strip()
        tool = str(row.get("mcp_tool") or "").strip()
        sensitive = bool(row.get("sensitive", False))
        raw_result = row.get("tool_result")
        raw_args = row.get("tool_arguments")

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
        if is_mutating_tool(tool):
            excluded["mutating_tool"] += 1
            continue
        if response_source == "echo" and not allow_echo:
            excluded["echo_disallowed"] += 1
            continue
        if response_source == "gateway_span":
            if allowed_services is not None and server not in allowed:
                raise CassetteGovernanceError(
                    f"MCP service {server!r} is not in suite owner's allowed_services; refusing cassette extraction"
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
    """Delete cassettes in `<cassettes_dir>` whose `expires_at <= now`. Returns purged SHA-256s."""
    if not cassettes_dir.exists():
        return []
    if cassettes_dir.is_symlink() or not cassettes_dir.is_dir():
        raise ValueError(f"cassettes_dir must be a real directory: {cassettes_dir}")
    cutoff = _utc_now(now)
    purged: list[str] = []
    for path in sorted(cassettes_dir.glob("*.json")):
        if path.is_symlink() or not path.is_file():
            continue
        stem = path.stem
        if not CASSETTE_SHA_RE.fullmatch(stem):
            continue
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            exp = _parse_iso_utc(doc.get("expires_at"))
        except Exception:  # noqa: BLE001 - unreadable/malformed cassette is treated as expired
            exp = None
        if exp is None or exp <= cutoff:
            if not dry_run:
                path.unlink(missing_ok=True)
            purged.append(stem)
    return purged
