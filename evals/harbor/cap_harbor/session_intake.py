"""Session intake, ATIF-v1.7 converters, volume storage, delete, and 30-day retention (S2).

Normalizes example coding-agent sessions from five sources into schema-valid ATIF trajectories:
- Claude Code JSONL (`convert_claude_code`) and Codex rollout JSONL (`convert_codex`) delegate directly to Harbor's private
  `_convert_events_to_trajectory` helpers pinned at commit `3cb627394b95d3ae605f31e0d694edf508cf4b7b` (`bundles/evals/resources/jobs.yml`).
  `test_session_intake.py` pins those signatures and behavior so any Harbor bump fails loudly.
- MLflow 3 trace export JSON (`convert_mlflow`), `cap_traces.agent_turns` rows (`convert_agent_turns`), and one-way imports from
  `cap_evals.session_review` (`convert_session_review`) use thin adapters emitting validated ATIF-v1.7 dicts.

Privacy & redaction boundary:
- `integrity.redact()` removes **credentials, not personal data**. Personal data in stored sessions is governed by Unity Catalog
  access control (`benchmark_sessions` / `benchmark_examples` restricted to catalog admins and `cap-eval`), on-demand delete
  (`delete_example`, which removes volume files and clears `notes` and `source_session_id` to None), and 30-day post-adoption retention
  (`mark_adopted`, `find_expired`, `purge_expired`).
- **Retention enforcement (S5b):** Job `cap-benchmark-retention` (`bundles/evals/resources/jobs.yml`, daily, always `UNPAUSED`) runs
  `session_intake.py --volume ... --table ...` as `cap-eval`, calling `purge_table_expired()` (deletes volume files first, then updates
  the Delta row to `active = false`, `notes = NULL`, `source_session_id = NULL`, `deleted_by = 'retention'`).
- Delta table history retains prior row versions until `VACUUM` (7 days by default); running `VACUUM` after retention is a follow-up.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

HARBOR_PIN_COMMIT = "3cb627394b95d3ae605f31e0d694edf508cf4b7b"
ATIF_SCHEMA_VERSION = "ATIF-v1.7"
SOURCE_KINDS = ("claude_code", "codex", "mlflow", "agent_turns", "session_review")
LABELS = ("good", "bad", "partly")
RETENTION_DAYS = 30
EXAMPLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TABLE_NAME_RE = re.compile(r"^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){2}$")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _utc_now(now: datetime | None = None) -> datetime:
    dt = now or datetime.now(timezone.utc)
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _parse_dt(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return _utc_now(value)
    if isinstance(value, str) and value.strip():
        s = value.strip()
        if s.endswith(" UTC"):
            s = s[:-4] + "+00:00"
        elif s.endswith("Z"):
            s = s[:-1] + "+00:00"
        try:
            return _utc_now(datetime.fromisoformat(s))
        except ValueError:
            return None
    return None


def _iso(value: Any) -> str | None:
    dt = _parse_dt(value)
    return dt.isoformat() if dt is not None else None


def _parse_args(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {"raw": raw}
        except json.JSONDecodeError:
            return {"raw": raw}
    return {}


def _str_or_empty(val: Any) -> str:
    return "" if val is None else str(val)


def _redact(text: str) -> str:
    """Lazy import so `cap_kit_evals.run()` can execute this script for retention without `evals/harbor` on `sys.path`."""
    from cap_harbor.integrity import redact

    return redact(text)


def redact_credentials(obj: Any) -> Any:
    """Recursively apply `integrity.redact()` to strings (values and dict keys). Removes credentials only, not personal data."""
    if isinstance(obj, str):
        return _redact(obj)
    if isinstance(obj, dict):
        return {(_redact(k) if isinstance(k, str) else k): redact_credentials(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [redact_credentials(v) for v in obj]
    return obj


def _finalize(trajectory: Any) -> dict[str, Any]:
    from harbor.models.trajectories import Trajectory

    validated = trajectory if isinstance(trajectory, Trajectory) else Trajectory.model_validate(trajectory)
    scrubbed = redact_credentials(validated.model_dump(mode="json", exclude_none=True))
    Trajectory.model_validate(scrubbed)
    return scrubbed


def _stage_session_dir(path: Path, tmp: Path) -> Path:
    if not path.exists():
        raise ValueError(f"session path not found: {path}")
    if path.is_dir():
        return path
    tmp.mkdir(parents=True, exist_ok=True)
    shutil.copy2(path, tmp / path.name)
    return tmp


def convert_claude_code(path: Path) -> dict[str, Any]:
    """Convert Claude Code JSONL (file or session dir with `subagents/*.jsonl`) via Harbor's pinned converter."""
    from harbor.agents.installed.claude_code import ClaudeCode

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        session_dir = _stage_session_dir(Path(path), tmp / "session")
        logs_dir = tmp / "logs"
        logs_dir.mkdir()
        try:
            traj = ClaudeCode(logs_dir=logs_dir)._convert_events_to_trajectory(session_dir, logs_dir=logs_dir)
        except (AttributeError, UnicodeDecodeError, ValueError, OSError) as e:
            raise ValueError(f"failed to parse Claude Code session {path}: {e}") from None
    if traj is None or not traj.steps:
        raise ValueError(f"no Claude Code trajectory events found in {path}")
    return _finalize(traj)


