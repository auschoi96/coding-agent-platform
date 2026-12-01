"""Fail-closed input-fingerprint guard for Harbor excluded-trial resumes (`rerun_excluded`, III-5).

Persists `<job_dir>/resume_fingerprint.json` ONLY on the first run's post-Harbor pass
and verifies it fail-closed before `harbor job resume` re-runs excluded trials.
Never creates a missing fingerprint on the resume path. Refuses fail-closed (ValueError)
if the fingerprint file is missing, corrupt/invalid JSON, missing required keys, has a
corrupt digest, or if any input field differs — naming every changed field.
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
    "arm_config",
    "skills",
    "image_schema",
    "kit_commit",
    "shipped_components",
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


def _normalize_json_value(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(k): _normalize_json_value(value[k]) for k in sorted(value)}
    if isinstance(value, (list, tuple)):
        return [_normalize_json_value(x) for x in value]
    if isinstance(value, Path):
        return value.as_posix()
    return value


def _normalize_arm_config(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return {str(k): _normalize_json_value(value[k]) for k in sorted(value)}
    return {}


def _normalize_skills(value: Any) -> list[dict[str, str] | str]:
    if value is None:
        return []
    items = value if isinstance(value, (list, tuple)) else [value]
    out: list[dict[str, str] | str] = []
    for item in items:
        if isinstance(item, dict):
            out.append({"path": str(item.get("path", "")), "sha256": str(item.get("sha256", ""))})
        else:
            out.append(str(item))
    return out


def skill_entries(skill_dirs: list[Path] | tuple[Path, ...], skills_root: Path | None = None) -> list[dict[str, str]]:
    """Return relative path and deterministic SHA-256 content digest for each skill directory."""
    entries: list[dict[str, str]] = []
    root_resolved = skills_root.resolve() if skills_root is not None else None
    for d in skill_dirs:
        if root_resolved is not None:
            try:
                rel = d.resolve().relative_to(root_resolved).as_posix()
            except ValueError:
                rel = d.as_posix()
        else:
            rel = d.as_posix()
        h = hashlib.sha256()
        if d.is_dir():
            for f in sorted((x for x in d.rglob("*") if x.is_file()), key=lambda p: p.relative_to(d).as_posix()):
                h.update(f.relative_to(d).as_posix().encode("utf-8") + b"\0" + f.read_bytes() + b"\0")
        elif d.is_file():
            h.update(d.name.encode("utf-8") + b"\0" + d.read_bytes() + b"\0")
        entries.append({"path": rel, "sha256": h.hexdigest()})
    return entries


def build_fingerprint_payload(
    *,
    suite: str | None,
    task_checksums: dict[str, str] | list[str] | None,
    arm_config: dict[str, Any] | None,
    skills: list[dict[str, str] | str] | tuple[dict[str, str] | str, ...] | None,
    image_schema: str | None,
    kit_commit: str | None,
    shipped_components: str | None,
    attempts: int,
) -> dict[str, Any]:
    """Build a canonical, JSON-serializable payload over all excluded-trial resume-guard inputs."""
    return {
        "suite": suite or "",
        "task_checksums": _normalize_task_checksums(task_checksums),
        "arm_config": _normalize_arm_config(arm_config),
        "skills": _normalize_skills(skills),
        "image_schema": image_schema or "",
        "kit_commit": kit_commit or "",
        "shipped_components": shipped_components or "",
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
    """Verify `<job_dir>/resume_fingerprint.json` against `expected_payload` before `rerun_excluded` resume.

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
        changed: list[str] = []
        for k in REQUIRED_FIELDS:
            old_v = stored_inputs.get(k)
            new_v = expected_payload.get(k)
            if old_v != new_v:
                if k == "arm_config" and isinstance(old_v, dict) and isinstance(new_v, dict):
                    sub_keys = sorted(set(old_v) | set(new_v))
                    sub_changed = [f"arm_config.{sk}" for sk in sub_keys if old_v.get(sk) != new_v.get(sk)]
                    changed.extend(sub_changed or ["arm_config"])
                else:
                    changed.append(k)
        changed_label = ", ".join(changed) if changed else "unknown"
        raise ValueError(
            f"refusing resume: input fingerprint mismatch for {job_dir}; "
            f"changed fields: {changed_label} "
            f"(expected {expected_digest[:12]}, stored {stored_digest[:12]})"
        )

    return expected_digest
