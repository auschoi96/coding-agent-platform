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
import stat
import tempfile
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

HARBOR_PIN_COMMIT = "3cb627394b95d3ae605f31e0d694edf508cf4b7b"
ATIF_SCHEMA_VERSION = "ATIF-v1.7"
UPLOAD_KINDS = ("claude_code", "codex", "mlflow")
SOURCE_KINDS = (*UPLOAD_KINDS, "agent_turns", "session_review")
LABELS = ("good", "bad", "partly")
RETENTION_DAYS = 30
STAGING_DIR_NAME = "_staging"
STAGING_MAX_AGE_HOURS = 24
MAX_STAGING_BYTES = 10 * 1024 * 1024
EXAMPLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TABLE_NAME_RE = re.compile(r"^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){2}$")
_CREDENTIAL_KEY = re.compile(r"(?:^|[-_])(?:token|secret|password|passwd|api[-_]?key|authorization)$", re.IGNORECASE)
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
    if isinstance(val, (dict, list)):
        # Keep structured tool responses recognizable to the JSON redactor.
        return json.dumps(val, sort_keys=True)
    return "" if val is None else str(val)


def _redact(text: str) -> str:
    """Lazy import so `cap_kit_evals.run()` can execute this script without `evals/harbor` on `sys.path`."""
    import sys

    harbor_dir = str(Path(__file__).resolve().parent.parent)
    if harbor_dir not in sys.path:
        sys.path.insert(0, harbor_dir)
    from cap_harbor.integrity import redact

    return redact(text)


def redact_credentials(obj: Any) -> Any:
    """Scrub credential fields as well as credentials embedded in text. Personal data remains governed by UC."""
    if isinstance(obj, str):
        # Codex retains raw_arguments as serialized JSON alongside parsed tool
        # arguments. Tool responses and MLflow span messages can be JSON too.
        if obj.lstrip().startswith(("{", "[")):
            try:
                parsed = json.loads(obj)
            except json.JSONDecodeError:
                pass
            else:
                scrubbed = redact_credentials(parsed)
                return json.dumps(scrubbed, sort_keys=True) if parsed != scrubbed else obj
        return _redact(obj)
    if isinstance(obj, dict):
        return {
            (_redact(k) if isinstance(k, str) else k): (
                "<redacted>" if isinstance(k, str) and _CREDENTIAL_KEY.search(k) else redact_credentials(v)
            )
            for k, v in obj.items()
        }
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
        except (AttributeError, TypeError, ValueError, OSError) as e:
            raise ValueError(f"failed to parse Claude Code session: {type(e).__name__}") from None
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
        except (AttributeError, TypeError, ValueError, OSError) as e:
            raise ValueError(f"failed to parse Codex rollout: {type(e).__name__}") from None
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
        harness=str(inputs.get("harness") or inputs.get("coding_agent") or "unknown"),
        agent_version=str(inputs.get("agent_version") or "unknown"),
    )


def _first_prompt_text(record: dict[str, Any]) -> str:
    inputs = record.get("inputs") if isinstance(record, dict) else None
    if not isinstance(inputs, dict):
        return ""
    for turn in inputs.get("transcript") or []:
        if isinstance(turn, dict) and isinstance(turn.get("prompt"), str) and turn["prompt"].strip():
            return turn["prompt"].strip()
    return ""


def _prompt_shingles(text: str, k: int = 3) -> set[tuple[str, ...]]:
    tokens = re.findall(r"[a-z0-9]+", text.lower())
    if not tokens:
        return set()
    if len(tokens) < k:
        return {tuple(tokens)}
    return {tuple(tokens[i : i + k]) for i in range(len(tokens) - k + 1)}


def _jaccard(a: set[tuple[str, ...]], b: set[tuple[str, ...]]) -> float:
    if not a and not b:
        return 0.0
    union = len(a | b)
    return len(a & b) / union if union else 0.0


