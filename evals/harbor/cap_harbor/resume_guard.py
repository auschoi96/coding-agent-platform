"""Fail-closed input-fingerprint guard for Harbor job resumes (III-5).

Persists `<job_dir>/resume_fingerprint.json` when a Harbor job starts and
verifies it before `harbor job resume` runs. Refuses fail-closed (ValueError)
if the fingerprint file is missing, corrupt/invalid JSON, missing required
keys, or if any input field differs — naming every changed field.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

FINGERPRINT_FILENAME = "resume_fingerprint.json"
REQUIRED_FIELDS: tuple[str, ...] = (
    "suite",
    "task_checksums",
    "agent",
    "model",
    "variant",
    "skills",
    "mcp_servers",
    "arms",
    "attempts",
)


def _normalize_task_checksums(value: Any) -> dict[str, str] | list[str]:
    if value is None:
        return {}
    if isinstance(value, dict):
        return {str(k): str(v) for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))}
    if isinstance(value, (list, tuple, set)):
        return sorted(str(x) for x in value)
    return {"value": str(value)}


def _normalize_str_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(x) for x in value]
    return [str(value)]


def _normalize_arms(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        out: list[Any] = []
        for item in value:
            if isinstance(item, dict):
                out.append({str(k): item[k] for k in sorted(item)})
            elif hasattr(item, "__dict__"):
                d = {
                    k: (list(v) if isinstance(v, tuple) else v)
                    for k, v in vars(item).items()
                }
                out.append({str(k): d[k] for k in sorted(d)})
            else:
                out.append(str(item))
        return out
    return [str(value)]


def build_fingerprint_payload(
    *,
    suite: str | None,
    task_checksums: dict[str, str] | list[str] | None,
    agent: str,
    model: str,
    variant: str | None,
    skills: list[str] | tuple[str, ...] | None,
    mcp_servers: list[str] | tuple[str, ...] | None,
    arms: list[Any] | tuple[Any, ...] | None,
    attempts: int,
) -> dict[str, Any]:
    """Build a canonical, JSON-serializable payload over all 9 required resume-guard inputs."""
    return {
        "suite": suite or "",
        "task_checksums": _normalize_task_checksums(task_checksums),
        "agent": str(agent),
        "model": str(model),
        "variant": variant or "",
        "skills": _normalize_str_list(skills),
        "mcp_servers": _normalize_str_list(mcp_servers),
        "arms": _normalize_arms(arms),
        "attempts": int(attempts),
    }


def compute_fingerprint(payload: dict[str, Any]) -> str:
    """Compute a deterministic canonical SHA-256 hex digest of `payload`."""
    missing = [k for k in REQUIRED_FIELDS if k not in payload]
    if missing:
        raise ValueError(f"resume fingerprint payload missing required keys: {', '.join(missing)}")
    canonical = json.dumps({k: payload[k] for k in REQUIRED_FIELDS}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def task_checksums_from_job_dir(job_dir: Path) -> dict[str, str]:
    """Best-effort deterministic extraction of task checksums from `<job_dir>/lock.json` or trial `result.json`."""
    checksums: dict[str, str] = {}
    lock_path = job_dir / "lock.json"
    if lock_path.is_file():
        try:
            lock_data = json.loads(lock_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            lock_data = {}
        if isinstance(lock_data, dict):
            raw_tasks = lock_data.get("tasks")
            if isinstance(raw_tasks, dict):
                for name, meta in raw_tasks.items():
                    if isinstance(meta, dict) and meta.get("checksum"):
                        checksums[str(name)] = str(meta["checksum"])
                    elif isinstance(meta, str):
                        checksums[str(name)] = meta
            raw_trials = lock_data.get("trials")
            if isinstance(raw_trials, list):
                for item in raw_trials:
                    if isinstance(item, dict) and item.get("task_name") and item.get("task_checksum"):
                        checksums[str(item["task_name"])] = str(item["task_checksum"])
    if not checksums and job_dir.is_dir():
        for res_path in sorted(job_dir.glob("*/result.json")):
            try:
                res = json.loads(res_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(res, dict):
                continue
            task_name = res.get("task_name")
            task_checksum = res.get("task_checksum")
            if not task_checksum and isinstance(res.get("task_id"), dict):
                task_checksum = res["task_id"].get("checksum")
            if task_name and task_checksum:
                checksums[str(task_name)] = str(task_checksum)
    return {k: checksums[k] for k in sorted(checksums)}


def write_fingerprint(job_dir: Path, payload: dict[str, Any]) -> Path:
    """Persist `<job_dir>/resume_fingerprint.json` with schema, digest, and canonical inputs."""
    digest = compute_fingerprint(payload)
    out_path = job_dir / FINGERPRINT_FILENAME
    body = {
        "schema": 1,
        "fingerprint": digest,
        "inputs": {k: payload[k] for k in REQUIRED_FIELDS},
    }
    out_path.write_text(json.dumps(body, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return out_path


def verify_resume_fingerprint(job_dir: Path, expected_payload: dict[str, Any]) -> str:
    """Verify `<job_dir>/resume_fingerprint.json` against `expected_payload`.

    Raises ValueError (fail-closed) if the file is missing, corrupt JSON, missing required
    keys, has a mismatched internal digest, or differs on any input field (naming every
    changed field in the error message).
    """
    fp_path = job_dir / FINGERPRINT_FILENAME
    if not fp_path.is_file():
        raise ValueError(f"refusing resume: {fp_path} is missing")

    try:
        raw = json.loads(fp_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"refusing resume: {fp_path} is corrupt or invalid JSON ({exc})") from None

    if not isinstance(raw, dict):
        raise ValueError(f"refusing resume: {fp_path} must be a JSON object")

    stored_digest = raw.get("fingerprint")
    stored_inputs = raw.get("inputs")
    if not isinstance(stored_digest, str) or not stored_digest:
        raise ValueError(f"refusing resume: {fp_path} is missing required key 'fingerprint'")
    if not isinstance(stored_inputs, dict):
        raise ValueError(f"refusing resume: {fp_path} is missing required key 'inputs'")

    missing_keys = [k for k in REQUIRED_FIELDS if k not in stored_inputs]
    if missing_keys:
        raise ValueError(
            f"refusing resume: {fp_path} is missing required input keys: {', '.join(missing_keys)}"
        )

    recomputed_stored = compute_fingerprint(stored_inputs)
    if recomputed_stored != stored_digest:
        raise ValueError(
            f"refusing resume: {fp_path} has corrupt fingerprint digest "
            f"(stored {stored_digest}, computed {recomputed_stored})"
        )

    expected_digest = compute_fingerprint(expected_payload)
    if expected_digest != stored_digest:
        changed = [k for k in REQUIRED_FIELDS if stored_inputs.get(k) != expected_payload.get(k)]
        changed_label = ", ".join(changed) if changed else "unknown"
        raise ValueError(
            f"refusing resume: input fingerprint mismatch for {job_dir}; "
            f"changed fields: {changed_label} "
            f"(expected {expected_digest[:12]}, stored {stored_digest[:12]})"
        )

    return expected_digest