def convert_codex(path: Path) -> dict[str, Any]:
    """Convert Codex rollout JSONL (file or session dir) via Harbor's pinned converter."""
    from harbor.agents.installed.codex import Codex

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        session_dir = _stage_session_dir(Path(path), tmp / "session")
        logs_dir = tmp / "logs"
        logs_dir.mkdir()
        try:
            traj = Codex(logs_dir=logs_dir)._convert_events_to_trajectory(session_dir)
        except (AttributeError, UnicodeDecodeError, ValueError, OSError) as e:
            raise ValueError(f"failed to parse Codex rollout {path}: {e}") from None
    if traj is None or not traj.steps:
        raise ValueError(f"no Codex rollout events found in {path}")
    return _finalize(traj)


def _attach_observation(step: dict[str, Any], source_call_id: str | None, content: str) -> None:
    step.setdefault("observation", {"results": []})["results"].append({"source_call_id": source_call_id, "content": content})


def convert_agent_turns(
    turns: list[dict[str, Any]],
    *,
    session_id: str | None = None,
    harness: str = "unknown",
    agent_version: str = "unknown",
) -> dict[str, Any]:
    """Convert `cap_traces.agent_turns`-shaped dicts (ordered chronologically by `time`) into a validated ATIF-v1.7 trajectory."""
    if not isinstance(turns, list) or not turns or not all(isinstance(t, dict) for t in turns):
        raise ValueError("turns must be a non-empty list of turn dicts")
    indexed = [(i, t, _parse_dt(t.get("time"))) for i, t in enumerate(turns)]
    ordered = [t for _, t, _ in sorted(indexed, key=lambda x: (x[2] is None, x[2] or _EPOCH, x[0]))]

    steps: list[dict[str, Any]] = []
    call_step_by_id: dict[str, dict[str, Any]] = {}
    seen_obs_ids: set[str] = set()
    inferred_sid = session_id or next((t.get("client_session_id") for t in ordered if t.get("client_session_id") is not None), None)
    inferred_harness = next((t.get("coding_agent") for t in ordered if t.get("coding_agent")), harness) or "unknown"
    inferred_version = next((t.get("agent_version") for t in ordered if t.get("agent_version")), agent_version) or "unknown"

    for turn in ordered:
        ts = _iso(turn.get("time"))
        raw_results = turn.get("tool_results")
        if raw_results is not None and not isinstance(raw_results, list):
            raise ValueError("turn.tool_results must be a list")
        orphan_results: list[dict[str, Any]] = []
        for r in raw_results or []:
            if not isinstance(r, dict):
                raise ValueError("tool_results entries must be dicts")
            rid = None if r.get("id") is None else str(r["id"])
            content = _str_or_empty(r.get("response"))
            if rid and rid in call_step_by_id:
                if rid not in seen_obs_ids:
                    seen_obs_ids.add(rid)
                    _attach_observation(call_step_by_id[rid], rid, content)
            else:
                orphan_results.append({"source_call_id": None, "content": content})

        raw_prompt = turn.get("prompt")
        if raw_prompt is not None and not isinstance(raw_prompt, str):
            raise ValueError("turn.prompt must be a string or None")
        prompt = (raw_prompt or "").strip()
        if prompt:
            step: dict[str, Any] = {"step_id": len(steps) + 1, "source": "user", "message": prompt}
            if ts:
                step["timestamp"] = ts
            if orphan_results:
                step["observation"] = {"results": orphan_results}
            steps.append(step)
        elif orphan_results:
            step = {"step_id": len(steps) + 1, "source": "user", "message": "", "observation": {"results": orphan_results}}
            if ts:
                step["timestamp"] = ts
            steps.append(step)

        raw_calls = turn.get("tool_calls")
        if raw_calls is not None and not isinstance(raw_calls, list):
            raise ValueError("turn.tool_calls must be a list")
        tcalls = []
        for i, c in enumerate(raw_calls or [], 1):
            if not isinstance(c, dict):
                raise ValueError("tool_calls entries must be dicts")
            tcalls.append({
                "tool_call_id": str(c.get("id") if c.get("id") is not None else f"call_{len(steps) + 1}_{i}"),
                "function_name": str(c.get("name") or "unknown"),
                "arguments": _parse_args(c.get("arguments")),
            })
        raw_reply = turn.get("reply")
        if raw_reply is not None and not isinstance(raw_reply, str):
            raise ValueError("turn.reply must be a string or None")
        reply = (raw_reply or "").strip()
        if reply or tcalls:
            step = {"step_id": len(steps) + 1, "source": "agent", "message": reply}
            if ts:
                step["timestamp"] = ts
            if turn.get("destination_model"):
                step["model_name"] = str(turn["destination_model"])
            if tcalls:
                step["tool_calls"] = tcalls
                for tc in tcalls:
                    call_step_by_id[tc["tool_call_id"]] = step
            steps.append(step)

    if not steps:
        raise ValueError("no ATIF steps could be extracted from turns")
    return _finalize({
        "schema_version": ATIF_SCHEMA_VERSION,
        "session_id": str(inferred_sid) if inferred_sid is not None else "agent-turns",
        "agent": {"name": str(inferred_harness), "version": str(inferred_version)},
        "steps": steps,
    })