def export_value_sample(
    records: list[dict[str, Any]],
    *,
    suite_name: str,
    target_n: int,
    draw_rows: list[dict[str, Any]],
    near_dup_threshold: float = 0.85,
    generation_outcomes: dict[str, str] | None = None,
    window_start: str | None = None,
    window_end: str | None = None,
    expired_session_ids: frozenset[str] = frozenset(),
    diagnostic_only: bool = False,
) -> dict[str, Any]:
    """E7: filter and rank-order `value_sample` session_review records for unbiased Value-suite building.

    - Derives `draw_count`, `seed`, `eligible_n`, and `eligible_population_digest` strictly from `draw_rows`
      (`cap_evals.value_sample_draws` rows for `suite_name`) so callers can never fail open to `draw_count=1`.
    - Processes ONLY records tagged `value_sample`, sorted strictly by ascending `sample_rank` (never completion order),
      preserving `label_source` (`"existing"` when reusing a prior `offline_testable` label vs `"queued"`).
    - Enforces at most ONE task per session_id and drops near-duplicate prompts (Jaccard >= threshold), keeping lower rank.
    - Tracks EVERY attrition exit (`sampled`, `reviewed`, `yes`, `no`, `unsure`, `near_duplicate_dropped`,
      `generated`, `E2_fail`, `proof_fail`, `adopted`) and sets `draw_warning = (draw_count > 1)`.
    - When `generation_outcomes` (`session_id -> "passed" | "E2_fail" | "proof_fail" | "gen_fail"`) is supplied,
      adopts strictly the first `target_n` passing sessions in ascending `sample_rank` order (no top-up draws)."""
    if target_n <= 0:
        raise ValueError("target_n must be > 0")
    suite = str(suite_name or "").strip()
    if not suite:
        raise ValueError("suite_name must be non-empty")
    suite_draws = [r for r in draw_rows if str(r.get("suite_name") or "").strip() == suite]
    if not suite_draws:
        raise ValueError(f"no value_sample_draws rows found for suite {suite!r}; draw_count must come from value_sample_draws")
    suite_draws.sort(key=lambda r: str(r.get("drawn_at") or ""))
    latest = suite_draws[-1]
    seed = str(latest.get("seed") or "").strip()
    if not seed:
        raise ValueError(f"latest value_sample_draws row for suite {suite!r} has an empty seed")
    draw_count = len(suite_draws)
    eligible_n = latest.get("eligible_n")
    pop_digest = str(latest.get("eligible_population_digest") or "").strip()
    # The draw's pre-registration digest: adopt checks it against the plan record's draw hash (the same plan the draw was made under).
    draw_digest = str(latest.get("pre_registration_digest") or "").strip()

    tagged = []
    for idx, rec in enumerate(records):
        inputs = rec.get("inputs") if isinstance(rec, dict) else None
        if not isinstance(inputs, dict):
            continue
        reasons = inputs.get("reasons") or []
        if "value_sample" not in reasons:
            continue
        rank = inputs.get("sample_rank")
        rank_val = int(rank) if isinstance(rank, int) and not isinstance(rank, bool) else idx
        tagged.append((rank_val, idx, rec))

    tagged.sort(key=lambda item: (item[0], item[1]))

    seen_sessions: set[str] = set()
    kept_shingles: list[set[tuple[str, ...]]] = []
    eligible_yes: list[dict[str, Any]] = []

    counts = {
        "sampled": 0,
        "reviewed": 0,
        "reused_existing_labels": 0,
        "yes": 0,
        "no": 0,
        "unsure": 0,
        "unreviewed_expired": 0,
        "duplicate_session_dropped": 0,
        "near_duplicate_dropped": 0,
        "generated": 0,
        "E2_fail": 0,
        "proof_fail": 0,
        "gen_fail": 0,
        "adopted": 0,
    }
    answered_by_counts = {"human": 0, "rule": 0, "unreviewed_expired": 0}
    rule_no_breakdown: dict[str, int] = {}

    for rank_val, _, rec in tagged:
        inputs = rec["inputs"]
        sid = str(inputs.get("session_id") or "")
        if not sid:
            continue
        if sid in seen_sessions:
            counts["duplicate_session_dropped"] += 1
            continue
        seen_sessions.add(sid)
        counts["sampled"] += 1
        label_source = str(inputs.get("label_source") or "queued")
        if label_source == "existing":
            counts["reused_existing_labels"] += 1

        exp = rec.get("expectations") if isinstance(rec.get("expectations"), dict) else {}
        raw_entry = exp.get("offline_testable")
        answered_by = ""
        if isinstance(raw_entry, dict):
            raw_ans = raw_entry.get("value")
            answered_by = str(raw_entry.get("answered_by") or "").strip()
        else:
            raw_ans = raw_entry
        ans = str(raw_ans).strip().lower() if isinstance(raw_ans, str) else ""
        if ans in ("yes", "no", "unsure"):
            ab_norm = answered_by or "human:ui"
            ab_lower = ab_norm.lower()
            is_human = ab_lower.startswith("human:")
            is_rule = ab_lower.startswith("rule:")
            if ans == "yes" and not is_human:
                raise ValueError(
                    f"offline_testable='yes' requires a human answer; refused answered_by={ab_norm!r} for session {sid!r}"
                )
            counts["reviewed"] += 1
            counts[ans] += 1
            if is_human:
                answered_by_counts["human"] += 1
            elif is_rule:
                answered_by_counts["rule"] += 1
                if ans == "no":
                    rule_no_breakdown[ab_norm] = rule_no_breakdown.get(ab_norm, 0) + 1
        elif sid in expired_session_ids:
            counts["unreviewed_expired"] += 1
            answered_by_counts["unreviewed_expired"] += 1
        if ans != "yes":
            continue

        shingles = _prompt_shingles(_first_prompt_text(rec))
        if shingles and any(_jaccard(shingles, prev) >= near_dup_threshold for prev in kept_shingles):
            counts["near_duplicate_dropped"] += 1
            continue
        if shingles:
            kept_shingles.append(shingles)
        eligible_yes.append({"session_id": sid, "sample_rank": rank_val, "label_source": label_source, "record": rec})

    adopted: list[dict[str, Any]] = []
    if generation_outcomes is not None:
        for item in eligible_yes:
            sid = item["session_id"]
            if sid not in generation_outcomes:
                continue
            outcome = generation_outcomes[sid]
            counts["generated"] += 1
            if outcome == "passed":
                if len(adopted) < target_n:
                    adopted.append(item)
            elif outcome == "E2_fail":
                counts["E2_fail"] += 1
            elif outcome == "proof_fail":
                counts["proof_fail"] += 1
            else:
                counts["gen_fail"] += 1
        counts["adopted"] = len(adopted)
    else:
        adopted = eligible_yes[:target_n]
        counts["adopted"] = len(adopted)

    rec_window_starts: set[str] = set()
    rec_window_ends: set[str] = set()
    for _, _, rec in tagged:
        inputs = rec["inputs"]
        ws = str(inputs.get("window_start") or "").strip()
        we = str(inputs.get("window_end") or "").strip()
        if ws:
            rec_window_starts.add(ws)
        if we:
            rec_window_ends.add(we)
    if len(rec_window_starts) > 1 or len(rec_window_ends) > 1:
        raise ValueError(
            f"conflicting sample window bounds across value_sample records: "
            f"starts={sorted(rec_window_starts)}, ends={sorted(rec_window_ends)}"
        )
    resolved_window_start = (
        str(window_start).strip()
        if window_start is not None and str(window_start).strip()
        else (str(latest.get("window_start") or "").strip() or (next(iter(rec_window_starts)) if rec_window_starts else ""))
    )
    resolved_window_end = (
        str(window_end).strip()
        if window_end is not None and str(window_end).strip()
        else (str(latest.get("window_end") or "").strip() or (next(iter(rec_window_ends)) if rec_window_ends else ""))
    )

    expired_rate = round(counts["unreviewed_expired"] / counts["sampled"], 6) if counts["sampled"] > 0 else 0.0
    value_claim_warning = (
        f"{counts['unreviewed_expired']} of {counts['sampled']} sampled sessions ({expired_rate * 100:.1f}%) "
        "expired unreviewed (excluded, never defaulted to no)"
        if counts["unreviewed_expired"] > 0
        else None
    )

    manifest = {
        "seed": seed,
        "draw_count": int(draw_count),
        "draw_warning": draw_count > 1,
        "selection_rule": "uniform_without_replacement_by_rank",
        "estimand_frame": (
            "uniform random sample of developer sessions equally weighted (heavy users weigh more) "
            "judged offline-testable and yielding a 3-point-proved task"
        ),
        "target_n": int(target_n),
        "eligible_n": int(eligible_n) if eligible_n is not None else counts["sampled"],
        **({"eligible_population_digest": pop_digest} if pop_digest else {}),
        **({"pre_registration_digest": draw_digest} if draw_digest else {}),
        **({"window_start": resolved_window_start} if resolved_window_start else {}),
        **({"window_end": resolved_window_end} if resolved_window_end else {}),
        **counts,
        # An empty outcomes map means no attempt is recorded yet: the zero counts above are not a measured yield.
        **({"generation_outcomes_status": "No outcomes yet"} if generation_outcomes is not None and not generation_outcomes else {}),
        "expired_rate": expired_rate,
        "answered_by_counts": answered_by_counts,
        "rule_no_breakdown": dict(sorted(rule_no_breakdown.items())),
        **({"value_claim_warning": value_claim_warning} if value_claim_warning else {}),
        **({"diagnostic_only": True} if diagnostic_only else {}),
        "adopted_session_ids": [item["session_id"] for item in adopted],
    }
    return {
        "eligible_yes": eligible_yes,
        "adopted": adopted,
        "sample_manifest": manifest,
    }