def convert_session_review(record: dict[str, Any]) -> dict[str, Any]:
    """One-way import from a `cap_evals.session_review` record (`inputs.transcript` -> ATIF-v1.7)."""
    inputs = record.get("inputs") if isinstance(record, dict) else None
    if not isinstance(inputs, dict):
        raise ValueError("session_review record must have an 'inputs' mapping")
    transcript = inputs.get("transcript") or []
    if not isinstance(transcript, list):
        raise ValueError("session_review inputs.transcript must be a list")
    turns = [t for t in transcript if isinstance(t, dict) and "skipped_turns" not in t]
    return convert_agent_turns(
        turns,
        session_id=None if inputs.get("session_id") is None else str(inputs["session_id"]),
        harness=str(inputs.get("harness") or "unknown"),
        agent_version=str(inputs.get("agent_version") or "unknown"),
    )


def _mlflow_messages(raw: Any) -> list[dict[str, Any]]:
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return []
    return [m for m in raw if isinstance(m, dict)] if isinstance(raw, list) else []


def _text_from_parts(msg: dict[str, Any]) -> str:
    if isinstance(msg.get("content"), str):
        return msg["content"]
    parts = msg.get("parts") if isinstance(msg.get("parts"), list) else []
    return "\n".join(_str_or_empty(p.get("content")) for p in parts if isinstance(p, dict) and p.get("type") == "text")


def _span_sort_key(span: dict[str, Any], idx: int) -> tuple[float, int]:
    raw = span.get("start_time_unix_nano")
    if raw is None:
        raw = span.get("start_time")
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return (float(raw), idx)
    if isinstance(raw, str):
        try:
            return (float(raw), idx)
        except ValueError:
            if (dt := _parse_dt(raw)) is not None:
                return (dt.timestamp() * 1e9, idx)
    return (0.0, idx)


def convert_mlflow(trace: dict[str, Any]) -> dict[str, Any]:
    """Convert an MLflow 3 trace export dict (`info`, `data.spans`) into a validated ATIF-v1.7 trajectory."""
    if not isinstance(trace, dict):
        raise ValueError("MLflow trace must be a dict")
    info = trace.get("info") if isinstance(trace.get("info"), dict) else {}
    spans = (trace.get("data") or {}).get("spans") if isinstance(trace.get("data"), dict) else trace.get("spans")
    if not isinstance(spans, list) or not spans:
        raise ValueError("MLflow trace has no spans")

    ordered = [s for _, s in sorted(((i, s) for i, s in enumerate(spans) if isinstance(s, dict)), key=lambda x: _span_sort_key(x[1], x[0]))]
    steps: list[dict[str, Any]] = []
    call_step_by_id: dict[str, dict[str, Any]] = {}
    seen_obs_ids: set[str] = set()
    seen_user_msgs: set[str] = set()
    first_model: str | None = None

    for span in ordered:
        attrs = span.get("attributes") if isinstance(span.get("attributes"), dict) else {}
        span_model = attrs.get("gen_ai.response.model") or attrs.get("gen_ai.request.model")
        first_model = first_model or span_model
        in_msgs = _mlflow_messages(attrs.get("gen_ai.input.messages"))
        out_msgs = _mlflow_messages(attrs.get("gen_ai.output.messages"))

        for m in in_msgs:
            parts = m.get("parts") if isinstance(m.get("parts"), list) else []
            for p in parts:
                if not isinstance(p, dict) or p.get("type") != "tool_call_response":
                    continue
                rid = None if p.get("id") is None else str(p["id"])
                val = p.get("response") if p.get("response") is not None else p.get("content")
                if rid and rid in call_step_by_id and rid not in seen_obs_ids:
                    seen_obs_ids.add(rid)
                    _attach_observation(call_step_by_id[rid], rid, _str_or_empty(val))
            if m.get("role") == "user":
                text = _text_from_parts(m).strip()
                if text and text not in seen_user_msgs:
                    seen_user_msgs.add(text)
                    steps.append({"step_id": len(steps) + 1, "source": "user", "message": text})

        for m in out_msgs:
            parts = m.get("parts") if isinstance(m.get("parts"), list) else []
            tcalls = [
                {
                    "tool_call_id": str(p.get("id") if p.get("id") is not None else f"call_{len(steps) + 1}_{i}"),
                    "function_name": str(p.get("name") or "unknown"),
                    "arguments": _parse_args(p.get("arguments")),
                }
                for i, p in enumerate(parts, 1) if isinstance(p, dict) and p.get("type") == "tool_call"
            ]
            text = _text_from_parts(m).strip()
            if text or tcalls:
                step: dict[str, Any] = {"step_id": len(steps) + 1, "source": "agent", "message": text}
                if step_model := (span_model or first_model):
                    step["model_name"] = str(step_model)
                if tcalls:
                    step["tool_calls"] = tcalls
                    for tc in tcalls:
                        call_step_by_id[tc["tool_call_id"]] = step
                steps.append(step)

        if not in_msgs and not out_msgs:
            if (inp := span.get("inputs")) is not None:
                text = inp if isinstance(inp, str) else json.dumps(inp, sort_keys=True)
                if text.strip() and text not in seen_user_msgs:
                    seen_user_msgs.add(text)
                    steps.append({"step_id": len(steps) + 1, "source": "user", "message": text})
            if (out := span.get("outputs")) is not None:
                text = out if isinstance(out, str) else json.dumps(out, sort_keys=True)
                if text.strip():
                    steps.append({"step_id": len(steps) + 1, "source": "agent", "message": text})

    if not steps:
        raise ValueError("no ATIF steps could be extracted from MLflow trace")
    tags = info.get("tags") if isinstance(info.get("tags"), dict) else {}
    return _finalize({
        "schema_version": ATIF_SCHEMA_VERSION,
        "session_id": str(info.get("trace_id") or info.get("request_id") or "mlflow-trace"),
        "agent": {"name": str(tags.get("coding_agent") or "mlflow"), "version": str(tags.get("agent_version") or "unknown"),
                  **({"model_name": str(first_model)} if first_model else {})},
        "steps": steps,
    })


def validate_example_id(example_id: str) -> str:
    if not isinstance(example_id, str) or not EXAMPLE_ID_RE.fullmatch(example_id):
        raise ValueError(f"invalid example_id {example_id!r}: expected {EXAMPLE_ID_RE.pattern}")
    return example_id