def build_value_suite_profile(
    *,
    margin: float,
    margin_rationale: str,
    target_gain: float | None,
    power: float,
    pre_registration_digest: str,
    sample_manifest: dict[str, Any],
    guard_anchors: list[str] | None = None,
    work_types: dict[str, Any] | None = None,
    plan_record: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """E7: assemble a Value suite profile using the planner's margin (never hard-coded 0.10) and explicit guard composition."""
    if isinstance(margin, bool) or not isinstance(margin, (int, float)) or not (0.0 < margin < 1.0):
        raise ValueError("margin from E6 planner is required and must be in (0, 1)")
    if not isinstance(margin_rationale, str) or not margin_rationale.strip() or len(margin_rationale.strip()) > 300:
        raise ValueError("non-empty margin_rationale from E6 planner is required (<= 300 chars)")
    if not isinstance(sample_manifest, dict) or not sample_manifest.get("seed"):
        raise ValueError("sample_manifest with seed is required for a value suite profile")
    profile: dict[str, Any] = {
        "suite_role": "value",
        "anchors": list(guard_anchors) if guard_anchors else [],
        "margin": float(margin),
        "margin_rationale": margin_rationale.strip(),
        **({"target_gain": float(target_gain)} if target_gain is not None else {}),
        "power": float(power),
        "pre_registration_digest": str(pre_registration_digest),
        "sample_manifest": dict(sample_manifest),
    }
    if work_types:
        profile["work_types"] = work_types
    if plan_record is not None:
        profile["plan_record"] = dict(plan_record)
    return profile


def _mlflow_attribute(raw: Any) -> Any:
    """MLflow 3 exports can encode each span attribute as a JSON string."""
    if isinstance(raw, str):
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            pass
    return raw


def _mlflow_messages(raw: Any) -> list[dict[str, Any]]:
    # A JSON-encoded attribute may itself be an OTel JSON message array.
    raw = _mlflow_attribute(_mlflow_attribute(raw))
    return [m for m in raw if isinstance(m, dict)] if isinstance(raw, list) else []


def _text_from_parts(msg: dict[str, Any]) -> str:
    if isinstance(msg.get("content"), str):
        return msg["content"]
    parts = msg.get("parts") if isinstance(msg.get("parts"), list) else msg.get("content")
    if not isinstance(parts, list):
        return ""
    return "\n".join(
        _str_or_empty(p.get("content", p.get("text"))) for p in parts
        if isinstance(p, dict) and p.get("type") in ("text", "input_text", "output_text")
    )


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


def _mlflow_span_id(span: dict[str, Any]) -> str:
    context = span.get("context") if isinstance(span.get("context"), dict) else {}
    return str(span.get("span_id") or context.get("span_id") or "")


def _mlflow_parent_id(span: dict[str, Any]) -> str:
    return str(span.get("parent_span_id") or span.get("parent_id") or "")


def _merge_mlflow_tools(
    spans: list[dict[str, Any]], groups: list[list[dict[str, Any]]],
    executions: list[tuple[int, dict[str, Any], Any]], results: dict[str, str],
) -> None:
    """Join execution spans to model calls before emitting any standalone ATIF dispatches."""
    if not executions:
        return

    def call_key(span_id: str, call: dict[str, Any]) -> tuple[str, str, str]:
        return span_id, call["function_name"], json.dumps(call["arguments"], sort_keys=True)

    known: dict[str, dict[str, Any]] = {}
    unique_calls: dict[tuple[str, str, str], str | None] = {}
    for span, group in zip(spans, groups):
        sid = _mlflow_span_id(span)
        for step in group:
            for call in step.get("tool_calls", []):
                known[call["tool_call_id"]] = call
                if sid:
                    k = call_key(sid, call)
                    unique_calls[k] = call["tool_call_id"] if k not in unique_calls else None

    for index, call, output in executions:
        span = spans[index]
        sid = _mlflow_span_id(span)
        # Without a call ID, only match exact name and arguments on a single
        # call in the direct parent. Parallel identical calls are ambiguous.
        match = unique_calls.pop(call_key(_mlflow_parent_id(span), call), None)
        call_id = call["tool_call_id"] or (sid if sid in known else match) or sid or f"tool_{index + 1}"
        if output is not None and not results.get(call_id):
            results[call_id] = _str_or_empty(output)
        if call_id in known:
            original = known[call_id]
            if not original["arguments"]:
                original["arguments"] = call["arguments"]
            if original["function_name"] == "unknown":
                original["function_name"] = call["function_name"]
        else:
            call["tool_call_id"] = call_id
            groups[index].append({"source": "agent", "message": "", "llm_call_count": 0, "tool_calls": [call]})
            known[call_id] = call


def _mlflow_message_key(step: dict[str, Any]) -> tuple[str, str]:
    # A plain span can wrap a message that the model records as chat text.
    # Keep the original JSON for storage, especially when it has other fields.
    text = step["message"].strip()
    if text.startswith("{"):
        obj = _mlflow_attribute(text)
        key = "prompt" if step["source"] == "user" else "reply"
        if isinstance(obj, dict) and len(obj) == 1 and isinstance(obj.get(key), str):
            text = obj[key].strip()
    return step["source"], text


def _mlflow_steps(spans: list[dict[str, Any]], groups: list[list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """Keep the detailed exchange when a wrapper span repeats a descendant's messages."""
    by_id: dict[str, int] = {}
    for i, span in enumerate(spans):
        sid = _mlflow_span_id(span)
        if sid:
            if sid in by_id:
                raise ValueError("MLflow trace contains a duplicate span ID")
            by_id[sid] = i

    roots: list[int] = []
    children: dict[int, list[int]] = defaultdict(list)
    for i, span in enumerate(spans):
        parent_id = _mlflow_parent_id(span)
        parent = by_id.get(parent_id)
        # Some exports omit IDs. Only collapse an adjacent conversation/LLM
        # pair with the same dialogue, never two LLM requests with equal text.
        if (
            i and not parent_id and not _mlflow_span_id(span) and not _mlflow_span_id(spans[i - 1])
            and str(spans[i - 1].get("name")).lower().endswith("conversation")
            and str(span.get("name")).lower() == "llm"
            and list(map(_mlflow_message_key, groups[i - 1])) == list(map(_mlflow_message_key, groups[i]))
        ):
            parent = i - 1
        if parent is None:
            roots.append(i)
        else:
            children[parent].append(i)

    # Each parent has one contiguous range of descendants in depth-first
    # order, even with missing timestamps or intermediate spans with no I/O.
    # Avoid recursion and repeated walks over large, deeply nested exports.
    visit: list[int] = []
    rank = [0] * len(spans)
    depth = [0] * len(spans)
    todo = roots[::-1]
    while todo:
        i = todo.pop()
        rank[i] = len(visit)
        visit.append(i)
        for j in reversed(children.get(i, [])):
            depth[j] = depth[i] + 1
            todo.append(j)
    if len(visit) != len(spans):
        raise ValueError("MLflow span parent links contain a cycle")

    # Visit children first. Each retained message is indexed once. Consume
    # matches only within one wrapper, never across sibling or repeated turns.
    first = list(range(len(spans)))
    last = first.copy()
    end = [r + 1 for r in rank]
    kept = defaultdict(list)
    order: dict[tuple[int, int], tuple[int, int, int, int]] = {}
    for i in reversed(visit):
        nested = children.get(i, [])
        for j in nested:
            first[i] = min(first[i], first[j])
            last[i] = max(last[i], last[j])
            end[i] = max(end[i], end[j])
        used = defaultdict(int)
        matched = set()
        own = []
        for k, step in enumerate(groups[i]):
            prompt = step["source"] == "user"
            calls = tuple(c["tool_call_id"] for c in step.get("tool_calls", []))
            key = (_mlflow_message_key(step), calls)
            position = (i, 0, 0, k)
            if nested and prompt:
                position = (first[i], -1, depth[i], k)
            elif nested and not calls:
                position = (last[i], 1, -depth[i], k)
            matches = kept[key]
            while used[key] < len(matches) and matches[-1 - used[key]] in matched:
                used[key] += 1
            if used[key] < len(matches):
                child = matches[-1 - used[key]]
                if rank[child[0]] < end[i]:
                    used[key] += 1
                    matched.add(child)
                    if prompt:
                        # A tool may precede the model span that repeated the original input.
                        order[child] = min(position, order[child])
                    continue
            order[i, k] = position
            own.append((key, (i, k)))
        for key, entry in reversed(own):
            kept[key].append(entry)
            # A text-only wrapper may summarize a more detailed model turn.
            # Keep the child's tool dispatch. Never match in the opposite
            # direction or collapse different calls merely because text agrees.
            message, calls = key
            if calls and message[1]:
                kept[message, ()].append(entry)
    steps = [groups[i][k] for i, k in sorted(order, key=order.__getitem__)]
    for i, step in enumerate(steps, 1):
        step["step_id"] = i
    return steps


def convert_mlflow(trace: dict[str, Any]) -> dict[str, Any]:
    """Convert an MLflow 3 trace export dict (`info`, `data.spans`) into a validated ATIF-v1.7 trajectory."""
    if not isinstance(trace, dict):
        raise ValueError("MLflow trace must be a dict")
    info = trace.get("info") if isinstance(trace.get("info"), dict) else {}
    spans = (trace.get("data") or {}).get("spans") if isinstance(trace.get("data"), dict) else trace.get("spans")
    if not isinstance(spans, list) or not spans:
        raise ValueError("MLflow trace has no spans")

    ordered = [s for _, s in sorted(((i, s) for i, s in enumerate(spans) if isinstance(s, dict)), key=lambda x: _span_sort_key(x[1], x[0]))]
    groups: list[list[dict[str, Any]]] = [[] for _ in ordered]
    executions: list[tuple[int, dict[str, Any], Any]] = []
    results: dict[str, str] = {}
    previous_users: list[str] = []
    first_model: str | None = None

    for index, span in enumerate(ordered):
        group = groups[index]
        attrs = span.get("attributes") if isinstance(span.get("attributes"), dict) else {}
        inp = span.get("inputs") if span.get("inputs") is not None else _mlflow_attribute(attrs.get("mlflow.spanInputs"))
        out = span.get("outputs") if span.get("outputs") is not None else _mlflow_attribute(attrs.get("mlflow.spanOutputs"))
        span_type = _mlflow_attribute(span.get("span_type") or attrs.get("mlflow.spanType"))
        operation = _mlflow_attribute(attrs.get("gen_ai.operation.name"))
        tool_name = _mlflow_attribute(attrs.get("gen_ai.tool.name"))
        call_id = span.get("tool_call_id")
        if call_id is None:
            call_id = _mlflow_attribute(attrs.get("gen_ai.tool.call.id", attrs.get("mlflow.toolCallId")))
        in_msgs = _mlflow_messages(attrs.get("gen_ai.input.messages"))
        out_msgs = _mlflow_messages(attrs.get("gen_ai.output.messages"))
        tool_fields = tool_name or call_id is not None or "gen_ai.tool.call.arguments" in attrs or "gen_ai.tool.call.result" in attrs
        if (
            str(span_type or span.get("name")).lower() in ("tool", "execute_tool")
            or operation == "execute_tool" or (tool_fields and not in_msgs and not out_msgs)
        ):
            if inp is None:
                inp = _mlflow_attribute(attrs.get("gen_ai.tool.call.arguments"))
            if out is None:
                out = _mlflow_attribute(attrs.get("gen_ai.tool.call.result"))
            executions.append((index, {
                "tool_call_id": str(call_id) if call_id is not None else None,
                "function_name": str(tool_name or span.get("name") or "unknown"),
                "arguments": _parse_args(inp) if inp is None or isinstance(inp, (dict, str)) else {"raw": inp},
            }, out))
            continue

        span_model = _mlflow_attribute(
            attrs.get("gen_ai.response.model") or attrs.get("gen_ai.request.model") or attrs.get("mlflow.llm.model")
        )
        first_model = first_model or span_model
        # A gateway request can replay a full conversation, including tool
        # results. Only the matching history prefix is already represented.
        users: list[str] = []
        history_size = 0
        for m in in_msgs:
            if m.get("role") in ("assistant", "tool"):
                history_size = len(users)
            parts = m.get("parts") if isinstance(m.get("parts"), list) else []
            for p in parts:
                if not isinstance(p, dict) or p.get("type") != "tool_call_response":
                    continue
                rid = None if p.get("id") is None else str(p["id"])
                val = p.get("response") if p.get("response") is not None else p.get("content")
                if rid:
                    results.setdefault(rid, _str_or_empty(val))
            if m.get("role") == "user":
                text = _text_from_parts(m).strip()
                if text:
                    users.append(text)
        if users:
            n = len(previous_users)
            replay = users[:n] == previous_users and (len(users) > n or history_size == n)
            for text in users[n:] if replay else users:
                group.append({"source": "user", "message": text})
            previous_users = users
        elif not in_msgs and inp is not None:
            text = inp if isinstance(inp, str) else json.dumps(inp, sort_keys=True)
            if text.strip():
                group.append({"source": "user", "message": text})

        for message_index, m in enumerate(out_msgs, 1):
            parts = m.get("parts") if isinstance(m.get("parts"), list) else []
            tcalls = [
                {
                    "tool_call_id": str(p.get("id") if p.get("id") is not None else f"call_{index + 1}_{message_index}_{i}"),
                    "function_name": str(p.get("name") or "unknown"),
                    "arguments": _parse_args(p.get("arguments")),
                }
                for i, p in enumerate(parts, 1) if isinstance(p, dict) and p.get("type") == "tool_call"
            ]
            text = _text_from_parts(m).strip()
            if text or tcalls:
                step: dict[str, Any] = {"source": "agent", "message": text}
                if step_model := (span_model or first_model):
                    step["model_name"] = str(step_model)
                if tcalls:
                    step["tool_calls"] = tcalls
                group.append(step)

        if not out_msgs and out is not None:
            text = out if isinstance(out, str) else json.dumps(out, sort_keys=True)
            if text.strip():
                step = {"source": "agent", "message": text}
                if span_model:
                    step["model_name"] = str(span_model)
                group.append(step)

    _merge_mlflow_tools(ordered, groups, executions, results)
    steps = _mlflow_steps(ordered, groups)
    call_step_by_id = {c["tool_call_id"]: step for step in steps for c in step.get("tool_calls", [])}
    for call_id, content in results.items():
        if call_id in call_step_by_id:
            _attach_observation(call_step_by_id[call_id], call_id, content)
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
        "suite_goal": redact_credentials(suite_goal or ""),
        "work_type": redact_credentials(work_type or ""),
        "notes": redact_credentials(notes or ""),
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


GENERATION_OUTCOMES = ("passed", "E2_fail", "proof_fail", "gen_fail")
GENERATION_OUTCOME_DIR = "generation_outcomes"


def record_generation_outcome(
    volume_root: Path,
    example_id: str,
    *,
    primary_example_id: str,
    gen_id: str,
    task_slug: str,
    status: str,
    outcome: str,
    created_at: str,
) -> Path:
    """Write one generation attempt's outcome into the example's own folder, for cap-session-review's value_export (one file per
    attempt, so no two runs write the same file). Refuses an outcome that isn't in GENERATION_OUTCOMES and any existing file."""
    if outcome not in GENERATION_OUTCOMES:
        raise ValueError(f"invalid generation outcome {outcome!r}: expected one of {GENERATION_OUTCOMES}")
    validate_example_id(primary_example_id)
    validate_example_id(gen_id)
    folder = example_dir(volume_root, example_id) / GENERATION_OUTCOME_DIR
    folder.mkdir(exist_ok=True)
    dest = folder / f"{primary_example_id}.{gen_id}.json"
    if dest.exists() or dest.is_symlink():
        raise FileExistsError(f"generation outcome already recorded: {dest}")
    doc = {
        "example_id": example_id,
        "primary_example_id": primary_example_id,
        "gen_id": gen_id,
        "task_slug": task_slug,
        "status": status,
        "outcome": outcome,
        "created_at": created_at,
    }
    dest.write_text(json.dumps(doc, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return dest


def _read_plain_json(path: Path) -> dict[str, Any]:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"expected a regular non-symlink JSON file: {path}")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise ValueError(f"{path} is not valid JSON: {exc}") from exc
    if not isinstance(doc, dict):
        raise ValueError(f"{path} must hold a JSON object")
    return doc


def load_generation_outcomes(volume_root: Path, session_ids) -> dict[str, str]:
    """session_id -> outcome for the sessions that have a recorded generation attempt in their examples' folders (see
    record_generation_outcome). A session with any passing attempt is `passed`; otherwise its latest attempt's outcome. Sessions with no
    attempt are absent. Fail-closed: an unreadable or unknown outcome file raises."""
    wanted = {str(sid).strip() for sid in session_ids if str(sid).strip()}
    root = Path(volume_root)
    if not wanted or root.is_symlink() or not root.is_dir():
        return {}
    attempts: dict[str, list[tuple[str, str]]] = {}
    for example in sorted(root.iterdir()):
        if example.is_symlink() or not example.is_dir() or not EXAMPLE_ID_RE.fullmatch(example.name):
            continue
        meta = example / "metadata.json"
        if not meta.is_file() or meta.is_symlink():
            continue
        sid = str(_read_plain_json(meta).get("source_session_id") or "").strip()
        if sid not in wanted:
            continue
        folder = example / GENERATION_OUTCOME_DIR
        if folder.is_symlink() or not folder.is_dir():
            continue
        for path in sorted(folder.iterdir()):
            doc = _read_plain_json(path)
            outcome = doc.get("outcome")
            if outcome not in GENERATION_OUTCOMES:
                raise ValueError(f"invalid generation outcome {outcome!r} in {path}: expected one of {GENERATION_OUTCOMES}")
            attempts.setdefault(sid, []).append((str(doc.get("created_at") or ""), outcome))
    found: dict[str, str] = {}
    for sid, rows in attempts.items():
        if any(outcome == "passed" for _, outcome in rows):
            found[sid] = "passed"
        else:
            found[sid] = max(rows, key=lambda row: row[0])[1]
    return found


def mark_adopted(row: dict[str, Any], *, now: datetime | None = None, retention_days: int = RETENTION_DAYS) -> dict[str, Any]:
    """Set `adopted_at` and `retention_expires_at = adopted_at + retention_days` on an active example."""
    if row.get("active") is not True:
        raise ValueError(f"cannot adopt inactive example {row.get('example_id')!r}")
    if isinstance(retention_days, bool) or not isinstance(retention_days, int) or retention_days < 1:
        raise ValueError(f"retention_days must be a positive integer, got {retention_days!r}")
    ts = _utc_now(now)
    return {**row, "adopted_at": ts.isoformat(), "retention_expires_at": (ts + timedelta(days=retention_days)).isoformat()}


def mark_examples_adopted_in_table(
    spark: Any,
    table: str | None,
    example_ids: list[str] | tuple[str, ...],
    *,
    volume_root: Path | None = None,
    now: datetime | None = None,
    retention_days: int = RETENTION_DAYS,
) -> list[str]:
    """Start the 30-day post-adoption retention clock (`adopted_at`, `retention_expires_at`) on each active example.

    - Calls `mark_adopted()` to compute canonical timestamps (never extends an already-set `retention_expires_at`).
    - When `table` and `spark` are provided and the table exists, updates `<catalog>.cap_evals.benchmark_examples`
      via parameterized SQL (`WHERE example_id = :example_id AND active = true AND retention_expires_at IS NULL`).
    - When `volume_root` is provided, also updates `<volume_root>/<example_id>/metadata.json` if present and active
      with `retention_expires_at` unset. Never touches any suite task files.
    """
    if table is not None and (not isinstance(table, str) or not TABLE_NAME_RE.fullmatch(table)):
        raise ValueError(f"table must be a plain three-part identifier (<catalog>.<schema>.<table>), got {table!r}")
    unique_ids: list[str] = []
    seen: set[str] = set()
    for raw_id in example_ids:
        if not raw_id:
            continue
        eid = validate_example_id(str(raw_id))
        if eid not in seen:
            seen.add(eid)
            unique_ids.append(eid)
    if not unique_ids:
        return []

    ts = _utc_now(now)
    marked: set[str] = set()

    if table is not None and spark is not None and spark.catalog.tableExists(table):
        for eid in unique_ids:
            rows = spark.sql(
                f"SELECT example_id, active, adopted_at, retention_expires_at FROM {table} "
                "WHERE example_id = :example_id AND active = true",
                args={"example_id": eid},
            ).collect()
            for r in rows:
                rd = _row_dict(r)
                if rd.get("active") is not True or rd.get("retention_expires_at") is not None:
                    continue
                updated = mark_adopted(rd, now=ts, retention_days=retention_days)
                spark.sql(
                    f"UPDATE {table} "
                    "SET adopted_at = CAST(:adopted_at AS TIMESTAMP), "
                    "retention_expires_at = CAST(:retention_expires_at AS TIMESTAMP) "
                    "WHERE example_id = :example_id AND active = true AND retention_expires_at IS NULL",
                    args={
                        "adopted_at": updated["adopted_at"],
                        "retention_expires_at": updated["retention_expires_at"],
                        "example_id": eid,
                    },
                ).collect()
                marked.add(eid)

    if volume_root is not None:
        vroot = Path(volume_root)
        if not vroot.is_symlink() and vroot.is_dir():
            for eid in unique_ids:
                ex_dir = example_dir(vroot, eid)
                meta_path = ex_dir / "metadata.json"
                if meta_path.is_symlink() or not meta_path.is_file():
                    continue
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if isinstance(meta, dict) and meta.get("active") is True and meta.get("retention_expires_at") is None:
                    updated_meta = mark_adopted(meta, now=ts, retention_days=retention_days)
                    meta_path.write_text(json.dumps(updated_meta, indent=2, sort_keys=True) + "\n", encoding="utf-8")
                    marked.add(eid)

    return sorted(marked)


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


def staging_dir(volume_root: Path, example_id: str) -> Path:
    """Resolve `<volume_root>/_staging/<example_id>` while rejecting traversal and symlinks."""
    validate_example_id(example_id)
    raw_root = Path(volume_root)
    if raw_root.is_symlink():
        raise ValueError(f"volume_root must not be a symlink: {raw_root}")
    root = raw_root.resolve()
    staging_root = root / STAGING_DIR_NAME
    if staging_root.is_symlink():
        raise ValueError(f"staging root must not be a symlink: {staging_root}")
    target = staging_root / example_id
    if target.is_symlink():
        raise ValueError(f"staging path must not be a symlink: {target}")
    resolved = target.resolve()
    if resolved != target or resolved.parent != staging_root.resolve() or resolved.name != example_id:
        raise ValueError(f"staging path escapes staging root: {target}")
    return target


def _raise_stage_walk_error(err: OSError) -> None:
    raise ValueError(f"unreadable staging directory: {err.filename or err}") from None


def _pick_single_staged_file(stage: Path, suffix_hint: str) -> Path:
    import os

    if stage.is_symlink() or not stage.is_dir():
        raise ValueError(f"staging directory not found: {stage}")
    files: list[Path] = []
    total = 0
    for top, dirs, names in os.walk(stage, followlinks=False, onerror=_raise_stage_walk_error):
        top_path = Path(top)
        for d in sorted(dirs):
            if (top_path / d).is_symlink():
                raise ValueError(f"symlink not allowed in staging directory: {top_path / d}")
        for name in sorted(names):
            item = top_path / name
            if item.is_symlink():
                raise ValueError(f"symlink not allowed in staging directory: {item}")
            if not item.is_file():
                raise ValueError(f"non-regular file not allowed in staging directory: {item}")
            total += item.stat().st_size
            if total > MAX_STAGING_BYTES:
                raise ValueError(f"staged upload exceeds {MAX_STAGING_BYTES} bytes")
            files.append(item)
    if not files:
        raise ValueError(f"no staged session files found in {stage}")
    if suffix_hint == "mlflow":
        if len(files) != 1:
            raise ValueError(f"mlflow staging expects exactly 1 JSON file, found {len(files)}")
        return files[0]
    return files[0] if len(files) == 1 else stage


def _newest_regular_file_mtime(entry: Path) -> datetime | None:
    """Return newest regular-file st_mtime inside `entry`, or None if empty or unreadable.

    UC Volumes represent directories as object-storage prefixes whose directory st_mtime is
    synthesized (potentially 0 or epoch), whereas files carry real last_modified timestamps.
    Never trust directory st_mtime; keep the folder whenever no regular file time can be read.
    """
    try:
        st = entry.lstat()
    except OSError:
        return None
    if stat.S_ISLNK(st.st_mode):
        raise ValueError(f"symlink not allowed under staging dir: {entry}")
    if stat.S_ISREG(st.st_mode):
        return datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
    if not stat.S_ISDIR(st.st_mode):
        return None

    newest: float | None = None
    stack: list[Path] = [entry]
    while stack:
        current = stack.pop()
        try:
            children = sorted(current.iterdir(), key=lambda p: p.name)
        except OSError:
            return None
        for child in children:
            try:
                cst = child.lstat()
            except OSError:
                return None
            if stat.S_ISLNK(cst.st_mode):
                raise ValueError(f"symlink not allowed under staging dir: {child}")
            if stat.S_ISDIR(cst.st_mode):
                stack.append(child)
            elif stat.S_ISREG(cst.st_mode):
                if newest is None or cst.st_mtime > newest:
                    newest = cst.st_mtime
    if newest is None:
        return None
    return datetime.fromtimestamp(newest, tz=timezone.utc)


def sweep_stale_staging(
    volume_root: Path,
    *,
    max_age_hours: int = STAGING_MAX_AGE_HOURS,
    dry_run: bool = False,
    now: datetime | None = None,
) -> list[str]:
    """Remove abandoned `_staging/<example_id>/`, `_skills_staging/<user_hash>/<staging_id>/`, `_tasks_staging/<user_hash>/<staging_id>/`, and `_pr_staging/<user_hash>/<staging_id>/` folders older than `max_age_hours`.

    Judges age strictly by the newest regular file's st_mtime inside each folder (never the
    directory's synthesized UC Volume mtime), keeps folders with no readable file timestamps,
    and prints only the removed IDs.
    """
    if isinstance(max_age_hours, bool) or not isinstance(max_age_hours, int) or max_age_hours < 1:
        raise ValueError(f"max_age_hours must be a positive integer, got {max_age_hours!r}")
    raw_root = Path(volume_root)
    if raw_root.is_symlink():
        raise ValueError(f"volume_root must not be a symlink: {raw_root}")
    root = raw_root.resolve()
    cutoff = _utc_now(now) - timedelta(hours=max_age_hours)
    removed: list[str] = []

    staging_root = root / STAGING_DIR_NAME
    if staging_root.is_symlink():
        raise ValueError(f"staging root must not be a symlink: {staging_root}")
    if staging_root.exists():
        if not staging_root.is_dir():
            raise ValueError(f"expected staging directory, found non-directory: {staging_root}")
        for child in sorted(staging_root.iterdir(), key=lambda p: p.name):
            if child.is_symlink():
                raise ValueError(f"symlink not allowed under staging root: {child}")
            if not EXAMPLE_ID_RE.fullmatch(child.name):
                continue
            mtime = _newest_regular_file_mtime(child)
            if mtime is None or mtime > cutoff:
                continue
            if not dry_run:
                if child.is_dir():
                    shutil.rmtree(child)
                else:
                    child.unlink()
            removed.append(child.name)

    user_hash_re = re.compile(r"^[0-9a-f]{16}$")
    staging_id_re = re.compile(r"^stg-[0-9a-f]{24}$")
    for staged_kind in ("_skills_staging", "_tasks_staging", "_pr_staging"):
        kind_root = root / staged_kind
        if kind_root.is_symlink():
            raise ValueError(f"{staged_kind} root must not be a symlink: {kind_root}")
        if not kind_root.exists():
            continue
        if not kind_root.is_dir():
            raise ValueError(f"expected {staged_kind} directory, found non-directory: {kind_root}")
        for user_dir in sorted(kind_root.iterdir(), key=lambda p: p.name):
            if user_dir.is_symlink():
                raise ValueError(f"symlink not allowed under {staged_kind} root: {user_dir}")
            if not user_hash_re.fullmatch(user_dir.name) or not user_dir.is_dir():
                continue
            for child in sorted(user_dir.iterdir(), key=lambda p: p.name):
                if child.is_symlink():
                    raise ValueError(f"symlink not allowed under {staged_kind} user dir: {child}")
                if not staging_id_re.fullmatch(child.name):
                    continue
                mtime = _newest_regular_file_mtime(child)
                if mtime is None or mtime > cutoff:
                    continue
                if not dry_run:
                    if child.is_dir():
                        shutil.rmtree(child)
                    else:
                        child.unlink()
                removed.append(f"{staged_kind}/{user_dir.name}/{child.name}")
            if not dry_run and not any(user_dir.iterdir()):
                user_dir.rmdir()

    if removed:
        verb = "dry-run would remove" if dry_run else "removed"
        print(f"sweep_stale_staging: {verb} {', '.join(removed)}")
    return removed


def _spark_row_dict(row: Any) -> dict[str, Any]:
    if isinstance(row, dict):
        return row
    if hasattr(row, "asDict"):
        try:
            return row.asDict(recursive=True)
        except TypeError:
            return row.asDict()
    return dict(row)


# Same SQL serialization as server/benchmarks.ts. Never hash one query then
# convert another. The view can change even between consecutive SELECTs.
SESSION_TURN_JSON = (
    "to_json(named_struct('client_session_id', client_session_id, 'request_id', request_id, "
    "'time_us', unix_micros(time), 'coding_agent', coding_agent, 'agent_version', agent_version, "
    "'destination_model', destination_model, 'prompt', prompt, 'reply', reply, "
    "'tool_calls', tool_calls, 'tool_results', tool_results), map('ignoreNullFields', 'false'))"
)
_SESSION_REFERENCE = re.compile(r"v1~([0-9a-f]{64})~([0-9a-f]{64})")
_REVIEW_AGAIN = "Cannot verify the selected workspace session. Review the current session before importing."


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _load_reviewed_session(
    spark: Any, table: str, kind: str, reference: str, created_by: str
) -> list[dict[str, Any]]:
    if not isinstance(table, str) or not TABLE_NAME_RE.fullmatch(table):
        raise ValueError("session source must be a plain three-part identifier")
    match = _SESSION_REFERENCE.fullmatch(reference) if isinstance(reference, str) else None
    if not match or not isinstance(created_by, str) or not created_by.strip():
        raise ValueError(
            "source_session_id requires a reviewed selection and caller. "
            "Refresh the updated workspace picker or CLI, select the session again and confirm its revision."
        )
    key, expected = match.groups()
    if kind == "agent_turns":
        query = (
            f"SELECT {SESSION_TURN_JSON} AS snapshot FROM {table} "
            "WHERE sha2(client_session_id, 256) = :session_key ORDER BY time, request_id"
        )
    else:
        query = (
            f"SELECT inputs AS snapshot FROM {table} WHERE sha2(get_json_object(inputs, '$.session_id'), 256) = :session_key "
            "ORDER BY try_cast(get_json_object(inputs, '$.last_request_at') AS TIMESTAMP) DESC NULLS LAST, "
            "try_cast(get_json_object(inputs, '$.queued_at') AS TIMESTAMP) DESC NULLS LAST, sha2(inputs, 256) ASC LIMIT 1"
        )
    try:
        rows = spark.sql(query, args={"session_key": key}).collect()
        if not rows or (kind == "session_review" and len(rows) != 1):
            raise ValueError
        snapshots = [_spark_row_dict(row)["snapshot"] for row in rows]
        # SQL sorts fixed-size hex strings, retaining repeated rows. A change
        # in prompt, reply, tool data or identity invalidates consent even
        # when the turn count and last timestamp appear unchanged.
        digests = "".join(sorted(_sha256_text(snapshot) for snapshot in snapshots))
        if _sha256_text(f"v1|{kind}|{_sha256_text(created_by)}|{digests}") != expected:
            raise ValueError
        records = [json.loads(snapshot) for snapshot in snapshots]
        for record in records:
            sid = record["client_session_id" if kind == "agent_turns" else "session_id"]
            if _sha256_text(sid) != key:
                raise ValueError
            if kind == "agent_turns":
                micros = record.pop("time_us")
                record["time"] = None if micros is None else _EPOCH + timedelta(microseconds=micros)
        return records
    except Exception:
        # SQL errors and malformed JSON can quote private session data.
        raise ValueError(_REVIEW_AGAIN) from None


def _load_and_convert(
    stage: Path | None, *, source_kind: str, source_session_id: str | None,
    created_by: str, spark: Any, turns_view: str | None, session_review_table: str | None,
) -> dict[str, Any]:
    if source_kind == "agent_turns":
        if spark is None or not turns_view:
            raise ValueError("spark and turns_view are required for agent_turns ingest")
        turns = _load_reviewed_session(spark, turns_view, source_kind, source_session_id or "", created_by)
        return convert_agent_turns(turns, session_id=turns[0]["client_session_id"])
    if source_kind == "session_review":
        if spark is None or not session_review_table:
            raise ValueError("spark and session_review_table are required for session_review ingest")
        [inputs] = _load_reviewed_session(spark, session_review_table, source_kind, source_session_id or "", created_by)
        return convert_session_review({"inputs": inputs})
    if stage is None:
        raise ValueError("staging directory is required for upload ingest")
    if source_kind == "claude_code":
        return convert_claude_code(_pick_single_staged_file(stage, "claude_code"))
    if source_kind == "codex":
        return convert_codex(_pick_single_staged_file(stage, "codex"))
    src = _pick_single_staged_file(stage, "mlflow")
    try:
        raw_json = json.loads(src.read_text(encoding="utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"invalid UTF-8 JSON in staged mlflow export: {type(exc).__name__}") from None
    return convert_mlflow(raw_json)


def _validate_table_name(table: str, label: str = "table") -> str:
    if not isinstance(table, str) or not TABLE_NAME_RE.fullmatch(table):
        raise ValueError(f"{label} must be a plain three-part identifier (<catalog>.<schema>.<table>), got {table!r}")
    return table


def register_example_row(spark: Any, table: str, row: dict[str, Any]) -> None:
    """Insert one active `benchmark_examples` row into `table` using parameterized Spark SQL.

    At intake time, `active=true`, `adopted_at=NULL`, `retention_expires_at=NULL`, `deleted_at=NULL`, and `deleted_by=NULL`
    (the 30-day retention clock starts only when a derived benchmark is adopted). Never passes Python `None` in Spark SQL
    `args` so Serverless Spark Connect does not reject untyped NULL bindings.
    """
    _validate_table_name(table)
    if spark is None:
        raise ValueError("spark is required to register a benchmark_examples row")

    args: dict[str, Any] = {
        "example_id": str(row["example_id"]),
        "source_kind": str(row["source_kind"]),
        "harness": str(row["harness"]),
        "label": str(row["label"]),
        "suite_goal": str(row.get("suite_goal") or ""),
        "work_type": str(row.get("work_type") or ""),
        "notes": str(row.get("notes") or ""),
        "volume_path": str(row["volume_path"]),
        "trajectory_sha256": str(row["trajectory_sha256"]),
        "step_count": int(row["step_count"]),
        "created_at": str(row["created_at"]),
        "created_by": str(row.get("created_by") or ""),
    }
    if row.get("source_session_id") is not None:
        sid_expr = ":source_session_id"
        args["source_session_id"] = str(row["source_session_id"])
    else:
        sid_expr = "CAST(NULL AS STRING)"

    spark.sql(
        f"INSERT INTO {table} ("
        "example_id, source_kind, source_session_id, harness, label, suite_goal, work_type, notes, "
        "volume_path, trajectory_sha256, step_count, created_at, created_by, "
        "adopted_at, retention_expires_at, active, deleted_at, deleted_by"
        ") VALUES ("
        f":example_id, :source_kind, {sid_expr}, :harness, :label, :suite_goal, :work_type, :notes, "
        ":volume_path, :trajectory_sha256, CAST(:step_count AS BIGINT), CAST(:created_at AS TIMESTAMP), :created_by, "
        "CAST(NULL AS TIMESTAMP), CAST(NULL AS TIMESTAMP), true, CAST(NULL AS TIMESTAMP), CAST(NULL AS STRING)"
        ")",
        args=args,
    ).collect()


def ingest_example(
    volume_root: Path,
    *,
    example_id: str,
    source_kind: str,
    label: str,
    suite_goal: str = "",
    work_type: str = "",
    notes: str = "",
    source_session_id: str | None = None,
    created_by: str = "",
    spark: Any = None,
    table: str | None = None,
    turns_view: str | None = None,
    session_review_table: str | None = None,
    staging_volume: Path | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Normalize and credential-redact one staged upload or named session into `<volume_root>/<example_id>/`, optionally
    registering the active row in `table` (`cap_evals.benchmark_examples`), and cleaning `_staging/<example_id>/`."""
    validate_example_id(example_id)
    if source_kind not in SOURCE_KINDS:
        raise ValueError(f"source_kind must be one of {SOURCE_KINDS}, got {source_kind!r}")
    if label not in LABELS:
        raise ValueError(f"label must be one of {LABELS}, got {label!r}")
    if table is not None:
        _validate_table_name(table)
        if spark is None:
            raise ValueError("spark is required when table is set for --ingest")

    # Workspace imports do not own any upload that happens to share the same ID.
    stage = staging_dir(staging_volume or volume_root, example_id) if source_kind in UPLOAD_KINDS else None
    target = example_dir(volume_root, example_id)
    try:
        if table is not None:
            existing = spark.sql(
                f"SELECT 1 FROM {table} WHERE example_id = :example_id AND active = true LIMIT 1",
                args={"example_id": example_id},
            ).collect()
            if existing:
                raise ValueError(f"active example {example_id!r} already exists in {table}")
        if target.exists():
            raise FileExistsError(
                f"volume directory already exists for example {example_id!r} ({target}) with no active table row: "
                "refusing to overwrite existing files; choose a fresh example_id"
            )
        traj = _load_and_convert(
            stage, source_kind=source_kind, source_session_id=source_session_id, created_by=created_by,
            spark=spark, turns_view=turns_view, session_review_table=session_review_table,
        )
        row = save_example(
            volume_root,
            example_id=example_id,
            trajectory=traj,
            source_kind=source_kind,
            label=label,
            source_session_id=(source_session_id if stage is not None else None) or traj.get("session_id"),
            suite_goal=suite_goal,
            work_type=work_type,
            notes=notes,
            created_by=created_by,
            now=now,
        )
        if table is not None:
            try:
                register_example_row(spark, table, row)
            except Exception:
                shutil.rmtree(target, ignore_errors=True)
                raise
    finally:
        if stage is not None and stage.exists() and not stage.is_symlink():
            if stage.is_dir():
                shutil.rmtree(stage)
            else:
                stage.unlink()

    return {
        "example_id": row["example_id"],
        "source_kind": row["source_kind"],
        "harness": row["harness"],
        "label": row["label"],
        "volume_path": row["volume_path"],
        "trajectory_sha256": row["trajectory_sha256"],
        "step_count": row["step_count"],
        "created_at": row["created_at"],
    }


def purge_table_expired(
    spark: Any,
    volume_root: Path,
    table: str,
    *,
    dry_run: bool = False,
    deleted_by: str = "retention",
    staging_volume: Path | None = None,
    now: datetime | None = None,
) -> list[str]:
    """Query expired active rows from `table`, delete `<volume_root>/<example_id>/` first, then mark each row inactive.

    Deleting volume files before updating the Delta row ensures a transient SQL failure leaves the row active for the next daily
    run, which retries `delete_example()` idempotently and completes the row update. Also sweeps orphaned `_staging/`,
    `_skills_staging/`, and `_tasks_staging/` folders older than 24 hours. Never selects or logs `notes` or `source_session_id`.
    """
    if not isinstance(table, str) or not TABLE_NAME_RE.fullmatch(table):
        raise ValueError(f"table must be a plain three-part identifier (<catalog>.<schema>.<table>), got {table!r}")
    if not isinstance(deleted_by, str) or not deleted_by.strip():
        raise ValueError("deleted_by must be a non-empty string")

    cutoff = _utc_now(now)
    sweep_stale_staging(staging_volume if staging_volume is not None else volume_root, dry_run=dry_run, now=cutoff)
    if not spark.catalog.tableExists(table):
        return []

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


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Enforce 30-day retention or ingest a staged benchmark session into benchmark_sessions.")
    p.add_argument("--volume", required=True, help="Volume root (/Volumes/<catalog>/cap_evals/benchmark_sessions)")
    p.add_argument(
        "--staging-volume",
        default="",
        help="Optional ephemeral upload inbox volume (/Volumes/<catalog>/cap_evals/upload_inbox) for _staging/, _skills_staging/, and _tasks_staging/ (defaults to --volume)",
    )
    p.add_argument(
        "--table",
        default="",
        help="Metadata table (<catalog>.cap_evals.benchmark_examples) for retention mode and --ingest row registration",
    )
    p.add_argument(
        "--cassettes-volume",
        default="",
        help="Optional governed MCP cassettes volume (/Volumes/<catalog>/cap_evals/mcp_cassettes) to sweep for 30-day expiry",
    )
    p.add_argument("--dry-run", action="store_true", help="Print expired example_ids without deleting volume files or updating rows")
    p.add_argument("--reader-recovery", default="", help="Ask the operator Job to reconcile outstanding reader leases")
    p.add_argument("--ingest", action="store_true", help="Normalize and credential-redact one staged upload or named session")
    p.add_argument("--example-id", default="")
    p.add_argument("--source-kind", default="")
    p.add_argument("--label", default="")
    p.add_argument("--source-session-id", default="", help="Reviewed workspace selection from the session picker")
    p.add_argument("--work-type", default="")
    p.add_argument("--suite-goal", default="")
    p.add_argument("--notes", default="")
    p.add_argument("--created-by", default="")
    p.add_argument("--turns-view", default="")
    p.add_argument("--session-review-table", default="")
    return p


def main(argv: list[str] | None = None) -> None:
    import sys

    harbor_dir = str(Path(__file__).resolve().parent.parent)
    if harbor_dir not in sys.path:
        sys.path.insert(0, harbor_dir)
    p = build_parser()
    a = p.parse_args(argv)

    if a.ingest:
        spark = None
        if a.source_kind in ("agent_turns", "session_review") or a.table:
            from pyspark.sql import SparkSession

            spark = SparkSession.builder.getOrCreate()
            spark.conf.set("spark.sql.session.timeZone", "UTC")
        summary = ingest_example(
            Path(a.volume),
            example_id=a.example_id,
            source_kind=a.source_kind,
            label=a.label,
            suite_goal=a.suite_goal,
            work_type=a.work_type,
            notes=a.notes,
            source_session_id=a.source_session_id or None,
            created_by=a.created_by,
            spark=spark,
            table=a.table or None,
            turns_view=a.turns_view or None,
            session_review_table=a.session_review_table or None,
            staging_volume=Path(a.staging_volume) if a.staging_volume else None,
        )
        print(json.dumps(summary, sort_keys=True))
        return

    if not a.table:
        p.error("--table is required when --ingest is not set")

    prefix = "dry-run" if a.dry_run else "purged"
    errors: list[Exception] = []
    if a.reader_recovery and not a.dry_run:
        try:
            from databricks.sdk import WorkspaceClient

            from cap_harbor.reader_policy import request_recovery

            request_recovery(WorkspaceClient(auth_type="runtime"), a.table, a.reader_recovery)
        except Exception:
            errors.append(RuntimeError("Unable to request reader access recovery"))
    try:
        from pyspark.sql import SparkSession

        spark = SparkSession.builder.getOrCreate()
        spark.conf.set("spark.sql.session.timeZone", "UTC")
        ids = purge_table_expired(
            spark,
            Path(a.volume),
            a.table,
            dry_run=a.dry_run,
            staging_volume=Path(a.staging_volume) if a.staging_volume else None,
        )
        suffix = f": {', '.join(ids)}" if ids else ""
        print(f"{prefix}: {len(ids)} expired examples{suffix}")
    except Exception as exc:  # noqa: BLE001 - isolate benchmark purge failure so cassette purge still runs
        print(f"error: benchmark example purge failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        errors.append(exc)
    if a.cassettes_volume:
        try:
            from cap_harbor import mcp_extract

            purged_cassettes = mcp_extract.purge_expired_cassettes(Path(a.cassettes_volume), dry_run=a.dry_run)
            csuffix = f": {', '.join(c[:12] for c in purged_cassettes)}" if purged_cassettes else ""
            print(f"{prefix}: {len(purged_cassettes)} expired mcp cassettes{csuffix}")
        except Exception as exc:  # noqa: BLE001 - isolate cassette purge failure
            print(f"error: mcp cassette purge failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            errors.append(exc)
    if errors:
        raise errors[0]


if __name__ == "__main__":
    main()