def example_dir(volume_root: Path, example_id: str) -> Path:
    validate_example_id(example_id)
    raw_root = Path(volume_root)
    if raw_root.is_symlink():
        raise ValueError(f"volume_root must not be a symlink: {volume_root}")
    root = raw_root.resolve()
    candidate = root / example_id
    if candidate.is_symlink():
        raise ValueError(f"example path must not be a symlink: {candidate}")
    target = candidate.resolve()
    if target != candidate or target.parent != root or target.name != example_id:
        raise ValueError(f"example_id {example_id!r} escapes volume root")
    return target


def save_example(
    volume_root: Path,
    example_id: str,
    trajectory: dict[str, Any],
    *,
    source_kind: str,
    label: str,
    source_session_id: str | None = None,
    suite_goal: str = "",
    work_type: str = "",
    notes: str = "",
    created_by: str = "",
    now: datetime | None = None,
) -> dict[str, Any]:
    """Validate, credential-redact, and store `<volume_root>/<example_id>/{trajectory,metadata}.json`; return `benchmark_examples` row."""
    if source_kind not in SOURCE_KINDS:
        raise ValueError(f"source_kind must be one of {SOURCE_KINDS}, got {source_kind!r}")
    if label not in LABELS:
        raise ValueError(f"label must be one of {LABELS}, got {label!r}")
    target = example_dir(volume_root, example_id)

    clean_traj = _finalize(trajectory)
    traj_bytes = (json.dumps(clean_traj, indent=2, sort_keys=True) + "\n").encode("utf-8")
    sha = hashlib.sha256(traj_bytes).hexdigest()
    created_at = _utc_now(now)
    row = {
        "example_id": example_id,
        "source_kind": source_kind,
        "source_session_id": _redact(source_session_id) if source_session_id else None,
        "harness": str((clean_traj.get("agent") or {}).get("name") or "unknown"),
        "label": label,
        "suite_goal": _redact(suite_goal) if suite_goal else "",
        "work_type": work_type or "",
        "notes": _redact(notes) if notes else "",
        "volume_path": str(target),
        "trajectory_sha256": sha,
        "step_count": len(clean_traj.get("steps") or []),
        "created_at": created_at.isoformat(),
        "created_by": created_by or "",
        "adopted_at": None,
        "retention_expires_at": None,
        "active": True,
        "deleted_at": None,
        "deleted_by": None,
    }
    meta_bytes = (json.dumps(row, indent=2, sort_keys=True) + "\n").encode("utf-8")
    target.mkdir(parents=True, exist_ok=False)
    try:
        (target / "trajectory.json").write_bytes(traj_bytes)
        (target / "metadata.json").write_bytes(meta_bytes)
    except Exception:
        shutil.rmtree(target, ignore_errors=True)
        raise
    return row


def mark_adopted(row: dict[str, Any], *, now: datetime | None = None, retention_days: int = RETENTION_DAYS) -> dict[str, Any]:
    """Set `adopted_at` and `retention_expires_at = adopted_at + retention_days` on an active example."""
    if row.get("active") is not True:
        raise ValueError(f"cannot adopt inactive example {row.get('example_id')!r}")
    if isinstance(retention_days, bool) or not isinstance(retention_days, int) or retention_days < 1:
        raise ValueError(f"retention_days must be a positive integer, got {retention_days!r}")
    ts = _utc_now(now)
    return {**row, "adopted_at": ts.isoformat(), "retention_expires_at": (ts + timedelta(days=retention_days)).isoformat()}


def delete_example(
    volume_root: Path,
    row: dict[str, Any],
    *,
    deleted_by: str = "",
    now: datetime | None = None,
) -> dict[str, Any]:
    """Delete `<volume_root>/<example_id>/` (idempotent), mark `active=False`, and clear `notes` and `source_session_id` to None."""
    target = example_dir(volume_root, row["example_id"])
    if target.exists():
        if not target.is_dir():
            raise ValueError(f"expected example directory, found non-directory: {target}")
        shutil.rmtree(target)
    ts = _utc_now(now)
    return {
        **row,
        "active": False,
        "notes": None,
        "source_session_id": None,
        "deleted_at": ts.isoformat(),
        "deleted_by": deleted_by or "",
    }


def find_expired(rows: list[dict[str, Any]], *, now: datetime | None = None) -> list[dict[str, Any]]:
    """Active examples whose `retention_expires_at` is at or before `now`."""
    cutoff = _utc_now(now)
    return [
        r for r in rows
        if r.get("active") is True
        and (exp := _parse_dt(r.get("retention_expires_at"))) is not None
        and exp <= cutoff
    ]


def purge_expired(
    volume_root: Path,
    rows: list[dict[str, Any]],
    *,
    deleted_by: str = "retention",
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Delete volume files and mark inactive for every expired active example.

    Note: Delta table history retains prior versions until VACUUM (7 days by default); running VACUUM is a follow-up.
    """
    ts = _utc_now(now)
    return [delete_example(volume_root, r, deleted_by=deleted_by, now=ts) for r in find_expired(rows, now=ts)]


def _row_dict(row: Any) -> dict[str, Any]:
    if isinstance(row, dict):
        return row
    if hasattr(row, "asDict"):
        return row.asDict()
    return {k: getattr(row, k) for k in ("example_id", "active", "retention_expires_at") if hasattr(row, k)}


def purge_table_expired(
    spark: Any,
    volume_root: Path,
    table: str,
    *,
    dry_run: bool = False,
    deleted_by: str = "retention",
    now: datetime | None = None,
) -> list[str]:
    """Query expired active rows from `table`, delete `<volume_root>/<example_id>/` first, then mark each row inactive.

    Deleting volume files before updating the Delta row ensures a transient SQL failure leaves the row active for the next daily
    run, which retries `delete_example()` idempotently and completes the row update. Never selects or logs `notes` or `source_session_id`.
    """
    if not isinstance(table, str) or not TABLE_NAME_RE.fullmatch(table):
        raise ValueError(f"table must be a plain three-part identifier (<catalog>.<schema>.<table>), got {table!r}")
    if not isinstance(deleted_by, str) or not deleted_by.strip():
        raise ValueError("deleted_by must be a non-empty string")
    if not spark.catalog.tableExists(table):
        return []

    cutoff = _utc_now(now)
    cutoff_iso = cutoff.isoformat()
    raw_rows = spark.sql(
        f"SELECT example_id, active, retention_expires_at FROM {table} "
        "WHERE active = true AND retention_expires_at IS NOT NULL AND retention_expires_at <= CAST(:cutoff AS TIMESTAMP)",
        args={"cutoff": cutoff_iso},
    ).collect()
    candidates = [_row_dict(r) for r in raw_rows]
    expired = sorted(find_expired(candidates, now=cutoff), key=lambda r: str(r.get("example_id", "")))
    if not expired:
        return []

    ids: list[str] = []
    for row in expired:
        eid = validate_example_id(row["example_id"])
        if dry_run:
            # Still validate example_id format and symlink safety in dry-run without touching the volume or table.
            example_dir(volume_root, eid)
            ids.append(eid)
            continue
        delete_example(volume_root, row, deleted_by=deleted_by, now=cutoff)
        spark.sql(
            f"UPDATE {table} SET active = false, notes = NULL, source_session_id = NULL, "
            "deleted_at = CAST(:deleted_at AS TIMESTAMP), deleted_by = :deleted_by "
            "WHERE example_id = :example_id AND active = true",
            args={"deleted_at": cutoff_iso, "deleted_by": deleted_by, "example_id": eid},
        ).collect()
        ids.append(eid)
    return ids


def main(argv: list[str] | None = None) -> None:
    from pyspark.sql import SparkSession

    p = argparse.ArgumentParser(description="Enforce 30-day post-adoption retention on cap_evals.benchmark_examples and benchmark_sessions.")
    p.add_argument("--volume", required=True, help="Volume root (/Volumes/<catalog>/cap_evals/benchmark_sessions)")
    p.add_argument("--table", required=True, help="Metadata table (<catalog>.cap_evals.benchmark_examples)")
    p.add_argument("--dry-run", action="store_true", help="Print expired example_ids without deleting volume files or updating rows")
    a = p.parse_args(argv)

    spark = SparkSession.builder.getOrCreate()
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    ids = purge_table_expired(spark, Path(a.volume), a.table, dry_run=a.dry_run)
    prefix = "dry-run" if a.dry_run else "purged"
    suffix = f": {', '.join(ids)}" if ids else ""
    print(f"{prefix}: {len(ids)} expired examples{suffix}")


if __name__ == "__main__":
    main()
